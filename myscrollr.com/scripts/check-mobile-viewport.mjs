// Mobile viewport regression check.
//
// Spawns a small HTTP server over `dist/client/`, then headless
// Chromium via Playwright (already a devDep) visits every prerendered route at several
// mobile viewport widths. For each visit:
//
//  - Asserts `document.documentElement.scrollWidth <= clientWidth`
//    (i.e. no horizontal scroll — the #1 mobile bug).
//  - If overflow is detected, walks the DOM to identify the widest
//    offending element so the failure message is actionable.
//
// Runs in `npm run postbuild` after `check-prerender.mjs`. Fails the
// build if any route×viewport pair triggers horizontal scroll.
//
// Skip via SKIP_MOBILE_VIEWPORT_CHECK=1 (local dev convenience; CI
// always runs it).

import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, extname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const clientDir = join(__dirname, '..', 'dist', 'client')

if (process.env.SKIP_MOBILE_VIEWPORT_CHECK) {
  console.log('[check-mobile-viewport] skipped (SKIP_MOBILE_VIEWPORT_CHECK=1)')
  process.exit(0)
}

// Representative mobile/tablet widths. iPhone SE (320) is the
// historical narrow case; iPhone 13/14 Pro (390) is the current
// modal device; tablet portrait (768) is the breakpoint boundary
// where the desktop layout kicks in.
const VIEWPORTS = [
  { name: 'iphone-se', width: 320, height: 568 },
  { name: 'iphone-13', width: 390, height: 844 },
  { name: 'pixel-7', width: 412, height: 915 },
  { name: 'ipad-mini', width: 768, height: 1024 },
]

// Routes to check. Mirrors `check-prerender.mjs` but excludes pages
// whose bodies are intentionally client-rendered (lifetime, status).
// Running the check against an empty <main> would silently pass and
// hide real bugs. /uplink prerenders its real page, so it is checked.
const ROUTES = [
  { path: '/account', file: '_shell.html', authShell: true, siteNav: true },
  // The staff console replaces the site header with its own bar (SCROLLR-218),
  // so there is no "Open menu" to open here — only the shell checks apply.
  { path: '/admin', file: '_shell.html', authShell: true },
  { path: '/', file: 'index.html' },
  { path: '/widgets', file: 'widgets/index.html' },
  { path: '/sports', file: 'sports/index.html' },
  { path: '/markets', file: 'markets/index.html' },
  { path: '/news', file: 'news/index.html' },
  { path: '/download', file: 'download/index.html' },
  { path: '/download/mac', file: 'download/mac/index.html' },
  { path: '/download/windows', file: 'download/windows/index.html' },
  { path: '/download/linux', file: 'download/linux/index.html' },
  { path: '/uplink', file: 'uplink/index.html' },
  { path: '/business', file: 'business/index.html' },
  { path: '/architecture', file: 'architecture/index.html' },
  { path: '/support', file: 'support/index.html' },
  { path: '/legal', file: 'legal/index.html' },
]

// Per-extension content-type table. Anything not listed gets served
// as `application/octet-stream`; the browser still loads it via
// fetch but won't apply it as a stylesheet/script (which is fine for
// fonts/images, which the browser sniffs anyway).
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

// Sanity: every file we want to check must exist on disk.
const missing = ROUTES.filter((r) => !existsSync(join(clientDir, r.file)))
if (missing.length) {
  console.error(
    `[check-mobile-viewport] missing prerendered files: ${missing
      .map((m) => m.file)
      .join(', ')}`,
  )
  process.exit(1)
}

let chromium
try {
  ;({ chromium } = await import('playwright'))
} catch (err) {
  console.error(
    '[check-mobile-viewport] failed to import playwright. Run ' +
      '`npm install` to ensure devDependencies are present. Error: ' +
      (err?.message ?? err),
  )
  process.exit(1)
}

// Resolve an incoming URL path to a file under `dist/client/`,
// applying nginx-style fallbacks: `/foo` → `/foo/index.html`,
// `/foo/` → `/foo/index.html`. Rejects path traversal attempts.
function resolveStaticFile(urlPath) {
  // Strip query/hash; the URL constructor wants a base for relative
  // paths, so we hand it a dummy origin.
  const pathname = new URL(urlPath, 'http://x').pathname
  // Reject anything containing `..` after normalization. join()
  // would resolve `..` and could escape `clientDir`.
  if (pathname.includes('..')) return null
  // /bar/ is the desktop's ticker build (the Dockerfile adds it); nginx
  // serves it from its own location, never the SPA shell.
  if (pathname.startsWith('/bar/')) return null

  const direct = join(clientDir, pathname)
  if (existsSync(direct)) {
    if (statSync(direct).isDirectory()) {
      const indexPath = join(direct, 'index.html')
      return existsSync(indexPath) ? indexPath : null
    }
    return direct
  }

  // Bare route without extension or trailing slash. Try
  // `/foo/index.html`.
  if (!extname(pathname)) {
    const subIndex = join(clientDir, pathname, 'index.html')
    if (existsSync(subIndex)) return subIndex
  }

  // SPA fallback: anything not found returns the prerendered shell.
  // This mirrors the nginx `try_files $uri $uri/index.html /_shell.html;` rule
  // so the browser doesn't 404 on dynamic routes during the test
  // (not currently needed for the prerendered routes, but cheap).
  const shell = join(clientDir, '_shell.html')
  return existsSync(shell) ? shell : null
}

// Start a tiny static file server on a random port. Returns
// { server, port } so callers can construct the base URL.
function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const file = resolveStaticFile(req.url ?? '/')
      if (!file) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      const ext = extname(file).toLowerCase()
      const type = MIME_TYPES[ext] ?? 'application/octet-stream'
      try {
        const body = readFileSync(file)
        res.writeHead(200, { 'content-type': type })
        res.end(body)
      } catch (err) {
        res.writeHead(500)
        res.end(`Internal Server Error: ${err?.message ?? err}`)
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to read server address'))
        return
      }
      resolve({ server, port: addr.port })
    })
  })
}

const { server, port } = await startStaticServer()
const baseUrl = `http://127.0.0.1:${port}`

const browser = await chromium.launch()
let failures = 0

try {
  for (const viewport of VIEWPORTS) {
    // Before route JavaScript arrives, the shared shell must reserve the
    // content area instead of pulling the footer up beneath the header.
    const pendingContext = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      javaScriptEnabled: false,
    })
    const pendingPage = await pendingContext.newPage()
    await pendingPage.goto(`${baseUrl}/account`)
    const footerTop = await pendingPage
      .locator('footer')
      .evaluate((footer) => footer.getBoundingClientRect().top)
    if (footerTop < viewport.height - 1) {
      console.error(
        `✗ Pending shell @ ${viewport.name}: footer starts at ${footerTop}px, expected at least ${viewport.height}px`,
      )
      failures += 1
    } else {
      console.log(`✓ Pending shell @ ${viewport.name}: footer below viewport`)
    }
    await pendingContext.close()

    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 2,
      isMobile: viewport.width < 768,
      hasTouch: viewport.width < 768,
    })
    const theme = viewport.width < 400 ? 'dark' : 'light'
    await context.addInitScript((preference) => {
      localStorage.setItem('theme', preference)
      localStorage.setItem('scrollr-analytics-consent-v1', 'declined')
    }, theme)
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    for (const route of ROUTES.filter(
      (item) => !process.argv.includes('--auth-only') || item.authShell,
    )) {
      pageErrors.length = 0
      try {
        await page.goto(`${baseUrl}${route.path}`, {
          waitUntil: 'networkidle',
          timeout: 15000,
        })
      } catch (err) {
        console.error(
          `✗ ${route.path} @ ${viewport.name}: failed to load (${err?.message ?? err})`,
        )
        failures += 1
        continue
      }

      // Brief settle so any in-flight layout work finishes.
      await page.waitForTimeout(250)

      if (route.authShell) {
        const actualTheme = await page.evaluate(() =>
          document.documentElement.classList.contains('dark')
            ? 'dark'
            : 'light',
        )
        const heading = await page.locator('h1').textContent()
        if (
          pageErrors.length ||
          actualTheme !== theme ||
          !heading?.includes(
            route.path === '/admin'
              ? 'Sign in to continue'
              : 'Your Scrollr account',
          )
        ) {
          console.error(
            `✗ ${route.path}: theme=${actualTheme}, expected=${theme}, heading=${heading}, errors=${pageErrors.join('; ')}`,
          )
          failures += 1
        }
        if (route.siteNav) {
          await page
            .getByRole('button', { name: 'Open menu', exact: true })
            .click()
          if (
            !(await page
              .getByRole('dialog', { name: 'Mobile navigation' })
              .getByRole('button', { name: 'SIGN IN', exact: true })
              .isVisible())
          )
            failures += 1
          await page
            .getByRole('button', { name: 'Close menu', exact: true })
            .click()
        } else if (await page.locator('header a[href="/download"]').count()) {
          // The console must not be wearing the marketing header.
          console.error(`✗ ${route.path}: the site header is still rendered`)
          failures += 1
        }
      }

      const result = await page.evaluate(() => {
        const doc = document.documentElement
        const body = document.body
        const scrollWidth = Math.max(doc.scrollWidth, body.scrollWidth)
        const clientWidth = doc.clientWidth

        let offender = null
        if (scrollWidth > clientWidth) {
          let furthest = clientWidth
          for (const el of Array.from(document.querySelectorAll('*'))) {
            const rect = el.getBoundingClientRect()
            if (rect.right > furthest) {
              furthest = rect.right
              const id = el.id ? `#${el.id}` : ''
              const cls =
                el.className && typeof el.className === 'string'
                  ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
                  : ''
              offender = `${el.tagName.toLowerCase()}${id}${cls} (right=${Math.round(
                rect.right,
              )})`
            }
          }
        }
        return {
          scrollWidth,
          clientWidth,
          offender,
          mainCount: document.querySelectorAll('main').length,
          headings: Array.from(document.querySelectorAll('h1, h2, h3')).map(
            (heading) => heading.tagName,
          ),
        }
      })

      // Subpixel rendering at 2× DSR can produce off-by-1 scrollWidth
      // values that don't actually scroll. Tolerate 1px.
      if (result.scrollWidth - result.clientWidth > 1) {
        console.error(
          `✗ ${route.path} @ ${viewport.name} (${viewport.width}px): ` +
            `horizontal scroll detected — scrollWidth=${result.scrollWidth}, ` +
            `clientWidth=${result.clientWidth}` +
            (result.offender ? `; widest offender: ${result.offender}` : ''),
        )
        failures += 1
      } else {
        console.log(`✓ ${route.path} @ ${viewport.name} (${viewport.width}px)`)
      }

      if (
        route.path === '/support' &&
        (result.mainCount !== 1 ||
          result.headings[0] !== 'H1' ||
          result.headings[1] !== 'H2')
      ) {
        console.error(
          `✗ /support semantics: mainCount=${result.mainCount}, headings=${result.headings.join('→')}`,
        )
        failures += 1
      }

      if (route.path === '/' && viewport.width < 768) {
        // New-layout mobile invariants (terminal-editorial redesign):
        //  - hero heading + approved sub copy actually render
        //  - the live bar (LiveBar) is pinned full-width at the viewport
        //    edge at the app's one height, 64px, with its placeholder
        //    image and the /bar/ frame in it
        const layout = await page.evaluate(() => {
          const heading = document.querySelector('h1')
          const heroCopy = Array.from(document.querySelectorAll('p')).find(
            (el) => el.textContent?.includes('The moment it happens'),
          )
          const bar = document.querySelector('[data-demo-ticker-bar]')
          if (!heading || !heroCopy || !bar) return null

          const barRect = bar.getBoundingClientRect()
          return {
            pos: bar.getAttribute('data-demo-ticker-bar'),
            barTop: Math.round(barRect.top),
            barBottom: Math.round(barRect.bottom),
            barLeft: Math.round(barRect.left),
            barRight: Math.round(barRect.right),
            barHeight: Math.round(barRect.height),
            hasPlaceholder: !!bar.querySelector('img[src^="/marketing/bar-"]'),
            hasFrame: !!bar.querySelector('iframe[src^="/bar/"]'),
            clientWidth: document.documentElement.clientWidth,
            clientHeight: document.documentElement.clientHeight,
          }
        })

        if (!layout) {
          console.error(
            `✗ ${route.path} @ ${viewport.name} (${viewport.width}px): missing hero heading, hero copy, or demo ticker bar`,
          )
          failures += 1
        } else {
          const pinnedEdgeOk =
            layout.pos === 'top'
              ? Math.abs(layout.barTop) <= 1
              : Math.abs(layout.barBottom - layout.clientHeight) <= 1
          if (!pinnedEdgeOk || layout.barHeight !== 64) {
            console.error(
              `✗ ${route.path} @ ${viewport.name} (${viewport.width}px): ` +
                `live bar not pinned to the ${layout.pos} viewport edge at 64px — ` +
                `top=${layout.barTop}, bottom=${layout.barBottom}, ` +
                `height=${layout.barHeight}, clientHeight=${layout.clientHeight}`,
            )
            failures += 1
          }

          if (layout.barLeft > 1 || layout.barRight < layout.clientWidth - 1) {
            console.error(
              `✗ ${route.path} @ ${viewport.name} (${viewport.width}px): ` +
                `live bar should span the full viewport width — ` +
                `left=${layout.barLeft}, right=${layout.barRight}, clientWidth=${layout.clientWidth}`,
            )
            failures += 1
          }

          // The frame's content is /bar/, built from desktop/ by the
          // Dockerfile, so it is absent here: assert the frame and the
          // placeholder the prerender ships, not what the frame draws.
          if (!layout.hasPlaceholder || !layout.hasFrame) {
            console.error(
              `✗ ${route.path} @ ${viewport.name} (${viewport.width}px): ` +
                `live bar should hold its placeholder and the /bar/ frame — ` +
                `placeholder=${layout.hasPlaceholder}, frame=${layout.hasFrame}`,
            )
            failures += 1
          }
        }

        await page.getByRole('button', { name: 'Open menu' }).click()
        await page.locator('#mobile-nav-drawer').waitFor()
        let focusEscaped = false
        for (let i = 0; i < 12; i += 1) {
          await page.keyboard.press('Tab')
          focusEscaped ||= !(await page.evaluate(() =>
            document
              .querySelector('#mobile-nav-drawer')
              ?.contains(document.activeElement),
          ))
        }
        await page.keyboard.press('Escape')
        if (focusEscaped) {
          console.error(
            `✗ ${route.path} @ ${viewport.name}: focus escaped mobile navigation`,
          )
          failures += 1
        }
      }
    }

    await context.close()
  }
} finally {
  await browser.close()
  await new Promise((resolve) => server.close(resolve))
}

if (failures > 0) {
  console.error(`\n${failures} mobile viewport check(s) failed.`)
  process.exit(1)
}
console.log('\nAll mobile viewport checks passed.')

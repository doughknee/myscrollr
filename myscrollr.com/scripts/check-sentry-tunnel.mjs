import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const repoRoot = join(root, '..')

const sentrySource = readFileSync(join(root, 'src', 'sentry.ts'), 'utf8')
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')

const failures = []

if (!sentrySource.includes("tunnel: '/api/sentry-envelope'")) {
  failures.push(
    'src/sentry.ts must route browser events through /api/sentry-envelope',
  )
}

// Limit assertions to this location. The analytics proxy also enables SNI.
const tunnel = dockerfile
  .split('location = /api/sentry-envelope {')[1]
  ?.split(/\r?\n    }/)[0]

if (!tunnel) {
  failures.push(
    'Dockerfile must define an exact nginx location for /api/sentry-envelope',
  )
}

if (
  !tunnel?.includes('proxy_pass https://errors.relentnet.dev/api/8/envelope/;')
) {
  failures.push(
    'Dockerfile must proxy the tunnel to the scrollr-web GlitchTip envelope endpoint',
  )
}

if (!tunnel?.includes('proxy_ssl_server_name on')) {
  failures.push('Dockerfile must enable SNI for the Sentry ingest proxy')
}

if (
  !tunnel?.includes('proxy_ssl_name errors.relentnet.dev;') ||
  !tunnel?.includes('proxy_set_header Host errors.relentnet.dev;')
) {
  failures.push('The tunnel TLS name and Host header must match GlitchTip')
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`✗ ${failure}`)
  }
  process.exit(1)
}

console.log(`✓ Sentry browser tunnel is configured from ${repoRoot}`)

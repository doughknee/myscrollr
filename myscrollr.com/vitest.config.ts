import { existsSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const generatedVersionPath = fileURLToPath(
  new URL('./src/lib/latestVersion.generated.ts', import.meta.url),
)
const VIRTUAL_LATEST_VERSION_ID = '\0latestVersion.generated'

// Standalone Vitest config — deliberately NOT merged with vite.config.ts.
// The Vite config pulls in the TanStack Start prerender pipeline, router
// codegen, and Sentry sourcemap upload, none of which unit tests need
// (and some of which require env vars that only exist in CI builds).
export default defineConfig({
  plugins: [
    {
      // latestVersion.generated.ts is gitignored and written only at build time.
      // Provide a virtual fallback when absent on disk (e.g. fresh CI checkouts)
      // so aliased imports like `@/lib/latestVersion.generated` resolve cleanly
      // before vi.mock runs.
      name: 'latest-version-fallback',
      enforce: 'pre',
      resolveId(id) {
        if (
          (id === '@/lib/latestVersion.generated' ||
            id.endsWith('/latestVersion.generated') ||
            id === './latestVersion.generated') &&
          !existsSync(generatedVersionPath)
        ) {
          return VIRTUAL_LATEST_VERSION_ID
        }
      },
      load(id) {
        if (id === VIRTUAL_LATEST_VERSION_ID) {
          return "export const LATEST_DESKTOP_VERSION = '0.0.0-test'\nexport const DESKTOP_ASSET_SIZES = {}\n"
        }
      },
    },
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
})

import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import generouted from '@generouted/react-router/plugin'
import { cloudflare } from '@cloudflare/vite-plugin'
import checker from 'vite-plugin-checker'
import { deepspaceBuild } from 'deepspace/build'
import { prerender } from './prerender.ts'

const appDir = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  plugins: [
    react(),
    generouted(),
    // The Cloudflare plugin otherwise searches for a free inspector port by
    // enumerating every network interface. Restricted agent containers can
    // reject that OS call (`uv_interface_addresses`) even when loopback is
    // available. Inspector debugging is optional, so disable that probe in
    // the generated app and keep local dev/test startup deterministic.
    cloudflare({
      inspectorPort: false,
      // Apply the app's public/_headers and _redirects in dev and browser
      // tests, including the frame policy on client-side routes.
      experimental: { headersAndRedirectsDevModeSupport: true },
    }),
    // The app id `define`, the preview-secret cleanup, and the client dedupe
    // hint — all shipped by the SDK so a fix to any of them arrives with a
    // version bump, not an app edit. The app id is read from the wrangler
    // config THIS build targets (wrangler.toml, or the env-flattened config
    // `deepspace deploy --env` generates); src/constants.ts is the only
    // consumer.
    deepspaceBuild({ appDir }),
    // Prerenders the public pages listed in src/prerender-entry.tsx into static
    // HTML at `vite build`, stamps their <Seo> head, and writes sitemap.xml plus
    // the robots.txt Sitemap line from src/seo.ts — so crawlers that do not run
    // JavaScript read real content. See prerender.ts; delete this line for a
    // plain SPA.
    prerender(),
    // Runs the Rules of Hooks lint (see eslint.config.js) automatically, so
    // there's no separate step to remember: a violation surfaces as an overlay
    // during `deepspace dev start` and fails the build during `deepspace deploy`.
    // That stops the cryptic "Minified React error #310 / #300" crash before
    // it can ship.
    checker({
      eslint: {
        lintCommand: 'eslint .',
        useFlatConfig: true,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  optimizeDeps: {
    // Vite's dependency scanner doesn't follow generouted's `import.meta.glob`,
    // so a dependency first imported from a page or component would be found
    // late, re-optimized, and the page reloaded on first `dev` boot (a stray
    // "reading 'useState'" error, or a 504 "Outdated Optimize Dep" under
    // scripted tests). Scanning every client component up front avoids that.
    // Name browser workers *.worker.ts so their dependencies are found before
    // the first interaction. For other filenames add an entry or list their
    // packages in optimizeDeps.include. Keep server-only modules out.
    entries: [
      './index.html',
      './src/**/*.tsx',
      './src/**/*.worker.ts',
      '!./src/server/**/*.worker.ts',
      '!./src/prerender-entry.tsx',
      '!./src/**/*.test.tsx',
      '!./src/**/*.spec.tsx',
    ],
  },
})

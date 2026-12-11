import { defineConfig } from 'tsup'
import { cpSync } from 'fs'
import { resolve } from 'path'
import { preferNativeModules } from './src/native/build-plugin'

const alias = { '@': resolve(__dirname, 'src') }

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      'better-auth',
      'better-auth/react',
      'better-auth/client/plugins',
      'expo-crypto',
      'expo-linking',
      'expo-secure-store',
      'expo-web-browser',
      'jose',
      'yjs',
      'hono',
      'lucide-react',
      'framer-motion',
      'react-router-dom',
      'clsx',
      'tailwind-merge',
    ],
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  {
    entry: { expo: 'src/expo.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: ['expo-crypto', 'expo-linking', 'expo-secure-store', 'expo-web-browser'],
  },
  {
    // React Native bindings. Shares the browser storage engine but resolves a
    // sibling `*.native.ts` module wherever one exists (auth, app origin,
    // foreground), so this bundle never loads Better Auth, react-dom or DOM UI.
    entry: { native: 'src/native.ts' },
    format: ['esm'],
    dts: { entry: { native: 'src/native.ts' }, compilerOptions: { types: [] } },
    tsconfig: 'tsconfig.expo.json',
    sourcemap: true,
    external: [
      'react',
      'react/jsx-runtime',
      'react-native',
      'expo',
      'expo-crypto',
      'expo-linking',
      'expo-secure-store',
      'expo-web-browser',
    ],
    esbuildPlugins: [preferNativeModules(resolve(__dirname, 'src'))],
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  {
    // deepspace/native in the browser (the `browser` export condition): the
    // same names as the native bundle, on the browser SDK's same-origin
    // session. Its types are the native bundle's, so it emits none.
    entry: { 'native.web': 'src/native.web.ts' },
    format: ['esm'],
    dts: false,
    tsconfig: 'tsconfig.expo.json',
    sourcemap: true,
    external: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      'react-native',
      'expo',
      'expo-crypto',
      'expo-linking',
      'expo-secure-store',
      'expo-web-browser',
      'better-auth',
      'better-auth/react',
      'better-auth/client/plugins',
      'jose',
      'yjs',
    ],
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  {
    entry: { schema: 'src/schema.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
  },
  {
    // Its own entry: main.tsx calls it before any route loads, and importing
    // it from the client index would put that index on the first page load.
    entry: { focus: 'src/client/input/focus-source.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
  },
  {
    // Public React primitives used by an app-owned documentation.tsx. These resolve
    // React from the target app and never enter the CLI bundle.
    entry: {
      'documentation-client-core': 'src/documentation/runtime/client.tsx',
      'documentation-react': 'src/documentation/runtime/public.tsx',
      'documentation-server-core': 'src/documentation/runtime/server.tsx',
    },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: ['react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react/jsx-runtime'],
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  {
    entry: { worker: 'src/worker.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: [
      'better-auth',
      'better-auth/plugins',
      'jose',
      'yjs',
      'hono',
      'ai',
      '@ai-sdk/anthropic',
      '@ai-sdk/openai',
      '@ai-sdk/openai-compatible',
      /^cloudflare:.*/,
      /^node:.*/,
    ],
    esbuildOptions(options) {
      options.alias = alias
    },
  },
  {
    entry: { cli: 'src/cli/cli.ts' },
    // SQLite is a prefix-only Node builtin, including in lazy imports.
    removeNodeProtocol: false,
    format: ['esm'],
    sourcemap: true,
    external: ['citty', '@clack/prompts', /^node:.*/],
    banner: { js: '#!/usr/bin/env node' },
    esbuildOptions(options) {
      options.alias = alias
    },
  },
  {
    // `add` imports this exact entry from the target app's installed SDK so
    // feature mutations always use that app-pinned catalog and installer.
    entry: { 'feature-installer': 'src/cli/commands/feature-installer.ts' },
    format: ['esm'],
    sourcemap: true,
    external: [/^node:.*/],
  },
  {
    // `testing` carries the Playwright fixture; `testing/mcp` is the
    // dependency-free MCP wire client, a separate entry so importing it
    // never loads @playwright/test.
    entry: { testing: 'src/testing/index.ts', 'testing-mcp': 'src/testing/mcp.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: ['@playwright/test', /^node:.*/],
    esbuildOptions(options) {
      options.alias = alias
    },
  },
  {
    // Node-only build helpers an app's vite.config imports (app-id resolver).
    // `smol-toml` stays a runtime dep so the app never needs its own copy.
    entry: { build: 'src/build/index.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: ['smol-toml', /^node:.*/],
  },
  {
    // Node-only documentation compiler. Its source graph contains no React
    // import; rendering and hydration are isolated artifacts below.
    entry: { documentation: 'src/documentation/index.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: [/^node:.*/],
    esbuildOptions(options) {
      options.alias = alias
    },
    // The compiler reads these bytes relative to its own module URL, so the
    // published layout must mirror the source tree's `fonts/` sibling.
    onSuccess: async () => {
      cpSync(resolve(__dirname, 'src/documentation/fonts'), resolve(__dirname, 'dist/fonts'), {
        recursive: true,
      })
    },
  },
  {
    // Default SSR is CommonJS because react-dom/server contains CommonJS
    // builtin loads that cannot be safely embedded in an ESM CLI artifact.
    entry: { 'documentation-default-renderer': 'src/documentation/runtime/default-renderer.tsx' },
    format: ['cjs'],
    platform: 'node',
    dts: false,
    sourcemap: false,
    splitting: false,
    minify: true,
    noExternal: ['react', 'react-dom'],
    outExtension: () => ({ js: '.cjs' }),
    define: { 'process.env.NODE_ENV': '"production"' },
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  {
    // Self-contained browser hydration runtime for generated documentation.
    entry: { 'documentation-runtime': 'src/documentation/runtime/auto-client.tsx' },
    format: ['iife'],
    platform: 'browser',
    dts: false,
    minify: true,
    sourcemap: false,
    splitting: false,
    outExtension: () => ({ js: '.js' }),
    define: { 'process.env.NODE_ENV': '"production"' },
    esbuildOptions(options) {
      options.jsx = 'automatic'
      options.alias = alias
    },
  },
  // Server entry: helpers app authors import inside their own worker
  // (refundInvoice, requireSubscription, room handlers, etc.). Documentation references
  // `import { ... } from 'deepspace/server'`, so this also needs a matching
  // `exports['./server']` in package.json.
  {
    entry: { server: 'src/server/index.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    external: [
      'better-auth',
      'better-auth/plugins',
      'jose',
      'yjs',
      'hono',
      'ai',
      '@ai-sdk/anthropic',
      '@ai-sdk/openai',
      '@ai-sdk/openai-compatible',
      /^cloudflare:.*/,
      /^node:.*/,
    ],
    esbuildOptions(options) {
      options.alias = alias
    },
  },
])

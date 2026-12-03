// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - tanstackStart, viteReact, tailwindcss, tsConfigPaths, componentTagger (dev-only),
//     VITE_* env injection, @ path alias, React/TanStack dedupe,
//     error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... } }) if needed.
import { fileURLToPath } from "node:url";
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

// Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
export default defineConfig({
  tanstackStart: {
    server: { entry: "server" },
  },
  // Pin the deploy target to Netlify (overrides the default cloudflare-module preset).
  // Ignored inside a Lovable build, where LOVABLE_NITRO_PRESET wins.
  nitro: {
    preset: "netlify",
    // @coral-xyz/anchor ships a broken "ESM" entry (dist/esm/index.js) that still
    // contains top-level `exports.x = require(...)` statements, which are invalid
    // in a real ES module and crash the bundled serverless function at load time
    // ("ReferenceError: exports is not defined in ES module scope"). Point it at
    // its clean CommonJS build so the Rollup CommonJS plugin transforms it
    // correctly instead of emitting broken ESM.
    alias: {
      "@coral-xyz/anchor": fileURLToPath(
        new URL("./node_modules/@coral-xyz/anchor/dist/cjs/index.js", import.meta.url),
      ),
    },
    // Also let the CommonJS plugin transform any other mixed ESM/CJS modules
    // (e.g. @pump-fun/*) instead of leaving `exports.`/`require` in ESM output.
    commonJS: {
      transformMixedEsModules: true,
    },
    // @napi-rs/canvas ships a native .node binary, and the per-platform partner
    // package (@napi-rs/canvas-<platform>) is a sibling that the default matcher
    // misses. Keep only the binary and the partner packages external for Rollup
    // (so it never tries to parse a native library) while leaving the JS entry
    // traceable — that lets Nitro copy the whole family, including the platform
    // binary, into the serverless bundle.
    traceDeps: ['@napi-rs/canvas*'],
    rollupConfig: {
      external: [/\.node$/, /@napi-rs[\\/]canvas-/],
    },
  } as any,
  vite: {
    server: {
      // Allow Cloudflare quick-tunnel hostnames to reach the dev server
      // (Vite blocks unknown Host headers by default, which returned 403).
      allowedHosts: [".trycloudflare.com"],
    },
    resolve: {
      alias: {
        // rpc-websockets only exports "browser"/"node" conditions; the hosting runtime
        // matches neither, so point it at the browser build (uses native WebSocket).
        "rpc-websockets": fileURLToPath(
          new URL("./node_modules/rpc-websockets/dist/index.browser.mjs", import.meta.url),
        ),
      },
    },
  },
});

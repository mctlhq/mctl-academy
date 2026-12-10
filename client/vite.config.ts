import { defineConfig } from "vitest/config";
import vue from "@vitejs/plugin-vue";

// Vue 3 + Vite scaffold (PLAN.md Track C / PR6). See ../CLAUDE.md and
// ../PLAN.md for scope.
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    // The A7 server's pure policy and the fixtures of ../tests are plain Node ESM that find their files with
    // `new URL(relative, import.meta.url)`; Vite rewrites that pattern as an asset URL, so they load natively.
    server: { deps: { external: [/\/(tests|server|shared)\/.*\.mjs$/] } },
  },
});

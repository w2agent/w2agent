import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^undici$/,
        replacement: fileURLToPath(new URL("./tests/helpers/undici-shim.ts", import.meta.url)),
      },
    ],
  },
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./tests/helpers/native-fetch.ts"],
    // Many tests build TypeScript programs or spawn processes, which takes
    // several times longer on a slow shared CI runner than on a dev machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    exclude: ["tests/integration.test.ts", "node_modules"],
  },
});

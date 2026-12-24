import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Most tests spawn the built CLI, often several times, which takes several
    // times longer on a slow shared CI runner than on a dev machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Port 1 on loopback is closed: a test that forgets to set its own API URL
    // gets a connection error instead of reaching the hosted service.
    env: { W2AGENT_API_URL: "http://127.0.0.1:1" },
  },
});

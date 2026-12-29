// Tests map "undici" to this file (vitest.config.ts), so that a test that replaces the global
// `fetch` also replaces the engine's. The engine itself must never look at the global one.
import { createRequire } from "node:module";

const real = createRequire(import.meta.url)("undici") as typeof import("undici");

export const { Agent, buildConnector, EnvHttpProxyAgent, FormData } = real;

export const fetch: typeof real.fetch = (input, init) => {
  const native = (globalThis as unknown as Record<symbol, unknown>)[
    Symbol.for("w2agent.test.native-fetch")
  ];
  if (globalThis.fetch === native) return real.fetch(input, init);
  const { dispatcher: _, ...rest } = init ?? {};
  return (globalThis.fetch as unknown as typeof real.fetch)(input, rest);
};

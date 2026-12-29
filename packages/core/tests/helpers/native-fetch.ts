// A setup file: it keeps Node's own fetch before any test can replace it (see undici-shim.ts).
const store = globalThis as unknown as Record<symbol, typeof fetch>;
store[Symbol.for("w2agent.test.native-fetch")] ??= globalThis.fetch;

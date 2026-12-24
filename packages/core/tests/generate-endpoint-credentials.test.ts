import { afterEach, describe, expect, it, vi } from "vitest";
import { runGenerate } from "../src/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runGenerate refuses an endpoint with credentials", () => {
  it.each(["a2aEndpoint", "mcpEndpoint"] as const)("%s", async (option) => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    for (const value of [
      "https://user:canary@localhost/a2a",
      "https://john.doe:12/canary@localhost",
      "https://user:canary%40localhost",
      "https:\\\\user:canary@localhost",
    ]) {
      const error = await runGenerate("https://site.test", { [option]: value }).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(new RegExp(`Invalid ${option}: it must not contain cred`));
      expect(error?.message).not.toContain("canary");
    }
    expect(fetched).not.toHaveBeenCalled();
  });
});

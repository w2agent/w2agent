import { afterEach, describe, expect, it, vi } from "vitest";
import { runGenerate } from "../src/index.js";
import { secretParameters, withoutParameters } from "../src/shared/secret-parameters.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const clean = (url: string) => withoutParameters(url, secretParameters(url));

describe("secrets in a URL", () => {
  it.each([
    "token",
    "access_token",
    "api_key",
    "apiKey",
    "key",
    "client-secret",
    "SIGNATURE",
    "sig",
    "auth",
    "password",
    "x-vercel-protection-bypass",
    "_vercel_share",
    "X-Amz-Signature",
    "X-Amz-Credential",
    "%74oken",
  ])("removes %s", (name) => {
    expect(clean(`https://a.test/p?${name}=s3cret`)).toBe("https://a.test/p");
    expect(clean(`https://a.test/p?id=7&${name}=s3cret&b=%20+x#top`)).toBe(
      "https://a.test/p?id=7&b=%20+x#top",
    );
  });

  it("removes one from the fragment", () => {
    expect(clean("https://a.test/#access_token=s3cret&state=1")).toBe("https://a.test/#state=1");
  });

  it.each([
    "https://a.test",
    "https://a.test/?page=2&lang=de",
    "https://a.test/?keyword=lamp&author=ann&tokens=5&passage=3",
    "https://a.test/?token",
    "https://a.test/?q=token=1",
    "https://a.test/?a=%zz&&b#",
  ])("keeps %s", (url) => {
    expect(clean(url)).toBe(url);
  });
});

describe("runGenerate", () => {
  const files = async (url: string) => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requested.push(String(input));
      const { pathname } = new URL(input);
      if (pathname !== "/" && pathname !== "/a") return new Response("", { status: 404 });
      return new Response(
        `<title>Shop ${pathname}</title><main><p>${"some words ".repeat(20)}</p><a href="/a?token=ours&id=7">a</a><form action="/f"><input name=q></form></main>`,
        { headers: { "content-type": "text/html" } },
      );
    });
    const result = await runGenerate(url, {
      platform: "nextjs",
      formats: ["llms-txt", "full", "markdown", "faq", "schema-org", "mcp-server", "webmcp"],
    });
    return { requested, result, text: JSON.stringify(result) };
  };

  it("uses the token of the start URL and leaves it out of every file", async () => {
    const { requested, text, result } = await files("https://a.test/?token=s3cret&lang=de");
    expect(requested).toContain("https://a.test/?token=s3cret&lang=de");
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain("token=ours");
    expect(result.url).toBe("https://a.test/?lang=de");
    expect(text).toContain("https://a.test/?lang=de");
    expect(text).toContain("https://a.test/a?id=7");
  });

  it("keeps the same parameter of a page when the start URL has none", async () => {
    const { text } = await files("https://a.test/?lang=de");
    expect(text).toContain("https://a.test/a?token=ours&id=7");
  });
});

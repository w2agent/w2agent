import { afterEach, describe, expect, it, vi } from "vitest";
import { ecommerceCheckoutAccessible } from "../src/audit/checks/ecommerce.js";
import { localBusinessBookingAccessible } from "../src/audit/checks/local-business.js";
import { apiEndpoints, webmcpImperative } from "../src/audit/checks/protocols.js";
import type { Check, FetchedPage, SiteMetadata } from "../src/audit/types.js";
import { readBusiness } from "../src/generate/local-business.js";
import { generateSchemaOrg } from "../src/generate/schema-org.js";
import { findCrawledSearchAction } from "../src/generate/search-action.js";
import type { GenerateContext } from "../src/generate/types.js";
import { detectTools } from "../src/index.js";
import { parseHTML, parseOnce } from "../src/shared/html-parser.js";
import { linksLike, readPageFacts } from "../src/shared/page-facts.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const page = (html: string, url = "https://a.test/"): FetchedPage => ({
  url,
  status: 200,
  html,
  headers: {},
  responseTime: 1,
});
const run = (check: Check, html: string, metadata: Partial<SiteMetadata> = {}) =>
  check.run([page(html)], {
    baseUrl: "https://a.test",
    wellKnown: {},
    ...metadata,
  } as SiteMetadata);
const many = (make: (i: number) => string) =>
  Array.from({ length: 1_500 }, (_, i) => make(i)).join("");

describe("a check that reads few links of a page", () => {
  it("finds the checkout after many links that only look like one", async () => {
    const decoys = many(
      (i) =>
        `<a href="/p/${i}?tag=cart">x</a><a href="/cartoon/${i}">x</a><a href="/cart?ref=${i}">x</a>`,
    );
    const robotsTxt = "User-agent: *\nDisallow: /checkout";
    const result = await run(ecommerceCheckoutAccessible, `${decoys}<a href="/checkout">x</a>`, {
      robotsTxt,
    });
    expect(result.status).not.toBe("pass");
    expect(result.message).toContain("/checkout");
  });

  it("reads the links of a page with a very long address once", () => {
    const long = page(
      many((i) => `<a href="/p/${i}">x</a>`),
      `https://a.test/?${"q".repeat(900_000)}`,
    );
    const start = performance.now();
    expect(linksLike(() => false)(long)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("does not take a link to another host for one with the same path", async () => {
    const html = "<a href=http:checkout>x</a><a href=/checkout>x</a>";
    const result = await run(ecommerceCheckoutAccessible, html, {
      robotsTxt: "User-agent: *\nDisallow: /checkout",
    });
    expect(result.status).toBe("fail");
  });

  it.each([
    "https://resy%2ecom/r",
    "https://re\tsy.com/r",
    "https://ｒｅｓｙ.com/r",
  ])("finds a booking site in any spelling: %s", async (href) => {
    const result = await run(localBusinessBookingAccessible, `<a href="${href}">x</a>`);
    expect(result.status).toBe("pass");
  });

  it("finds a script of the site after many copies of another script", async () => {
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response("navigator.modelContext.registerTool({ name: 'a' })"),
      );
    const copies = many(() => '<script src="https://cdn.test/x.js"></script>');
    const result = await run(webmcpImperative, `${copies}<script src="/tool.js"></script>`);
    expect(fetched).toHaveBeenCalledOnce();
    expect(result.status).toBe("pass");
  });

  it("reads only the start of the text of a link", async () => {
    const link = (text: string) => run(apiEndpoints, `<a href="/x">${text}</a>`);
    expect((await link(`${"word ".repeat(200)}API reference`)).status).toBe("pass");
    expect((await link(`${"word ".repeat(20_000)}API reference`)).status).toBe("fail");
  });
});

describe("a kept fact", () => {
  it("keeps no DOM when a generator is used without runGenerate", () => {
    const rawPages = [page("<title>a</title>"), page("<title>b</title>", "https://a.test/b")];
    const ctx = {
      pages: [],
      rawPages,
      metadata: { baseUrl: "https://a.test", wellKnown: {} },
      baseUrl: "https://a.test",
    } as unknown as GenerateContext;
    generateSchemaOrg(ctx);
    detectTools(ctx);
    // `parseOnce` gives the same object again only when the page is kept.
    for (const p of rawPages) expect(parseOnce(p)).not.toBe(parseOnce(p));
  });

  it("is read again when only the URL of the page changes", () => {
    const restaurant = page(
      '<script type="application/ld+json">{"@type":"Restaurant","name":"Luigi"}</script>',
      "https://a.test/old",
    );
    expect(readBusiness(restaurant)[0].url).toBe("https://a.test/old");
    restaurant.url = "https://a.test/new";
    expect(readBusiness(restaurant)[0].url).toBe("https://a.test/new");
  });

  it("finds a search template after many copies of one that is not allowed", () => {
    const target = [
      ...Array(200).fill("https://other.test/?q={search_term_string}"),
      "/find?q={search_term_string}",
    ];
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "SearchAction", target })}</script>`;
    const found = findCrawledSearchAction([page(html)], "https://a.test", undefined);
    expect(found?.template).toBe("https://a.test/find?q={search_term_string}");
  });

  it("holds the search templates, so no page is parsed again for them", () => {
    const action = (target: string) =>
      `<script type="application/ld+json">${JSON.stringify({ "@type": "SearchAction", target })}</script>`;
    const pages = [
      page(action("https://other.test/?q={search_term_string}")),
      page(action("/find?q={search_term_string}"), "https://a.test/b"),
    ];
    const parse = vi.fn((p: FetchedPage) => parseHTML(p.html));
    readPageFacts(pages, parse);
    const stringify = vi.spyOn(JSON, "parse");
    const found = findCrawledSearchAction(pages, "https://a.test", undefined);
    expect(found?.template).toBe("https://a.test/find?q={search_term_string}");
    expect(stringify).not.toHaveBeenCalled();
    expect(parse).toHaveBeenCalledTimes(2);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { crawlSite } from "../src/audit/crawler.js";
import { DEFAULT_OPTIONS } from "../src/audit/types.js";

const SITE = "https://shop.test";
const HTML = "<!doctype html><html><body><main><h1>Lamps</h1></main></body></html>";

type Route = () => Response | Promise<Response>;

const page: Route = () => new Response(HTML, { headers: { "content-type": "text/html" } });
const typed =
  (body: string, type: string): Route =>
  () =>
    new Response(body, { headers: { "content-type": type } });
const untyped =
  (body: string): Route =>
  () =>
    new Response(new TextEncoder().encode(body));
const xml = (body: string) => typed(`<?xml version="1.0"?>${body}`, "application/xml");
const urlset = (...urls: string[]) =>
  xml(`<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);
const index = (...urls: string[]) =>
  xml(
    `<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`,
  );

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The homepage has no links, so the pages come from the sitemap fallback. */
async function crawl(routes: Record<string, Route>, isAllowedTarget?: (url: string) => boolean) {
  const fetched: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    fetched.push(url);
    const path = url.startsWith(SITE) ? url.slice(SITE.length) : url;
    const route = path === "/" ? page : routes[path];
    return route ? route() : new Response("", { status: 404 });
  });
  const { pages } = await crawlSite(`${SITE}/`, {
    ...DEFAULT_OPTIONS,
    maxPages: 10,
    timeout: 1000,
    requestDelay: 0,
    isAllowedTarget,
  });
  return { found: pages.slice(1).map((p) => p.url.replace(SITE, "")), fetched };
}

describe("sitemap fallback with a sitemap index", () => {
  it("scores the pages of the child sitemaps, not the child sitemaps", async () => {
    const { found } = await crawl({
      "/sitemap.xml": index(`${SITE}/sm/1.xml`, `${SITE}/sm/2.xml`),
      "/sm/1.xml": urlset(`${SITE}/`, `${SITE}/a`, `${SITE}/b`),
      "/sm/2.xml": urlset(`${SITE}/b`, `${SITE}/c`),
      "/a": page,
      "/b": page,
      "/c": page,
    });
    expect(found).toEqual(["/a", "/b", "/c"]);
  });

  it("stops reading child sitemaps when it has enough pages, and adds at most 5", async () => {
    const paths = Array.from({ length: 8 }, (_, i) => `/p${i}`);
    const { found, fetched } = await crawl({
      "/sitemap.xml": index(`${SITE}/sm/1.xml`, `${SITE}/sm/2.xml`),
      "/sm/1.xml": urlset(...paths.map((p) => SITE + p)),
      ...Object.fromEntries(paths.map((p) => [p, page])),
    });
    expect(found).toEqual(paths.slice(0, 5));
    expect(fetched).not.toContain(`${SITE}/sm/2.xml`);
  });

  it("reads at most 5 child sitemaps", async () => {
    const children = Array.from({ length: 50 }, (_, i) => `${SITE}/sm/${i}.xml`);
    const { found, fetched } = await crawl({ "/sitemap.xml": index(...children) });
    expect(found).toEqual([]);
    expect(fetched.filter((u) => u.includes("/sm/"))).toEqual(children.slice(0, 5));
  });

  it("does not follow an index inside an index", async () => {
    const { found, fetched } = await crawl({
      "/sitemap.xml": index(`${SITE}/sm/1.xml`),
      "/sm/1.xml": index(`${SITE}/sm/deep.xml`),
      "/sm/deep.xml": urlset(`${SITE}/a`),
      "/a": page,
    });
    expect(found).toEqual([]);
    expect(fetched).not.toContain(`${SITE}/sm/deep.xml`);
  });

  it("fetches no child sitemap or page that is on another site or that the hook refuses", async () => {
    const { found, fetched } = await crawl(
      {
        "/sitemap.xml": index(
          "https://other.test/sm.xml",
          "https://internal.shop.test/sm.xml",
          `${SITE}/sm/1.xml`,
        ),
        "/sm/1.xml": urlset("https://internal.shop.test/admin", `${SITE}/a`),
        "https://other.test/sm.xml": urlset(`${SITE}/b`),
        "https://internal.shop.test/sm.xml": urlset(`${SITE}/b`),
        "/a": page,
        "/b": page,
      },
      (url) => !url.includes("internal."),
    );
    expect(found).toEqual(["/a"]);
    expect(fetched.filter((u) => !u.startsWith(`${SITE}/`) && u.includes("sm.xml"))).toEqual([]);
    expect(fetched.some((u) => u.includes("internal."))).toBe(false);
  });

  it("shares one time budget between child sitemaps and pages", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const slow: Route = () => {
      vi.setSystemTime(Date.now() + 2000);
      return urlset(`${SITE}/a`)();
    };
    // The budget is 3 seconds: two slow files use it up, so the page is not requested.
    const { found, fetched } = await crawl({
      "/sitemap.xml": index(...[1, 2, 3].map((i) => `${SITE}/sm/${i}.xml`)),
      "/sm/1.xml": slow,
      "/sm/2.xml": slow,
      "/sm/3.xml": slow,
      "/a": page,
    });
    expect(fetched.filter((u) => u.includes("/sm/"))).toHaveLength(2);
    expect(found).toEqual([]);
  });
});

describe("sitemap fallback and the sitemap text", () => {
  it("a sitemap that names <sitemapindex> in a comment is still a list of pages", async () => {
    const url = "https://www.shop.test/item";
    const { found } = await crawl({
      "/sitemap.xml": xml(
        `<urlset><!-- not a <sitemapindex> --><url><loc>${url}</loc></url></urlset>`,
      ),
      [url]: page,
    });
    expect(found).toEqual([url]);
  });

  it("decodes & in the URLs of an index and its child sitemaps", async () => {
    const { found } = await crawl({
      "/sitemap.xml": index(`${SITE}/sm.xml?from=1&amp;to=9`),
      "/sm.xml?from=1&to=9": urlset(`${SITE}/a?b=1&#38;c=2`),
      "/a?b=1&c=2": page,
    });
    expect(found).toEqual(["/a?b=1&c=2"]);
  });
});

describe("sitemap fallback and responses that are not pages", () => {
  it.each<[string, Route, boolean]>([
    ["text/html", page, true],
    ["application/xhtml+xml", typed(HTML, "application/xhtml+xml; charset=utf-8"), true],
    ["no type and an HTML body", untyped(HTML), true],
    ["application/xml", xml("<rss></rss>"), false],
    ["application/pdf", typed("%PDF-1.7", "application/pdf"), false],
    ["text/plain", typed("notes", "text/plain"), false],
    ["no type and an XML body", untyped("<urlset></urlset>"), false],
    ["no type and a feed", untyped("<feed><body>News</body></feed>"), false],
    ["XML sent as text/html", typed('<?xml version="1.0"?><note/>', "text/html"), false],
    ["a feed sent as text/html", typed("<rss></rss>", "text/html"), false],
    [
      "XHTML with an XML declaration",
      typed(`<?xml version="1.0"?>${HTML.replace("<!doctype html>", "")}`, "text/html"),
      true,
    ],
  ])("%s", async (_label, route, counted) => {
    // On another host of the site, so that only the fallback requests it.
    const url = "https://www.shop.test/item";
    const { found, fetched } = await crawl({ "/sitemap.xml": urlset(url), [url]: route });
    expect(fetched).toContain(url);
    expect(found).toEqual(counted ? [url] : []);
  });
});

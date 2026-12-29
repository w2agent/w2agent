import { afterEach, describe, expect, it, vi } from "vitest";
import { crawlPages } from "../src/audit/crawler.js";
import { type AuditOptions, DEFAULT_OPTIONS, type FetchedPage } from "../src/audit/types.js";
import { type AuditError, allChecks, crawlSite, runAudit, runGenerate } from "../src/index.js";
import { before as waitUntil } from "../src/shared/deadline.js";

// The requests that a deadline must also end: files that the website declares, child sitemaps and the
// homepage of an audit with prefetched pages.

const SITE = "https://site.test/";
const SPEC = "https://api.site.test/openapi.json";
const CATALOG = "https://site.test/.well-known/ai-catalog.json";
const CARD = "https://cards.site.test/card.json";
const PRIVATE = [
  "http://10.0.0.1/openapi.json",
  "http://169.254.169.254/card",
  "http://10.0.0.2/mcp",
];

type Answer = (signal?: AbortSignal | null) => Response | Promise<Response>;

const html =
  (body: string): Answer =>
  () =>
    new Response(body, { headers: { "content-type": "text/html" } });
const json =
  (value: unknown, type = "application/json"): Answer =>
  () =>
    new Response(JSON.stringify(value), { headers: { "content-type": type } });
const never: Answer = (signal) =>
  new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
const catalog = (...urls: string[]) =>
  json({
    entries: urls.map((url) => ({
      identifier: "urn:air:site.test:mcp:server",
      type: "application/mcp-server-card+json",
      url,
    })),
  });
const card = (url: string) => json({ name: "Server", remotes: [{ type: "streamable-http", url }] });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs with fake time. A URL that is not in `routes` is a 404. */
async function timed<T>(routes: Record<string, Answer>, run: (start: number) => Promise<T>) {
  vi.useFakeTimers();
  const start = Date.now();
  const requests: { url: string; at: number }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push({ url, at: Date.now() - start });
    return routes[url]?.(init?.signal) ?? new Response("", { status: 404 });
  });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  let ms = -1;
  const settled = run(start)
    .then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error: error as AuditError }),
    )
    .finally(() => {
      ms = Date.now() - start;
    });
  await vi.runAllTimersAsync();
  return {
    ...(await settled),
    ms,
    urls: requests.map((r) => r.url),
    lastRequest: Math.max(...requests.map((r) => r.at)),
  };
}

const audit = (options: Partial<AuditOptions>) =>
  runAudit(SITE, { maxPages: 1, requestDelay: 0, ...options }, undefined, allChecks);

describe("files that a website declares, in a run with a deadline", () => {
  const homepage = (spec: string) => html(`<head><link rel="service-desc" href="${spec}"></head>`);

  it.each<[string, Record<string, Answer>, string]>([
    ["an API file", { [SITE]: homepage(SPEC), [SPEC]: never }, SPEC],
    ["a server card", { [SITE]: html("<p>x</p>"), [CATALOG]: catalog(CARD), [CARD]: never }, CARD],
    [
      "an MCP server",
      {
        [SITE]: html("<p>x</p>"),
        [CATALOG]: catalog(CARD),
        [CARD]: card("https://mcp.site.test/mcp"),
        "https://mcp.site.test/mcp": never,
      },
      "https://mcp.site.test/mcp",
    ],
  ])("ends with a typed error when %s never answers", async (_name, routes, declared) => {
    const DEADLINE = 3_000;
    const { error, ms, urls, lastRequest } = await timed(routes, (start) =>
      audit({ pageDeadline: start + 2_000, deadline: start + DEADLINE }),
    );
    expect(urls).toContain(declared);
    expect(error?.kind).toBe("timeout");
    expect(ms).toBe(DEADLINE);
    expect(lastRequest).toBeLessThan(DEADLINE);
  });

  it("scores the site when they are refused before the deadline", async () => {
    const { value } = await timed({ [SITE]: homepage(SPEC), [SPEC]: never }, (start) =>
      audit({ pageDeadline: start + 40_000, deadline: start + 50_000 }),
    );
    expect(value?.pagesScanned).toBe(1);
  });

  // The guard of declared addresses applies when the caller gives none. A deadline must not count as
  // a guard of the caller.
  it("does not open a private address of a public site", async () => {
    const [spec, privateCard, server] = PRIVATE;
    const { value, urls } = await timed(
      {
        [SITE]: homepage(spec),
        [CATALOG]: catalog(privateCard, CARD),
        [CARD]: card(server),
      },
      (start) => audit({ deadline: start + 50_000 }),
    );
    expect(value?.pagesScanned).toBe(1);
    expect(urls).toContain(CARD);
    expect(urls.filter((url) => PRIVATE.includes(url))).toEqual([]);
  });

  it("asks the hook of the caller itself", async () => {
    const isAllowedTarget = vi.fn((url: string) => url !== SPEC);
    const { urls } = await timed({ [SITE]: homepage(SPEC) }, (start) =>
      audit({ deadline: start + 50_000, isAllowedTarget }),
    );
    expect(isAllowedTarget).toHaveBeenCalledWith(SPEC);
    expect(urls).not.toContain(SPEC);
  });
});

describe("the sitemap fallback, in a crawl with a page deadline", () => {
  const index = (...urls: string[]) =>
    `<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`;
  const child = `${SITE}child.xml`;
  const PAGE_DEADLINE = 4_000;

  it.each<[string, Record<string, Answer>]>([
    ["child sitemap", { [child]: never }],
    [
      "page of one",
      {
        [child]: html(
          `<urlset><url><loc>${SITE}a</loc></url><url><loc>${SITE}b</loc></url></urlset>`,
        ),
        [`${SITE}a`]: never,
      },
    ],
  ])("does not wait for a %s after it", async (name, routes) => {
    const homepage = { url: SITE, status: 200, html: "<p>x</p>", headers: {}, responseTime: 1 };
    const metadata = { baseUrl: "https://site.test", sitemapXml: index(child) };
    const { value, ms, urls } = await timed(routes, (start) =>
      crawlPages(
        SITE,
        homepage as FetchedPage,
        metadata as unknown as Parameters<typeof crawlPages>[2],
        { ...DEFAULT_OPTIONS, pageDeadline: start + PAGE_DEADLINE },
      ),
    );
    expect(urls).toContain(child);
    expect(urls).not.toContain(`${SITE}b`);
    expect(value?.pages).toHaveLength(1);
    const unread = name === "child sitemap" ? [] : [`${SITE}a`, `${SITE}b`];
    expect(value?.unreadPages).toBe(unread.length);
    expect(value?.unansweredUrls).toEqual(unread);
    expect(ms).toBe(PAGE_DEADLINE);
  });
});

describe("the limits of a run", () => {
  const paths = Array.from({ length: 30 }, (_, i) => `${SITE}s${i}/page`);
  const slowPages: Record<string, Answer> = {
    [SITE]: html(paths.map((p) => `<a href="${p}">x</a>`).join("")),
    ...Object.fromEntries(paths.map((p) => [p, never])),
  };

  it("stop the page crawl at the deadline when there is no page deadline", async () => {
    const { value, ms, lastRequest } = await timed(slowPages, (start) =>
      crawlSite(SITE, { ...DEFAULT_OPTIONS, deadline: start + 40_000 }),
    );
    expect(value?.pages).toHaveLength(1);
    expect(value?.unreadPages).toBe(19);
    expect(value?.unansweredUrls).toHaveLength(19);
    expect(ms).toBe(40_000);
    expect(lastRequest).toBeLessThan(40_000);
  });

  it("apply to an audit with prefetched pages", async () => {
    const page = (url: string) => ({
      url,
      status: 200,
      html: "<p>x</p>",
      headers: {},
      responseTime: 1,
    });
    const prefetchedMetadata = { baseUrl: "https://site.test", wellKnown: {} };
    const run = (maxPages: number) => (start: number) =>
      runAudit(
        SITE,
        {
          maxPages,
          deadline: start + 5_000,
          prefetchedPages: [page(`${SITE}a`), page(`${SITE}b`)],
          prefetchedMetadata,
        } as Partial<AuditOptions>,
        undefined,
        [],
      );
    for (const maxPages of [1, 2]) {
      const { error, ms } = await timed({ [SITE]: never }, run(maxPages));
      expect(error?.kind).toBe("timeout");
      expect(ms).toBe(5_000);
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  const sitemap = (...urls: string[]): Answer =>
    html(`<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);

  it("do not count a page of the fallback next to the selected ones", async () => {
    const deep = Array.from({ length: 60 }, (_, i) => `${SITE}a/b/c/s${i}`);
    const { value } = await timed(
      {
        [SITE]: html("<p>x</p>"),
        [`${SITE}sitemap.xml`]: sitemap(...deep, ...paths),
        ...Object.fromEntries([...deep, ...paths].map((u) => [u, never])),
      },
      (start) =>
        crawlSite(SITE, { ...DEFAULT_OPTIONS, maxPages: 10, pageDeadline: start + 40_000 }),
    );
    expect(value?.unreadPages).toBe(9);
    // A caller with stored pages must still learn about those of the fallback.
    expect(value?.unansweredUrls).toHaveLength(9 + 5);
  });

  it("do not count a page that the fallback reads after the 120 s", async () => {
    // 19 pages are selected. The first 14 cost 20 s each and give nothing.
    const slow = paths.slice(0, 14);
    const fast = Array.from({ length: 5 }, (_, i) => `${SITE}a/b/c/d${i}`);
    const fail: Answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      throw new TypeError("no answer");
    };
    const { value, urls } = await timed(
      {
        [SITE]: html("<p>x</p>"),
        [`${SITE}sitemap.xml`]: sitemap(...fast, ...slow),
        ...Object.fromEntries(slow.map((u) => [u, fail])),
        ...Object.fromEntries(fast.map((u) => [u, html("<p>x</p>")])),
      },
      () => crawlSite(SITE, { ...DEFAULT_OPTIONS, maxPages: 20 }),
    );
    const neverAsked = [...slow, ...fast].filter((u) => !urls.includes(u));
    expect(value?.pages.length).toBeGreaterThan(1);
    expect(neverAsked.length).toBeGreaterThan(0);
    expect(value?.unreadPages).toBe(neverAsked.length);
  });

  it("end generate with a typed error when the pages took all the time", async () => {
    const quick = Object.fromEntries(paths.slice(1).map((u) => [u, html("<p>x</p>")]));
    const run = (limits: (start: number) => object) =>
      timed({ ...slowPages, ...quick }, (start) =>
        runGenerate(SITE, { maxPages: 20, formats: ["llms-txt"], ...limits(start) }),
      );
    expect((await run((start) => ({ deadline: start + 40_000 }))).error?.kind).toBe("timeout");
    vi.useRealTimers();
    vi.restoreAllMocks();
    const both = await run((start) => ({ pageDeadline: start + 40_000, deadline: start + 50_000 }));
    expect(both.value?.pagesProcessed).toBeGreaterThan(10);
  });

  it("leave nothing behind for a later audit of the same prefetched objects", async () => {
    const prefetchedPages = [
      { url: SITE, status: 200, html: "<p>x</p>", headers: {}, responseTime: 1 },
    ];
    const entries = await catalog(CARD)().text();
    const prefetchedMetadata = {
      baseUrl: "https://site.test",
      wellKnown: { "ai-catalog.json": entries },
    } as unknown as AuditOptions["prefetchedMetadata"];
    const status = async (ms?: number) => {
      const { value, error } = await timed(
        { [CARD]: card("https://mcp.site.test/mcp"), "https://docs.site.test/": html("API docs") },
        (start) =>
          audit({
            prefetchedPages,
            prefetchedMetadata,
            deadline: ms === undefined ? ms : start + ms,
          }),
      );
      vi.useRealTimers();
      vi.restoreAllMocks();
      const checks = value?.categories.flatMap((c) => c.checks) ?? [];
      return (
        error?.kind ??
        ["developer-portal", "mcp-server-card"].map(
          (id) => checks.find((c) => c.id === id)?.message,
        )
      );
    };
    expect(await status(0)).toBe("timeout");
    const again = await status();
    expect(again).toEqual([expect.any(String), expect.stringContaining(CARD)]);
  });

  it("are not over before their time, however far away", async () => {
    vi.useFakeTimers();
    const time = Date.now() + 31 * 24 * 60 * 60 * 1000;
    const late = waitUntil(time, new Promise<number>(() => {}), () => Date.now());
    await vi.runAllTimersAsync();
    expect(await late).toBe(time);
  });

  // With real timers: Node fires a timer of more than 24.8 days at once.
  it.each([
    ["in a year", 365 * 24 * 60 * 60 * 1000],
    ["never", Number.POSITIVE_INFINITY],
  ])("allow a deadline that comes %s", async (_name, ms) => {
    const work = new Promise<string>((resolve) => setTimeout(resolve, 50, "done"));
    expect(await waitUntil(Date.now() + ms, work, () => "late")).toBe("done");
  });
});

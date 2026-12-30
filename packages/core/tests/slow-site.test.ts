import { afterEach, describe, expect, it, vi } from "vitest";
import { crawlPages } from "../src/audit/crawler.js";
import { AuditError } from "../src/audit/errors.js";
import { DEFAULT_OPTIONS, type FetchedPage } from "../src/audit/types.js";
import { allChecks, isUnanswered, runAudit, runGenerate } from "../src/index.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const URL = "https://a.test/";

describe("a crawl without a deadline", () => {
  const sitemapOf = (count: number) =>
    Array.from({ length: count }, (_, i) => `<url><loc>${URL}s${i}/page</loc></url>`).join("");

  /** Crawls with fake time. `answer` gives the page, or throws, after `ms`. */
  async function crawl(maxPages: number, ms: number, pageDeadline?: number) {
    vi.useFakeTimers();
    const asked = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      asked.add(String(input));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return new Response("<p>x</p>", { headers: { "content-type": "text/html" } });
    });
    const homepage = { url: URL, status: 200, html: "<p>x</p>", headers: {}, responseTime: 1 };
    const metadata = { baseUrl: "https://a.test", sitemapXml: sitemapOf(200) };
    const start = Date.now();
    let took = 0;
    const run = crawlPages(
      URL,
      homepage as FetchedPage,
      metadata as unknown as Parameters<typeof crawlPages>[2],
      { ...DEFAULT_OPTIONS, timeout: 30_000, maxPages, pageDeadline },
    ).then((result) => {
      took = Date.now() - start;
      return result;
    });
    await vi.runAllTimersAsync();
    return { ...(await run), asked: asked.size, took };
  }

  // The headers come at once and the body after 25 s: a page over the timeout that is still read.
  const slowBody = async (maxPages: number) => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 25_000));
          controller.enqueue(new TextEncoder().encode("<p>x</p>"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/html" } });
    });
    const homepage = { url: URL, status: 200, html: "<p>x</p>", headers: {}, responseTime: 1 };
    const metadata = { baseUrl: "https://a.test", sitemapXml: sitemapOf(200) };
    const run = crawlPages(
      URL,
      homepage as FetchedPage,
      metadata as unknown as Parameters<typeof crawlPages>[2],
      { ...DEFAULT_OPTIONS, timeout: 10_000, maxPages },
    );
    await vi.runAllTimersAsync();
    return run;
  };

  it("stops when slow pages took 120 s together, and keeps those it has", async () => {
    const { pages, unreadPages } = await slowBody(100);
    expect(pages.length).toBeGreaterThanOrEqual(10);
    expect(pages.length).toBeLessThanOrEqual(13);
    expect(pages.length + (unreadPages ?? 0)).toBe(100);
  });

  it("names the pages that it has no answer for", async () => {
    const { pages, unansweredUrls } = await slowBody(100);
    const read = new Set(pages.map((p) => p.url));
    expect(unansweredUrls).toHaveLength(100 - pages.length);
    expect(unansweredUrls.filter((u) => read.has(u))).toEqual([]);
  });

  it("reads all pages of an audit, however slow they are", async () => {
    const { pages, unreadPages } = await slowBody(10);
    expect(pages).toHaveLength(10);
    expect(unreadPages).toBe(0);
  });

  it("does not limit a large site that answers", async () => {
    const { pages, unreadPages, took } = await crawl(100, 5_000);
    expect(pages).toHaveLength(100);
    expect(unreadPages).toBe(0);
    expect(took).toBeGreaterThan(120_000);
  });

  it("uses the deadline of the caller instead when there is one", async () => {
    const { took } = await crawl(100, 5_000, Date.now() + 60_000);
    expect(took).toBe(60_000);
  });

  it("stops the link crawl of generate", async () => {
    vi.useFakeTimers();
    const paths = Array.from({ length: 60 }, (_, i) => `/s${i}/page`);
    const asked = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const { pathname } = new globalThis.URL(String(input));
      if (pathname === "/") {
        return new Response(`<p>x</p>${paths.map((p) => `<a href="${p}">x</a>`)}`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (!pathname.endsWith("/page")) return new Response("", { status: 404 });
      asked.add(pathname);
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      return new Response("<p>x</p>", { headers: { "content-type": "text/html" } });
    });
    const run = runGenerate(URL, { maxPages: 60, timeout: 10_000, formats: ["llms-txt"] });
    await vi.runAllTimersAsync();
    expect((await run).pagesProcessed).toBeGreaterThan(0);
    expect(asked.size).toBeLessThanOrEqual(10);
  });
});

describe("a run with a deadline", () => {
  const PAGE_DEADLINE = 40_000;
  const DEADLINE = 50_000;
  const isPage = (path: string) => path.endsWith("/page");
  const paths = Array.from({ length: 30 }, (_, i) => `/s${i}/page`);
  const home = () =>
    new Response(
      `<title>Home</title><p>Some words.</p>${paths.map((p) => `<a href="${p}">x</a>`)}`,
      {
        headers: { "content-type": "text/html" },
      },
    );
  const missing = () => new Response("", { status: 404 });
  const never = (signal?: AbortSignal | null) =>
    new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });

  /** Runs with fake time and reports when the run ended and when its last request started. */
  async function timed<T>(
    answer: (path: string, signal?: AbortSignal | null) => Response | Promise<Response>,
    run: (times: { pageDeadline: number; deadline: number }) => Promise<T>,
  ) {
    let lastRequest = 0;
    vi.useFakeTimers();
    const start = Date.now();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      lastRequest = Date.now() - start;
      return answer(new globalThis.URL(String(input)).pathname, init?.signal);
    });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    let ms = 0;
    const settled = run({ pageDeadline: start + PAGE_DEADLINE, deadline: start + DEADLINE }).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    void settled.then(() => {
      ms = Date.now() - start;
    });
    await vi.runAllTimersAsync();
    return { ...(await settled), ms, lastRequest };
  }
  const audit = (options: object) =>
    runAudit(URL, { maxPages: 10, ...options }, undefined, allChecks);
  const generate = (options: object) =>
    runGenerate(URL, { maxPages: 100, formats: ["llms-txt", "robots-txt"], ...options });

  it("audits the pages that were read in time and says that others are missing", async () => {
    const { value, ms } = await timed((path, signal) => {
      if (path === "/") return home();
      if (isPage(path)) return /^\/s(?:1|2)\//.test(path) ? home() : never(signal);
      return missing();
    }, audit);
    expect(value?.pagesScanned).toBeGreaterThan(0);
    expect(value?.pagesScanned).toBeLessThan(10);
    expect(value?.warnings.map((w) => w.id)).toContain("pages-not-read");
    expect(ms).toBeGreaterThanOrEqual(PAGE_DEADLINE);
    expect(ms).toBeLessThan(DEADLINE);
  });

  it("does not wait for the turn of a page that comes after the deadline", async () => {
    const { value, ms } = await timed((path) => {
      if (path === "/robots.txt") return new Response("User-agent: *\nCrawl-delay: 10");
      return path === "/" || isPage(path) ? home() : missing();
    }, audit);
    expect(value?.pagesScanned).toBeGreaterThan(2);
    expect(ms).toBeLessThan(DEADLINE);
  });

  it.each([
    ["files", (path: string) => path !== "/"],
    ["homepage", (path: string) => path === "/"],
  ])("ends an audit with a typed error when the %s never answer", async (_name, isSilent) => {
    const { error, ms, lastRequest } = await timed(
      (path, signal) => (isSilent(path) ? never(signal) : path === "/" ? home() : missing()),
      audit,
    );
    expect(error).toBeInstanceOf(AuditError);
    expect((error as AuditError).kind).toBe("timeout");
    expect(ms).toBeLessThanOrEqual(DEADLINE);
    // The abandoned work must not go on asking the site.
    expect(lastRequest).toBeLessThanOrEqual(DEADLINE);
  });

  it("names the reason of the homepage when it is known", async () => {
    const { error } = await timed(
      (path, signal) => (path === "/" ? new Response("no", { status: 404 }) : never(signal)),
      audit,
    );
    expect((error as AuditError).kind).toBe("unknown_failure");
  });

  it("ends an audit with a typed error when a check does not end", async () => {
    const { error, ms } = await timed(
      (path) => (path === "/" ? home() : missing()),
      (times) =>
        runAudit(URL, { maxPages: 1, ...times }, undefined, [
          { ...allChecks[0], run: () => new Promise(() => {}) },
        ]),
    );
    expect((error as AuditError).kind).toBe("timeout");
    expect(ms).toBe(DEADLINE);
  });

  it("generates from the pages that were read in time", async () => {
    const { value, ms } = await timed((path, signal) => {
      if (path === "/") return home();
      return isPage(path) ? never(signal) : missing();
    }, generate);
    expect(value?.pagesProcessed).toBe(1);
    expect(value?.files.map((f) => f.filename)).toContain("llms.txt");
    expect(ms).toBeLessThanOrEqual(PAGE_DEADLINE);
  });

  it("ends generate with a typed error when the files never answer", async () => {
    const { error, ms } = await timed(
      (path, signal) => (path === "/" ? home() : never(signal)),
      generate,
    );
    expect((error as AuditError).kind).toBe("timeout");
    expect(ms).toBeLessThanOrEqual(DEADLINE);
  });

  it("stops generate between two pages when the time is over", async () => {
    let now = 0;
    const { value } = await timed(
      (path) => (path === "/" || isPage(path) ? home() : missing()),
      async (times) => {
        const clock = Date.now;
        return runGenerate(
          URL,
          { maxPages: 30, formats: ["llms-txt", "schema-org"], ...times },
          (status) => {
            if (!status.startsWith("Converting")) return;
            // Each look at the clock costs 3 s from here on.
            now = clock();
            vi.spyOn(Date, "now").mockImplementation(() => {
              now += 3_000;
              return now;
            });
          },
        );
      },
    );
    expect(value?.pagesProcessed).toBeGreaterThan(0);
    expect(value?.pagesProcessed).toBeLessThan(25);
    const schema = value?.files.find((f) => f.filename === "schema-org.json")?.content ?? "[]";
    expect(JSON.parse(schema)).toHaveLength(value?.pagesProcessed ?? 0);
  });

  it("ends generate with a typed error when only the homepage never answers", async () => {
    const { error, value } = await timed(
      (path, signal) => (path === "/" ? never(signal) : missing()),
      (times) => runGenerate(URL, { ...times, deadline: times.deadline + 60_000 }),
    );
    expect(value).toBeUndefined();
    expect((error as AuditError).kind).toBe("timeout");
  });

  it("does not parse a page again after the deadline", async () => {
    const product = `<script type="application/ld+json">{"@type":"Product","name":"Lamp","offers":{"price":"1"}}</script><a href="/cart">Cart</a>`;
    const sources: number[] = [];
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (String(text).includes('"Lamp"')) sources.push(1);
      return parse(text, reviver);
    });
    const { value } = await timed(
      (path) =>
        path === "/" || isPage(path)
          ? new Response(`${product}${paths.map((p) => `<a href="${p}">x</a>`)}`, {
              headers: { "content-type": "text/html" },
            })
          : missing(),
      (times) => runGenerate(URL, { maxPages: 10, formats: ["mcp-server"], ...times }),
    );
    expect(value?.siteType?.siteType).toBe("ecommerce");
    expect(value?.files.some((f) => f.filename.endsWith("products.json"))).toBe(true);
    // The crawl reads the homepage a few times. A second pass over the 10 pages would add 10.
    expect(sources.length).toBeLessThan(16);
  });

  it("ends generate with a typed error when the sitemap has only dead pages too", async () => {
    const sitemap = `<urlset><url><loc>${URL}missing</loc></url></urlset>`;
    const { error } = await timed(
      (path, signal) =>
        path === "/"
          ? never(signal)
          : path === "/sitemap.xml"
            ? new Response(sitemap, { headers: { "content-type": "application/xml" } })
            : missing(),
      (times) => runGenerate(URL, { ...times, deadline: times.deadline + 60_000 }),
    );
    expect((error as AuditError)?.kind).toBe("timeout");
  });

  it("reads all pages of a slow site when there is no deadline", async () => {
    const asked = new Set<string>();
    const { value } = await timed(
      (path) => {
        if (path !== "/" && !isPage(path)) return missing();
        if (asked.has(path)) return home();
        asked.add(path);
        return new Response("", { status: 429, headers: { "retry-after": "25" } });
      },
      () => audit({}),
    );
    expect(value?.pagesScanned).toBe(10);
  });

  it("gives an ordinary site the same result as without one", async () => {
    const site = (path: string) => (path === "/" || isPage(path) ? home() : missing());
    const clean = (report: object | undefined) => ({ ...report, timestamp: 0, duration: 0 });
    const plain = await timed(site, () => audit({}));
    vi.restoreAllMocks();
    const limited = await timed(site, audit);
    expect(clean(limited.value)).toEqual(clean(plain.value));
    expect(limited.ms).toBe(plain.ms);
  });
});

describe("isUnanswered", () => {
  it.each([
    [200, undefined, false],
    [401, undefined, false],
    [404, undefined, false],
    [408, undefined, true],
    [500, undefined, true],
    [0, undefined, true],
    [0, 429, true],
    [0, 503, true],
    [0, 403, false],
    [0, 200, true],
  ])("status %s, failure status %s: %s", (status, failure, expected) => {
    const fetchFailure = failure ? { kind: "unreachable" as const, status: failure } : undefined;
    expect(isUnanswered({ status, fetchFailure })).toBe(expected);
  });

  it("does not take the challenge of a bot wall for an answer about the page", () => {
    const headers = { "cf-mitigated": "challenge" };
    expect(isUnanswered({ status: 403, headers })).toBe(true);
    expect(isUnanswered({ status: 403, headers: {} })).toBe(false);
    const challenge = { vendor: "cloudflare" as const, signal: "cf-mitigated" };
    const fetchFailure = { kind: "blocked" as const, status: 403, challenge };
    expect(isUnanswered({ status: 0, fetchFailure })).toBe(true);
  });
});

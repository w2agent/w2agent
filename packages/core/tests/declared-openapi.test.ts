import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeSiteMetadata } from "../src/audit/crawler.js";
import { findDeclaredOpenapi } from "../src/audit/shared/declared.js";
import { type AuditOptions, DEFAULT_OPTIONS } from "../src/audit/types.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

const SITE = "https://site.test";
const CATALOG = `${SITE}/.well-known/api-catalog`;
const SPEC = JSON.stringify({ openapi: "3.1.0", paths: { "/a": { get: {}, post: {} } } });
const OPTIONS: AuditOptions = { ...DEFAULT_OPTIONS, maxPages: 1, timeout: 2000, requestDelay: 0 };

type Route = (init: RequestInit) => Response | Promise<Response>;

const typed =
  (body: string, type: string, headers: Record<string, string> = {}): Route =>
  () =>
    new Response(body, { headers: { "content-type": type, ...headers } });
const json = (body: string) => typed(body, "application/json");
const spec = json(SPEC);
const home = (head: string, link?: string): Route =>
  typed(
    `<!doctype html><html><head>${head}</head><body></body></html>`,
    "text/html",
    link ? { link } : {},
  );
const redirect =
  (to: string): Route =>
  () =>
    new Response(null, { status: 302, headers: { location: to } });
const linkTag = (href: string, rel = "service-desc") => `<link rel="${rel}" href="${href}">`;
const linkset = (...hrefs: unknown[]) =>
  JSON.stringify({
    linkset: [{ anchor: `${SITE}/api`, "service-desc": hrefs.map((href) => ({ href })) }],
  });
const catalog = (...hrefs: unknown[]) => typed(linkset(...hrefs), "application/linkset+json");

afterEach(() => vi.restoreAllMocks());

async function probe(
  routes: Record<string, Route>,
  options: Partial<AuditOptions> = {},
  site = SITE,
) {
  const requests: { url: string; headers: Headers }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = String(input);
    requests.push({ url, headers: new Headers(init.headers) });
    const route = routes[url];
    const response = route ? await route(init) : new Response("", { status: 404 });
    // As the real fetch does, so a followed redirect has its final address.
    return Object.defineProperty(response, "url", { value: url });
  });
  const metadata = await probeSiteMetadata(`${site}/`, { ...OPTIONS, ...options });
  return {
    metadata,
    declared: metadata.declared?.openapi,
    requests,
    fetched: requests.map((r) => r.url),
  };
}

/** Requests that only the pointer reader sends. */
const pointerRequests = (requests: { url: string; headers: Headers }[]) =>
  requests.filter((r) => /openapi\+json|linkset\+json, /.test(r.headers.get("accept") ?? ""));

const accepted = (url: string, via: "link" | "api-catalog") => ({
  url,
  via,
  operations: 2,
  partial: false,
});

describe("declared OpenAPI file", () => {
  it("accepts a catalog pointer to another host, which generators do not get", async () => {
    const { metadata, declared } = await probe({
      [CATALOG]: catalog("https://api.other.test/v1-json"),
      "https://api.other.test/v1-json": spec,
    });
    expect(declared).toEqual(accepted("https://api.other.test/v1-json", "api-catalog"));
    expect(metadata.openapi).toBeUndefined();
  });

  it("accepts a Link header, and reads it before the HTML and the catalog", async () => {
    const { declared, requests } = await probe({
      [`${SITE}/`]: home(linkTag("/b.json"), "</a.json>; rel=service-desc"),
      [CATALOG]: catalog("/c.json"),
      [`${SITE}/a.json`]: spec,
      [`${SITE}/b.json`]: spec,
      [`${SITE}/c.json`]: spec,
    });
    expect(declared).toEqual(accepted(`${SITE}/a.json`, "link"));
    expect(pointerRequests(requests).map((r) => r.url)).toEqual([`${SITE}/a.json`]);
  });

  it("accepts an HTML link with an entity and a base address", async () => {
    const { declared } = await probe({
      [`${SITE}/`]: home(`<base href="/docs/">${linkTag("spec?a=1&amp;b=2", "Service-Desc")}`),
      [`${SITE}/docs/spec?a=1&b=2`]: spec,
    });
    expect(declared).toEqual(accepted(`${SITE}/docs/spec?a=1&b=2`, "link"));
  });

  it("reads HTML links when only the homepage HTML is given", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === `${SITE}/a.json` ? new Response(SPEC) : new Response("", { status: 404 }),
    );
    const metadata = await probeSiteMetadata(SITE, OPTIONS, {
      homepageHtml: `<head>${linkTag("a.json")}</head>`,
    });
    expect(metadata.declared?.openapi?.url).toBe(`${SITE}/a.json`);
  });

  it("parses only a page whose source holds the words", async () => {
    const { declared, fetched } = await probe({
      [`${SITE}/`]: home(linkTag("/a.json", "service&#45;desc")),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared).toBeUndefined();
    expect(fetched).not.toContain(`${SITE}/a.json`);
  });

  it("ignores a link element in the body", async () => {
    const { declared, fetched } = await probe({
      [`${SITE}/`]: typed(`<head></head><body>${linkTag("/a.json")}</body>`, "text/html"),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared).toBeUndefined();
    expect(fetched).not.toContain(`${SITE}/a.json`);
  });

  it("follows a linked catalog, and resolves against the address of the catalog", async () => {
    const { declared, fetched } = await probe({
      [`${SITE}/`]: home(linkTag("https://docs.other.test/x/catalog", "api-catalog")),
      "https://docs.other.test/x/catalog": redirect("/y/catalog"),
      "https://docs.other.test/y/catalog": catalog("spec.json"),
      "https://docs.other.test/y/spec.json": spec,
    });
    expect(declared).toEqual(accepted("https://docs.other.test/y/spec.json", "api-catalog"));
    expect(fetched).toContain("https://docs.other.test/y/catalog");
  });

  it("does not follow a catalog inside a catalog", async () => {
    const nested = JSON.stringify({ linkset: [{ "api-catalog": [{ href: "/second" }] }] });
    const { declared, fetched } = await probe({
      [`${SITE}/`]: home("", "</first>; rel=api-catalog"),
      [`${SITE}/first`]: json(nested),
      [`${SITE}/second`]: catalog("/a.json"),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared).toBeUndefined();
    expect(fetched).toContain(`${SITE}/first`);
    expect(fetched).not.toContain(`${SITE}/second`);
  });

  it("does not read the accepted well-known catalog a second time", async () => {
    const { fetched } = await probe({
      [`${SITE}/`]: home(linkTag(CATALOG, "api-catalog")),
      [CATALOG]: catalog("/missing.json"),
    });
    expect(fetched.filter((url) => url === CATALOG)).toHaveLength(1);
  });

  it("reads the well-known catalog as a linked one when the site serves it as plain JSON", async () => {
    const { declared } = await probe({
      [`${SITE}/`]: home(linkTag(CATALOG, "api-catalog")),
      [CATALOG]: json(linkset("/a.json")),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared).toEqual(accepted(`${SITE}/a.json`, "api-catalog"));
  });

  it("tries the next pointer after a dead one", async () => {
    const { declared, fetched } = await probe({
      [`${SITE}/`]: home(linkTag("/dead.json") + linkTag("/a.json")),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared?.url).toBe(`${SITE}/a.json`);
    expect(fetched).toContain(`${SITE}/dead.json`);
  });

  it("skips a catalog with wrong types", async () => {
    for (const body of [
      "null",
      '{"linkset":{}}',
      '{"linkset":[null,7,{"service-desc":{}},{"service-desc":[null,{"href":7},{"href":""}]}]}',
    ]) {
      const { declared, requests } = await probe({ [CATALOG]: typed(body, CATALOG_TYPE) });
      expect(declared).toBeUndefined();
      expect(pointerRequests(requests)).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("sends no credential, and only a user agent and an accept header", async () => {
    const { requests } = await probe({
      [`${SITE}/`]: home("", "<https://api.other.test/a>; rel=service-desc"),
      "https://api.other.test/a": spec,
    });
    const [request] = pointerRequests(requests);
    expect([...request.headers.keys()]).toEqual(["accept", "user-agent"]);
    expect(requests.some((r) => r.headers.has("cookie") || r.headers.has("authorization"))).toBe(
      false,
    );
  });

  it("requests only http and https addresses without a user name or password", async () => {
    const { requests } = await probe({
      [`${SITE}/`]: home(
        [
          "ftp://a.test/x",
          "javascript:x",
          "https://u:p@host/x",
          "https://:p@host/x",
          "http://[",
        ]
          .map((href) => linkTag(href))
          .join(""),
      ),
    });
    expect(pointerRequests(requests)).toEqual([]);
  });

  it("sends no extra request for a site without pointers", async () => {
    const { declared, requests } = await probe({
      [`${SITE}/`]: home(linkTag("/a.css", "stylesheet"), "</f.woff2>; rel=preload"),
      [CATALOG]: typed('{"linkset":[]}', CATALOG_TYPE),
    });
    expect(declared).toBeUndefined();
    expect(pointerRequests(requests)).toEqual([]);
  });
});

const CATALOG_TYPE = "application/linkset+json";

describe("declared OpenAPI file: what does not count", () => {
  const filler = "x".repeat(3 * 1024 * 1024);
  const inner = '"openapi":"3.0.0","paths":{"/a":{"get":{}}}';

  it.each([
    ["a 404", () => new Response(SPEC, { status: 404 })],
    ["another 2xx status", () => new Response(SPEC, { status: 203 })],
    ["a refused connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a file without an operation", json('{"openapi":"3.0.0","paths":{"/a":{}}}')],
    ["a large JSON file with the words deeper", json(`{"data":{${inner}},"pad":"${filler}"}`)],
    ["a large HTML page with the words", typed(`<html>{${inner}}${filler}`, "text/html")],
    ["YAML", typed("openapi: 3.0.0\npaths:\n  /a:\n    get: {}\n", "application/yaml")],
  ] satisfies [string, Route][])("%s", async (_, route) => {
    const { metadata, fetched } = await probe({
      [`${SITE}/`]: home(linkTag("/a.json")),
      [`${SITE}/a.json`]: route,
    });
    expect(fetched).toContain(`${SITE}/a.json`);
    expect(metadata).not.toHaveProperty("declared");
  });
});

describe("declared OpenAPI file: private addresses", () => {
  const PRIVATE = ["http://10.0.0.1/s", "http://127.0.0.1/s", "http://[::1]/s"];
  const PUBLIC = "https://api.other.test/s";
  const routes = {
    [`${SITE}/`]: home([PUBLIC, ...PRIVATE].map((href) => linkTag(href)).join("")),
    ...Object.fromEntries(PRIVATE.map((url) => [url, spec])),
  };
  const notPrivate = (url: string) => !PRIVATE.includes(url);

  it.each([
    ["without a guard", undefined],
    ["with a guard", notPrivate],
  ])("sends no request to them on a public site, %s", async (_, isAllowedTarget) => {
    for (const to of [PUBLIC, PRIVATE[0]]) {
      const { declared, fetched } = await probe(
        { ...routes, [PUBLIC]: redirect(to === PUBLIC ? PRIVATE[1] : to) },
        { isAllowedTarget },
      );
      expect(fetched).toContain(PUBLIC);
      expect(fetched.filter((url) => PRIVATE.includes(url))).toEqual([]);
      expect(declared).toBeUndefined();
      vi.restoreAllMocks();
    }
  });

  it("lets the guard of the caller decide", async () => {
    const { declared } = await probe(routes, { isAllowedTarget: () => true });
    expect(declared?.url).toBe(PRIVATE[0]);
  });

  it("reads a private address for a private site, but never a metadata address", async () => {
    const site = "http://localhost:3000";
    const metadata = "http://169.254.169.254/s";
    const { declared, fetched } = await probe(
      {
        [`${site}/`]: home(
          [metadata, "http://10.0.0.1/r", PRIVATE[0]].map((h) => linkTag(h)).join(""),
        ),
        [metadata]: spec,
        "http://10.0.0.1/r": redirect(metadata),
        [PRIVATE[0]]: spec,
      },
      {},
      site,
    );
    expect(declared?.url).toBe(PRIVATE[0]);
    expect(fetched).not.toContain(metadata);
  });
});

describe("declared OpenAPI file: limits", () => {
  it("requests at most 5 targets for thousands of pointers", async () => {
    const paths = Array.from({ length: 5000 }, (_, i) => `/h${i}`);
    const { requests } = await probe({
      [`${SITE}/`]: home(paths.map((p) => linkTag(p)).join("")),
      [CATALOG]: catalog(...paths.map((p) => `/c${p}`)),
    });
    expect(pointerRequests(requests).map((r) => r.url)).toEqual(
      paths.slice(0, 5).map((p) => SITE + p),
    );
  });

  it("counts an address once, without its hash", async () => {
    const { declared } = await probe({
      [`${SITE}/`]: home(
        ["/x#1", "/x#2", "/x", "/x#3", "/x#4", "/a.json"].map((h) => linkTag(h)).join(""),
      ),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared?.url).toBe(`${SITE}/a.json`);
  });

  it("requests at most 2 linked catalogs", async () => {
    const paths = ["/c1", "/c1#again", "/c2", "/c3", "/c4"];
    const { requests } = await probe({
      [`${SITE}/`]: home(paths.map((p) => linkTag(p, "api-catalog")).join("")),
    });
    expect(pointerRequests(requests).map((r) => r.url)).toEqual([`${SITE}/c1`, `${SITE}/c2`]);
  });

  it("stops all requests at the shared time limit", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const shared = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => real(ms === 15_000 ? 100 : ms));
    const hang: Route = (init) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const paths = ["/1", "/2", "/3"];
    const { declared, requests } = await probe(
      {
        [`${SITE}/`]: home(paths.map((p) => linkTag(p)).join("")),
        ...Object.fromEntries(paths.map((p) => [SITE + p, hang])),
      },
      { timeout: 10_000 },
    );
    expect(declared).toBeUndefined();
    expect(pointerRequests(requests)).toHaveLength(1);
    expect(shared).toHaveBeenCalledWith(15_000);
  });
});

describe("declared OpenAPI file: many or long pointers", () => {
  const sources: [string, (hrefs: string[]) => Record<string, Route>][] = [
    [
      "the Link header",
      (hrefs) => ({ [`${SITE}/`]: home("", hrefs.map((h) => `<${h}>; rel=service-desc`).join()) }),
    ],
    ["the HTML head", (hrefs) => ({ [`${SITE}/`]: home(hrefs.map((h) => linkTag(h)).join("")) })],
    ["the catalog", (hrefs) => ({ [CATALOG]: catalog(...hrefs) })],
  ];

  it.each(sources)("reads the first 100 pointers of %s", async (_, routes) => {
    for (const [before, url] of [
      [99, `${SITE}/a.json`],
      [100, undefined],
    ] as const) {
      const hrefs = [...Array<string>(before).fill("/dead"), "/a.json"];
      const { declared } = await probe({ ...routes(hrefs), [`${SITE}/a.json`]: spec });
      expect(declared?.url).toBe(url);
      vi.restoreAllMocks();
    }
  });

  it("ignores a long address, and a long base address", async () => {
    const long = "x".repeat(8192);
    const { declared, requests } = await probe({
      [`${SITE}/`]: home(`<base href="/${long}/">${linkTag(`/${long}`)}${linkTag("a.json")}`),
      [`${SITE}/a.json`]: spec,
    });
    expect(declared?.url).toBe(`${SITE}/a.json`);
    expect(pointerRequests(requests)).toHaveLength(1);
  });

  const read = async (html: string, apiCatalog?: string) => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const homepage = { url: `${SITE}/`, html, headers: {} };
    await findDeclaredOpenapi({ baseUrl: SITE, homepage, apiCatalog }, OPTIONS);
    vi.unstubAllGlobals();
  };

  it("reads repeated links with a long base address in linear time", { timeout: 30_000 }, () =>
    expectLinearCost(
      (html) => read(html),
      (n) => `<head><base href="/${"b".repeat(n * 31)}/">${linkTag("a").repeat(n)}</head>`,
      500,
    ),
  );

  it("reads a catalog of repeated addresses in linear time", { timeout: 30_000 }, () =>
    expectLinearCost(
      (text) => read("", text),
      (n) => linkset(...Array<string>(n).fill("a")),
      2000,
    ),
  );
});

describe("declared OpenAPI file: a real server", () => {
  let server: Server;
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  async function serve(routes: Record<string, RequestListener>) {
    server = createServer((req, res) => {
      const route = routes[req.url ?? ""];
      if (route) return route(req, res);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const send =
    (body: string, headers: Record<string, string> = {}): RequestListener =>
    (_, res) => {
      res.writeHead(200, { "content-type": "text/html", ...headers }).end(body);
    };
  const move =
    (location: string): RequestListener =>
    (_, res) => {
      res.writeHead(301, { location }).end();
    };

  it("resolves relative pointers after redirects, and gives the final address", async () => {
    const site = await serve({
      "/": move("/en/"),
      "/en/": send(linkTag("page.json"), { link: "<head.json>; rel=service-desc" }),
      "/en/head.json": move("/files/spec.json"),
      "/files/spec.json": send(SPEC),
    });
    const metadata = await probeSiteMetadata(site, OPTIONS);
    expect(metadata.declared?.openapi).toEqual(accepted(`${site}/files/spec.json`, "link"));
  });

  it("resolves a redirected well-known catalog against its final address", async () => {
    const site = await serve({
      "/.well-known/api-catalog": move("/apis/catalog"),
      "/apis/catalog": send(linkset("desc.json"), { "content-type": CATALOG_TYPE }),
      "/apis/desc.json": send(SPEC),
    });
    const metadata = await probeSiteMetadata(site, OPTIONS);
    expect(metadata.declared?.openapi).toEqual(accepted(`${site}/apis/desc.json`, "api-catalog"));
  });

  it("reads the first part of a file over 1 MB and cancels the rest", async () => {
    let cancelled: () => void;
    const closed = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const site = await serve({
      "/": send(linkTag("/big.json")),
      // Never ends: only a reader that cancels closes it.
      "/big.json": (_, res) => {
        res.on("close", () => cancelled());
        res.write('{"openapi":"3.0.0","paths":{"/a":{"get":{}}},"x":"');
        const chunk = "x".repeat(64 * 1024);
        const more = () => {
          while (!res.destroyed && res.write(chunk));
        };
        res.on("drain", more);
        more();
      },
    });
    const metadata = await probeSiteMetadata(site, OPTIONS);
    expect(metadata.declared?.openapi).toEqual({
      url: `${site}/big.json`,
      via: "link",
      operations: null,
      partial: true,
    });
    await closed;
  });

  it("gives up on a target that sends a byte now and then", async () => {
    const site = await serve({
      "/": send(linkTag("/slow.json") + linkTag("/a.json")),
      "/slow.json": (_, res) => {
        res.write("{");
        const timer = setInterval(() => res.write(" "), 50);
        res.on("close", () => clearInterval(timer));
      },
      "/a.json": send(SPEC),
    });
    const metadata = await probeSiteMetadata(site, { ...OPTIONS, timeout: 300 });
    expect(metadata.declared?.openapi?.url).toBe(`${site}/a.json`);
  });
});

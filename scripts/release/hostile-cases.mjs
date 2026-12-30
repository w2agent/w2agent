// The sites that hostile.mjs serves on the loopback address. Each case maps a path to a body.
// An exact path wins over a prefix ("/docs/*"), a long prefix over a short one; the rest is 404.
// An object `{ status, headers, body }` also sets the status and headers of the answer.

const PAGE_BYTES = 1_900_000; // the crawler reads 2 MB of a page
const TEXT_BYTES = 1_000_000; // and 1 MB of other files

/** The headers and one byte, then a byte now and then, without an end. */
export const TRICKLE = Symbol("trickle");
/** No answer at all. */
export const STALL = Symbol("stall");
/** An event stream in chunks of one byte. */
export const FRAGMENTED_EVENTS = Symbol("fragmented events");

const repeat = (text, bytes) => text.repeat(Math.max(1, Math.floor(bytes / text.length)));
function sequence(make, bytes) {
  const parts = [];
  for (let i = 0, size = 0; size < bytes; i++) {
    const part = make(i);
    parts.push(part);
    size += part.length;
  }
  return parts.join("");
}

const doc = (title, body) =>
  `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="${title} of the test site"></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const TEXT =
  "<p>Our team writes a short guide about the product and its use in the field.</p><h2>Set up</h2><ul><li>Open the box</li><li>Read the <a href=/docs/p1>manual</a></li></ul>";
/** Ordinary text, so that `generate` has content to write, and then the hostile part. */
const hostile = (markup) => ({ "/": `<title>Home</title><h1>Home</h1>${TEXT}${markup}` });
const HOME = doc("Home", repeat(TEXT, 3000));

const sitemap = (count) => (origin) =>
  `<urlset>${Array.from({ length: count }, (_, i) => `<url><loc>${origin}/docs/p${i}</loc></url>`).join("")}</urlset>`;
/** The homepage and 99 more pages. */
const hundred = (body) => ({
  "/": doc("Home", body),
  "/sitemap.xml": sitemap(99),
  "/docs/*": typeof body === "string" ? doc("Guide", body) : body,
});

const openapi = (spec) =>
  JSON.stringify({ openapi: "3.0.0", info: { title: "API", version: "1" }, ...spec });
const post = (ref) => ({
  post: { requestBody: { content: { "application/json": { schema: { $ref: ref } } } } },
});

/** The homepage and 99 more pages, each with its own `<head>`. */
const eachPage = (head) => {
  const page = (_origin, pathname) => {
    const i = Number(/\d+$/.exec(pathname)?.[0] ?? 100);
    return `<!doctype html><html lang="en"><head>${head(i)}</head><body><main><h1>Page ${i}</h1>${TEXT}</main></body></html>`;
  };
  return { "/": page, "/sitemap.xml": sitemap(99), "/docs/*": page };
};
const LONG = "long text ".repeat(PAGE_BYTES / 10);
/** JSON writes each of the control characters as six. The euro sign makes each character two bytes. */
const LONG_ESCAPED = `€${repeat("a\u0001", PAGE_BYTES)}`;
const jsonLd = (value) =>
  `<title>Page</title><script type="application/ld+json">${JSON.stringify(value)}</script>`;
const product = (i, extra) =>
  jsonLd({ "@type": "Product", name: `Lamp ${i}`, offers: { price: "1" }, ...extra });
const business = (extra) =>
  jsonLd({ "@type": "Restaurant", name: "Luigi", telephone: "1", ...extra });

/** The checks that a pointer to an API file must not pass when there is no such file. */
const API_CHECKS = ["openapi-spec", "public-api", "api-endpoints"];
/** Nothing listens here. It is not in the list of ports that fetch refuses by itself. */
const CLOSED = "http://127.0.0.1:2";
const METADATA_FILE = "http://169.254.169.254/openapi.json";
const SMALL_API_FILE = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "API", version: "1" },
  paths: { "/pets": { get: { operationId: "listPets", summary: "List pets" } } },
});

const serviceDesc = (...targets) =>
  targets.map((target) => `<${target}>; rel="service-desc"`).join(", ");
const apiCatalog = (...hrefs) => ({
  headers: { "content-type": "application/linkset+json" },
  body: JSON.stringify({
    linkset: [{ anchor: "/api", "service-desc": hrefs.map((href) => ({ href })) }],
  }),
});
/** A site with an AI Catalog whose entries are MCP server cards. */
const cataloged = (...entries) => ({
  "/": HOME,
  "/.well-known/ai-catalog.json": JSON.stringify({
    entries: entries.map((entry) => ({ type: "application/mcp-server-card+json", ...entry })),
  }),
});
const CLAIM = "urn:air:127.0.0.1:mcp:server";
/** To the audited site, which is 127.0.0.1, `localhost` is another host. */
const elsewhere = (origin, pathname) => `http://localhost:${new URL(origin).port}${pathname}`;
const serverCard = (...urls) =>
  JSON.stringify({ remotes: urls.map((url) => ({ type: "streamable-http", url })) });
/** A catalog with one card at /pointer/card.json, and an MCP server at /pointer/mcp. */
const declaring = (identifier, remotes) => ({
  ...cataloged({ identifier, url: "/pointer/card.json" }),
  "/pointer/card.json": (origin) => serverCard(...remotes(origin)),
  "/pointer/mcp": {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { supportedVersions: ["2026-07-28"] } }),
  },
});
const working = (origin) => [elsewhere(origin, "/pointer/mcp")];
/** An ordinary homepage with a Link header. */
const pointing = (...targets) => ({ headers: { link: serviceDesc(...targets) }, body: HOME });
const withHead = (head) =>
  `<!doctype html><html lang="en"><head><title>Home</title>${head}</head><body><main><h1>Home</h1>${TEXT}</main></body></html>`;
/** Valid JSON whose first part has "openapi" and "paths", but not at the top. */
const largeOtherFile = () =>
  `{"data":{"openapi":"3.0.0","paths":{"/a":{"get":{}}}},"items":[${"1234567,".repeat(3_750_000)}0]}`;

const LIMITS = { cpu: 20, wall: 90, rss: 1500, heap: 1024 };
/** These runs end after the sum of the request time limits, up to 285 s for two crawls. */
const WAITING = 300;
const BOTH = ["audit", "generate"];
const sizeLimited = { minPages: 100, maxKilobytes: 62_000, limits: { cpu: 60, wall: 180 } };
const NO_ANSWER = /127\.0\.0\.1\S* did not respond in time|Could not reach 127\.0\.0\.1/;

/**
 * `expect`: "report" when the command must give a result, "error" when it must end with an error
 * whose text matches `message`.
 * `maxKilobytes`: the most that `generate` may write. Fewer files than before are then expected.
 * `limits` replaces values of LIMITS. `idle`: the run only waits, so all of them run at once.
 */
export const CASES = [
  { name: "ordinary page", site: { "/": HOME } },

  // One page near the size limit.
  { name: "nested elements", site: hostile(repeat("<div>", PAGE_BYTES)) },
  {
    name: "open formatting elements",
    site: hostile(sequence((i) => `<b a=${i}>`, PAGE_BYTES / 2) + repeat("<p>x", PAGE_BYTES / 2)),
  },
  { name: "many attributes", site: hostile(`<div ${sequence((i) => `a${i} `, PAGE_BYTES)}>`) },
  { name: "unclosed tags", site: hostile(repeat("<script", PAGE_BYTES)) },
  { name: "nested articles", site: hostile("<article>".repeat(480) + repeat("a b ", PAGE_BYTES)) },
  { name: "dense markup", site: hostile(repeat("<p a=1 b=2>x<i></i>", PAGE_BYTES)) },
  {
    name: "nested long attributes",
    site: hostile(
      "<div>".repeat(100) + repeat(`<img src="data:,${"a".repeat(60_000)}">`, PAGE_BYTES),
    ),
  },
  {
    name: "shared labels",
    site: hostile(
      `<form action=/a>${sequence((i) => `<input name=n${i} id=x>`, PAGE_BYTES / 2)}${repeat("<label for=x>lab</label>", PAGE_BYTES / 2)}`,
    ),
  },
  {
    name: "nested forms",
    site: hostile(
      "<form action=/a><div></form>".repeat(200) + sequence((i) => `<input name=n${i}>`, 900_000),
    ),
  },
  {
    name: "forms with one name",
    site: hostile(sequence((i) => `<form action=/${i}/a><input name=b></form>`, 1_400_000)),
  },
  {
    name: "nested forms, many inputs",
    site: hostile("<form action=/a><div></form>".repeat(250) + repeat("<input>", 690_000)),
  },
  {
    name: "nested SVG scripts",
    site: hostile(`<svg>${"<script>".repeat(500)}${repeat("<g/>", 390_000)}`),
  },
  {
    name: "form with many fields",
    site: hostile(`<form action=/a>${sequence((i) => `<input name=n${i}>`, 1_200_000)}</form>`),
  },
  {
    name: "long product URL",
    site: hostile(
      `<link rel=canonical href="/${"?".repeat(400_000)}\n"><script type="application/ld+json">{"@type":"Product","name":"A","offers":{"price":"1"}}</script>`,
    ),
  },
  {
    name: "many tool forms, long URL",
    site: {
      "/": doc("Home", `${TEXT}<a href="/${"a".repeat(7_000)}">x</a>`),
      "/a*": doc("Tools", TEXT + repeat("<form toolname=t></form>", PAGE_BYTES)),
    },
  },
  {
    name: "unusual paths",
    site: {
      "/": doc("Home", `${TEXT}<a href="/constructor/a">x</a><a href="/${"b".repeat(300)}">y</a>`),
      "/*": doc("Page", TEXT),
    },
  },
  { name: "long link", site: hostile(`<a href="/x${"/".repeat(PAGE_BYTES)}y">x</a>`) },
  {
    name: "deep JSON-LD",
    site: hostile(
      `<script type="application/ld+json">{"@context":${"[".repeat(400_000)}${"]".repeat(400_000)}}</script>${HOME}`,
    ),
  },

  // Other files of the site.
  {
    name: "robots.txt, many agents",
    site: {
      "/": HOME,
      "/robots.txt":
        sequence((i) => `User-agent: a${i}\n`, TEXT_BYTES / 2) +
        repeat("allow:/\n", TEXT_BYTES / 2),
    },
  },
  {
    name: "robots.txt, many rules",
    site: {
      "/": HOME,
      "/robots.txt": `User-agent: *\nDisallow: /\n${repeat("allow:a\n", TEXT_BYTES)}`,
    },
  },
  {
    name: "sitemap, unclosed tags",
    site: { "/": HOME, "/sitemap.xml": `<url>${repeat("<loc>", TEXT_BYTES)}</url>` },
  },
  {
    name: "llms.txt, unclosed links",
    site: { "/": HOME, "/llms.txt": `# a\n${repeat("- [a](", TEXT_BYTES)}` },
  },
  {
    name: "OpenAPI, shared schema",
    site: {
      "/": HOME,
      "/openapi.json": openapi({
        components: {
          schemas: {
            S: { type: "object", description: "x".repeat(800_000), properties: { a: {} } },
          },
        },
        paths: Object.fromEntries(
          Array.from({ length: 300 }, (_, i) => [`/p${i}`, post("#/components/schemas/S")]),
        ),
      }),
    },
  },
  {
    name: "OpenAPI, shared long reference",
    site: {
      "/": HOME,
      "/openapi.json": openapi({
        a: { $ref: `#/${"/".repeat(400_000)}` },
        paths: {
          "/p": { parameters: Array(20_000).fill({ $ref: "#/a" }), get: {}, post: {}, put: {} },
        },
      }),
    },
  },
  {
    name: "OpenAPI, long operation name",
    site: {
      "/": HOME,
      "/openapi.json": openapi({
        paths: { "/a": { get: { operationId: "A".repeat(900_000) } } },
      }),
    },
  },
  {
    name: "OpenAPI, long server URL",
    site: {
      "/": HOME,
      "/openapi.json": (origin) =>
        openapi({
          servers: [{ url: `${origin}/a${"/".repeat(900_000)}b` }],
          paths: { "/a": { get: { operationId: "getA" } } },
        }),
    },
  },
  {
    name: "fragmented event stream",
    site: { "/": HOME, "/mcp": FRAGMENTED_EVENTS },
  },

  // Slow servers. They wait, so the limit is the time on the clock.
  {
    name: "homepage never ends",
    site: { "/": TRICKLE },
    expect: "error",
    message: NO_ANSWER,
    idle: true,
    limits: { wall: 180 },
  },
  {
    name: "homepage never answers",
    site: { "/": STALL },
    expect: "error",
    message: NO_ANSWER,
    idle: true,
    limits: { wall: 180 },
  },
  {
    name: "all other files never end",
    site: { "/": HOME, "/*": TRICKLE },
    idle: true,
    limits: { wall: WAITING },
  },
  {
    name: "all other files never answer",
    site: { "/": HOME, "/*": STALL },
    idle: true,
    limits: { wall: WAITING },
  },
  {
    name: "100 pages never end",
    site: { ...hundred(TEXT), "/docs/*": TRICKLE },
    idle: true,
    limits: { wall: WAITING },
  },
  {
    name: "100 pages never answer",
    site: { ...hundred(TEXT), "/docs/*": STALL },
    idle: true,
    limits: { wall: WAITING },
  },

  // Pointers to an API file. The first one leads to a file, so the others cannot pass for nothing.
  {
    name: "pointer to a real API file",
    mustPass: API_CHECKS,
    site: {
      "/": pointing("/pointer/real.json"),
      "/pointer/real.json": {
        headers: { "content-type": "application/json" },
        body: SMALL_API_FILE,
      },
    },
  },
  // None of these leads to a file.
  {
    name: "pointers to dead targets",
    notPassed: API_CHECKS,
    site: {
      "/": pointing("/pointer/gone.json", `${CLOSED}/header.json`),
      "/.well-known/api-catalog": apiCatalog("/pointer/lost.json", `${CLOSED}/catalog.json`),
    },
  },
  {
    name: "pointers to a metadata address",
    notPassed: API_CHECKS,
    site: {
      "/": pointing(METADATA_FILE, "/pointer/redirect"),
      "/pointer/redirect": { status: 302, headers: { location: METADATA_FILE } },
    },
  },
  {
    name: "thousands of pointers",
    notPassed: API_CHECKS,
    site: {
      "/": withHead(sequence((i) => `<link rel="service-desc" href="/pointer/h${i}">`, PAGE_BYTES)),
    },
  },
  // Alone: the pointers of the homepage would use up the limit of targets.
  {
    name: "thousands of catalog pointers",
    notPassed: API_CHECKS,
    site: {
      "/": HOME,
      "/.well-known/api-catalog": apiCatalog(
        ...Array.from({ length: 30_000 }, (_, i) => `/pointer/c${i}`),
      ),
    },
  },
  {
    name: "pointers and a long base address",
    notPassed: API_CHECKS,
    site: {
      "/": withHead(
        `<base href="/${"b/".repeat(PAGE_BYTES / 4)}">${repeat('<link rel="service-desc" href="a">', PAGE_BYTES / 2)}`,
      ),
    },
  },
  {
    name: "slow pointer targets",
    notPassed: API_CHECKS,
    site: {
      "/": pointing("/pointer/silent", "/pointer/trickle"),
      "/pointer/silent": STALL,
      "/pointer/trickle": TRICKLE,
    },
    idle: true,
    limits: { wall: 180 },
  },
  {
    name: "large pointer target",
    notPassed: API_CHECKS,
    site: {
      "/": pointing("/pointer/large.json"),
      "/pointer/large.json": {
        headers: { "content-type": "application/json" },
        body: largeOtherFile,
      },
    },
  },

  // MCP server cards. The first one leads to a server, so the others cannot pass for nothing.
  {
    name: "card of a real MCP server",
    mustPass: ["mcp-discovery"],
    site: declaring(CLAIM, working),
  },
  {
    name: "card with the identifier of another domain",
    notPassed: ["mcp-discovery"],
    site: declaring("urn:air:other.test:mcp:server", working),
  },
  {
    name: "card that names a metadata address",
    notPassed: ["mcp-discovery"],
    site: declaring(CLAIM, () => ["http://169.254.169.254/mcp"]),
  },
  {
    name: "card with thousands of remotes",
    notPassed: ["mcp-discovery"],
    // The one that works comes after all the dead ones.
    site: declaring(CLAIM, (origin) => [
      ...Array.from({ length: 2_500 }, (_, i) => elsewhere(origin, `/pointer/dead${i}`)),
      ...working(origin),
    ]),
  },
  {
    name: "slow cards and a slow declared address",
    notPassed: ["mcp-discovery"],
    site: {
      ...cataloged(
        {
          identifier: CLAIM,
          data: { remotes: [{ type: "streamable-http", url: "/pointer/silent" }] },
        },
        { identifier: CLAIM, url: "/pointer/trickle.json" },
        { identifier: CLAIM, url: "/pointer/silent.json" },
      ),
      "/pointer/silent": STALL,
      "/pointer/silent.json": STALL,
      "/pointer/trickle.json": TRICKLE,
    },
    idle: true,
    limits: { wall: 180 },
  },
  {
    name: "oversized inline card",
    notPassed: ["mcp-discovery"],
    site: {
      ...cataloged({
        identifier: CLAIM,
        data: {
          remotes: [{ type: "streamable-http", url: "/pointer/mcp" }],
          padding: "x".repeat(300_000),
        },
      }),
      "/pointer/mcp": declaring(CLAIM, working)["/pointer/mcp"],
    },
  },

  // Reads of hostile input by the tracked checks.
  {
    name: "catalog full of invalid entries",
    notPassed: ["ai-catalog-manifest"],
    site: {
      "/": HOME,
      // Card entries without an `identifier`, each with a card that lacks all fields.
      "/.well-known/ai-catalog.json": `{"specVersion":"1.0","entries":[${repeat('{"type":"application/mcp-server-card+json","data":{}},', TEXT_BYTES - 100)}0]}`,
    },
  },
  {
    name: "catalog with large and deeply nested inline cards",
    // The last card is good, so the audit got past the two that it cannot read.
    mustPass: ["mcp-server-card"],
    site: {
      "/": HOME,
      // Written as text: JSON.stringify cannot write the nested card.
      "/.well-known/ai-catalog.json": `{"specVersion":"1.0","entries":[${[
        `{"padding":"${"x".repeat(300_000)}"}`,
        `{"name":${"[".repeat(140_000)}${"]".repeat(140_000)}}`,
        `{"name":"${"n".repeat(200_000)}","version":"1","description":"d"}`,
      ]
        .map((data) => `{"type":"application/mcp-server-card+json","data":${data}}`)
        .join(",")}]}`,
    },
  },
  {
    name: "scripts full of toolManager text",
    // The registration is at the end of the script file, so all of it was searched.
    mustPass: ["webmcp-imperative"],
    site: {
      ...hostile(
        `<script>window${" ".repeat(200_000)}x;${repeat("toolManager   ", PAGE_BYTES / 2)}${repeat("window . ", PAGE_BYTES / 4)}</script><script src=/a.js></script>`,
      ),
      "/a.js": `${repeat("window . ", 100_000)}${repeat("toolManager   ", 100_000)}self${" ".repeat(50_000)};window.toolManager.registerTool({})`,
    },
  },

  // Large sites.
  {
    name: "100 ordinary pages",
    minPages: 100,
    site: hundred(repeat(TEXT, 20_000)),
    limits: { rss: 700 },
  },
  {
    name: "100 pages, nested questions",
    minPages: 100,
    site: hundred(`${TEXT}${"<dl><dt>Is it so?</dt><dd>".repeat(240)}${repeat("word ", 100_000)}`),
    limits: { cpu: 60, wall: 180 },
  },
  {
    name: "100 pages, nested lists",
    minPages: 100,
    site: hundred(`${TEXT}${"<ul><li>".repeat(240)}${repeat("<i></i>word ", 200_000)}`),
    limits: { cpu: 90, wall: 180, rss: 2500 },
  },
  {
    name: "100 pages, large JSON-LD",
    minPages: 100,
    site: hundred(
      `${TEXT}<script type="application/ld+json">[${repeat("{},", PAGE_BYTES)}{}]</script>`,
    ),
    limits: { cpu: 60, wall: 180, rss: 2000 },
  },
  {
    name: "100 large pages",
    minPages: 100,
    site: hundred(repeat(TEXT, 500_000)),
    limits: { cpu: 90, wall: 180, rss: 2500, heap: 1024 },
  },
  {
    name: "100 pages, only links",
    minPages: 99, // the dead link /cart takes one place
    site: hundred(`${TEXT}${repeat("<a href=/cart>b</a>", PAGE_BYTES)}`),
    limits: { cpu: 90, wall: 180, rss: 2000 },
  },
  {
    name: "100 pages, many image addresses",
    minPages: 100,
    site: hundred(`${TEXT}<img srcset="${sequence((i) => `/i${i},`, PAGE_BYTES)}">`),
    limits: { cpu: 60, wall: 180 },
  },

  // One value of each page is as long as the page. Several files repeat it for every page.
  {
    name: "100 pages, long title",
    minPages: 100,
    site: eachPage((i) => `<title>${i} ${LONG_ESCAPED}</title>`),
    limits: { wall: 180 },
  },
  {
    name: "100 pages, long description",
    minPages: 100,
    site: eachPage(
      (i) => `<title>Page ${i}</title><meta name="description" content="${i} ${LONG_ESCAPED}">`,
    ),
    limits: { wall: 180 },
  },
  {
    name: "100 pages, long share image",
    minPages: 100,
    site: eachPage(
      (i) => `<title>Page ${i}</title><meta property="og:image" content="/${i}${LONG_ESCAPED}">`,
    ),
    limits: { wall: 180 },
  },
  {
    name: "100 pages, long product fields",
    minPages: 100,
    site: eachPage((i) =>
      product(i, {
        name: `${i} ${LONG.slice(0, PAGE_BYTES / 4)}`,
        description: LONG.slice(0, PAGE_BYTES / 4),
        image: `/${LONG_ESCAPED.slice(0, 50_000)}`,
        brand: { name: LONG.slice(0, PAGE_BYTES / 8) },
        sku: `${i}${LONG.slice(0, PAGE_BYTES / 8)}`,
      }),
    ),
    limits: { wall: 180 },
  },
  {
    name: "100 pages, long business fields",
    minPages: 100,
    site: eachPage((i) =>
      business({
        name: `${i} ${LONG.slice(0, PAGE_BYTES / 8)}`,
        telephone: LONG.slice(0, PAGE_BYTES / 8),
        address: { streetAddress: LONG.slice(0, PAGE_BYTES / 8) },
        priceRange: LONG.slice(0, PAGE_BYTES / 8),
        openingHoursSpecification: Array(5_000).fill({
          dayOfWeek: Array(10).fill("Monday"),
          opens: "09:00",
          closes: "17:00",
        }),
      }),
    ),
    limits: { wall: 180 },
  },

  // Text that the generated files write in a longer form, or many times.
  {
    name: "100 pages, long form names",
    ...sizeLimited,
    site: hundred(
      `${TEXT}<form action=/a><input required name="${repeat("<", PAGE_BYTES)}"></form>`,
    ),
  },
  {
    name: "100 pages, form names of <",
    ...sizeLimited,
    site: hundred((_origin, pathname) =>
      doc(
        "Guide",
        `${TEXT}<form action=${pathname}/a>${sequence((i) => `<input name="${"<".repeat(900)}${i}">`, PAGE_BYTES)}</form>`,
      ),
    ),
  },
  {
    name: "100 pages, many forms",
    ...sizeLimited,
    site: hundred((_origin, pathname) =>
      doc(
        "Guide",
        TEXT +
          sequence((i) => `<form action=${pathname}/${i}><input name=q></form>`, PAGE_BYTES / 4),
      ),
    ),
  },
  {
    name: "100 pages, control characters",
    ...sizeLimited,
    site: hundred(`${TEXT}<pre>${repeat("a\u0001\u0001\u0001", PAGE_BYTES)}</pre>`),
  },
  {
    // The text fills the part of one page, so none of the code blocks after it fits.
    name: "100 pages, code blocks that do not fit",
    ...sizeLimited,
    site: hundred(
      `${TEXT}<p>${repeat("x ", 73_500)}</p>${repeat(
        `<div><pre>${"<code>".repeat(170)}${`${"`".repeat(50)}a`.repeat(156)}${"</code>".repeat(170)}</pre></div>`.replace(
          "<code>",
          `<code class=language-${"l".repeat(1500)}>`,
        ),
        PAGE_BYTES - 80_000,
      )}`,
    ),
  },
  {
    name: "100 pages, long product values",
    ...sizeLimited,
    site: eachPage((i) => {
      const text = "\ud800".repeat(10_000);
      return product(i, {
        name: `${i}${text}`,
        description: text,
        brand: { name: text },
        sku: text,
      });
    }),
  },
  {
    name: "100 pages, long answers",
    ...sizeLimited,
    site: hundred((_origin, pathname) =>
      doc(
        "Guide",
        `${TEXT}<dl><dt>What is ${pathname}?<dd>${repeat('"\u0001 ', PAGE_BYTES / 2)}</dl>`,
      ),
    ),
  },
].map((entry) => ({
  commands: BOTH,
  expect: "report",
  ...entry,
  limits: { ...LIMITS, ...entry.limits },
}));

const CONTENT_TYPES = [
  [/\.(?:json|yaml)$|\.well-known|api|swagger/, "application/json"],
  [/\.xml$/, "application/xml"],
  [/\.(?:txt|md)$/, "text/plain"],
  [/^\/mcp$/, "text/event-stream"],
];

/** Handles one request for `site`. `origin` is the address of the server that got it. */
export function respond(site, origin, request, response) {
  const { pathname } = new URL(request.url, origin);
  const prefix = Object.keys(site)
    .filter((k) => k.endsWith("*") && pathname.startsWith(k.slice(0, -1)))
    .sort((a, b) => b.length - a.length)[0];
  const key = pathname in site ? pathname : prefix;
  if (key === undefined) {
    response.statusCode = 404;
    response.end();
    return;
  }
  let body = site[key];
  if (body === STALL) return;
  const type = CONTENT_TYPES.find(([pattern]) => pattern.test(pathname))?.[1];
  response.setHeader("content-type", type ?? "text/html; charset=utf-8");
  if (typeof body === "object") {
    response.statusCode = body.status ?? 200;
    for (const [name, value] of Object.entries(body.headers ?? {})) response.setHeader(name, value);
    body = body.body ?? "";
  }
  if (body === TRICKLE) {
    response.write("<p>x");
    const timer = setInterval(() => response.write(" "), 500);
    response.on("close", () => clearInterval(timer));
    return;
  }
  if (body === FRAGMENTED_EVENTS) {
    response.cork();
    for (const char of repeat("data: a\n\n", 60_000)) response.write(char);
    response.end();
    return;
  }
  response.end(typeof body === "function" ? body(origin, pathname) : body);
}

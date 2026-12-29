// The connection layer against real undici and real servers on loopback. Each server counts the TCP
// connections it accepts. Names come from a fake `dns.lookup`, so nothing leaves the machine.
import { execFile, execFileSync } from "node:child_process";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import { type AddressInfo, isIP } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { llmsTxtLinksResolve } from "../src/audit/checks/discovery.js";
import { crawlSite, probeSiteMetadata } from "../src/audit/crawler.js";
import { defaultGuard, findDeclaredOpenapi } from "../src/audit/shared/declared.js";
import { type AddressRule, DEFAULT_OPTIONS, type TargetGuard } from "../src/audit/types.js";
import { isEnvProxyOn, runAudit, runGenerate, TargetNotAllowedError } from "../src/index.js";
import { type FetchFailureReport, fetchText, guardedFetch } from "../src/shared/fetcher.js";
import { isPublicAddress } from "../src/shared/url-policy.js";

const PUBLIC = "93.184.216.34";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]);

// Below net.js, so that all of Node's connection code runs unchanged.
type Connect = (request: unknown, address: string, port: number) => number;
const { TCP } = (process as unknown as { binding(name: string): unknown }).binding("tcp_wrap") as {
  TCP: { prototype: { connect: Connect; connect6: Connect } };
};
const original = { connect: TCP.prototype.connect, connect6: TCP.prototype.connect6 };
/** Attempts to leave loopback. They are refused here and never reach the network. */
let escaped: string[] = [];
let slowHandshake: { port: number; ms: number } | undefined;
let deadV6Port: number | undefined;

beforeAll(() => {
  for (const name of ["connect", "connect6"] as const) {
    TCP.prototype[name] = function (this: unknown, ...args) {
      const [, address, port] = args;
      if (!LOOPBACK.has(address)) {
        escaped.push(address);
        return -constants.errno.ECONNREFUSED;
      }
      if (name === "connect6" && port === deadV6Port) return 0; // never completes
      if (name === "connect" && port === slowHandshake?.port) {
        setTimeout(() => original[name].apply(this, args), slowHandshake.ms);
        return 0;
      }
      return original[name].apply(this, args);
    };
  }
});

afterAll(() => {
  Object.assign(TCP.prototype, original);
});

/** Each entry is one answer. The last one repeats. */
let names: Record<string, string[][]>;
let lookups: string[];
let servers: http.Server[];

beforeEach(() => {
  names = {};
  lookups = [];
  servers = [];
  escaped = [];
  vi.spyOn(dns, "lookup").mockImplementation(((hostname: string, ...rest: unknown[]) => {
    const callback = rest.at(-1) as (...args: unknown[]) => void;
    // `server.listen` of Node 20 gives no options.
    const options = (rest.length > 1 ? rest[0] : {}) as { all?: boolean; order?: string };
    // `server.listen` resolves its literal through here too.
    if (!isIP(hostname)) lookups.push(hostname);
    const answers = isIP(hostname) ? [[hostname]] : names[hostname];
    if (!answers) {
      callback(Object.assign(new Error("unknown name"), { code: "ENOTFOUND" }), []);
      return;
    }
    const answer = answers.length > 1 ? (answers.shift() as string[]) : answers[0];
    const records = answer.map((address) => ({ address, family: isIP(address) }));
    // As the real one does: the resolver's order, unless IPv4 is asked for first.
    if (options.order === "ipv4first") records.sort((a, b) => a.family - b.family);
    if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  }) as typeof dns.lookup);
});

afterEach(() => {
  vi.restoreAllMocks();
  slowHandshake = undefined;
  deadV6Port = undefined;
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(listener: RequestListener = (_, res) => res.end("ok")) {
  const server = http.createServer(listener);
  const site = { port: 0, connections: 0, server, requests: [] as IncomingMessage[] };
  server.on("connection", () => site.connections++);
  server.on("request", (req) => site.requests.push(req));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  site.port = (server.address() as AddressInfo).port;
  return site;
}

const redirect =
  (location: () => string): RequestListener =>
  (_, res) => {
    res.writeHead(302, { location: location() }).end();
  };

/** A guard as a website has it: its URL check passes, and it has no address rule of its own. */
const strict: TargetGuard = () => true;
const guardWith = (isAllowedAddress: AddressRule): TargetGuard =>
  Object.assign(() => true, { isAllowedAddress });
/** Takes a loopback address as public, so that a connection can succeed. */
const loopbackRule = (): TargetGuard => guardWith((address) => address === "127.0.0.1");
/** The same for both loopback addresses. */
const bothRule = (): TargetGuard =>
  guardWith((address) => address === "127.0.0.1" || address === "::1");
/** Undici frees a connection a moment after the body is read. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

async function expectRefused(request: Promise<unknown>): Promise<Error> {
  const error = await request.then(
    () => {
      throw new Error("the request was not refused");
    },
    (reason: unknown) => reason as Error,
  );
  expect(error).toBeInstanceOf(TargetNotAllowedError);
  return error;
}

const text = async (url: string, guard?: TargetGuard) =>
  (await guardedFetch(url, { signal: AbortSignal.timeout(8000) }, guard)).text();

/** The guard of a website: it looks the name up itself and judges that answer. */
const ownLookupGuard: TargetGuard = (url) =>
  new Promise((resolve) => {
    dns.lookup(new URL(url).hostname, { all: true }, (error, addresses) =>
      resolve(!error && addresses.every(({ address }) => isPublicAddress(address))),
    );
  });

describe("a name that changes its answer", () => {
  const rebind = () => {
    names["rebind.test"] = [[PUBLIC], ["127.0.0.1"]];
  };

  it("is refused at the connection, and the message does not give the address", async () => {
    const site = await serve();
    rebind();
    const error = await expectRefused(text(`http://rebind.test:${site.port}/`, ownLookupGuard));
    expect(lookups).toEqual(["rebind.test", "rebind.test"]);
    expect(error).toMatchObject({ url: `http://rebind.test:${site.port}/` });
    expect(error.message).toContain("isAllowedAddress");
    expect(error.message).not.toContain("127.0.0.1");
    expect(site.connections).toBe(0);
  });

  it("gives no text to fetchText, which does not try again", async () => {
    const site = await serve();
    rebind();
    const report: FetchFailureReport = { status: 0 };
    const answer = await fetchText(
      `http://rebind.test:${site.port}/llms.txt`,
      { timeout: 5000, userAgent: "t", isAllowedTarget: ownLookupGuard },
      { retriesExhausted: report },
    );
    expect(answer).toBeNull();
    expect(report.cause).toBe("TargetNotAllowedError");
    expect(lookups).toHaveLength(2);
    expect(site.connections).toBe(0);
  });

  it("tells the user of an audit what to change", async () => {
    const site = await serve();
    const audit = runAudit(`http://127.0.0.1:${site.port}`, {
      maxPages: 1,
      isAllowedTarget: strict,
    });
    await expect(audit).rejects.toThrow(
      /127\.0\.0\.1:\d+: its address.* is not allowed\. Check the URL\.$/,
    );
    expect(site.connections).toBe(0);
  });

  it("opens no connection for a metadata probe", async () => {
    const site = await serve();
    names["rebind.test"] = [["127.0.0.1"]];
    await probeSiteMetadata(`http://rebind.test:${site.port}`, {
      ...DEFAULT_OPTIONS,
      isAllowedTarget: strict,
    });
    expect(lookups.length).toBeGreaterThan(0);
    expect(site.connections).toBe(0);
  });
});

describe("a redirect from an allowed host", () => {
  it.each([
    ["a name that resolves to a refused address", "inside.test"],
    ["a refused literal that the URL check accepts", "127.0.0.1"],
  ])("to %s opens no connection there", async (_, host) => {
    const inside = await serve();
    const outside = await serve(redirect(() => `http://${host}:${inside.port}/secret`));
    names["outside.test"] = [["127.0.0.1"]];
    names["inside.test"] = [["127.0.0.1"]];
    const guard = guardWith((_, target) => target.port === outside.port);
    await expectRefused(text(`http://outside.test:${outside.port}/`, guard));
    expect(outside.connections).toBe(1);
    expect(inside.connections).toBe(0);
  });

  it("to another origin keeps the headers that may cross, on the real fetch", async () => {
    const second = await serve();
    const first = await serve(redirect(() => `http://b.test:${second.port}/`));
    names["a.test"] = [["127.0.0.1"]];
    names["b.test"] = [["127.0.0.1"]];
    const response = await guardedFetch(
      `http://a.test:${first.port}/`,
      { headers: { "User-Agent": "kept", Authorization: "secret" } },
      loopbackRule(),
    );
    expect(response.status).toBe(200);
    expect(second.requests[0].headers["user-agent"]).toBe("kept");
    expect(second.requests[0].headers.authorization).toBeUndefined();
  });
});

describe("the addresses of a name", () => {
  it.each([
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "::1",
    "::7f00:1",
  ])("refuses %s", async (address) => {
    const site = await serve();
    names["six.test"] = [[address]];
    await expectRefused(text(`http://six.test:${site.port}/`, strict));
    expect(escaped).toEqual([]);
    expect(site.connections).toBe(0);
  });

  it.each([
    [[PUBLIC, "127.0.0.1"]],
    [["127.0.0.1", PUBLIC]],
  ])("refuses the mixed answer %j as a whole", async (answer) => {
    const site = await serve();
    names["mixed.test"] = [answer];
    await expectRefused(text(`http://mixed.test:${site.port}/`, strict));
    expect(escaped).toEqual([]);
    expect(site.connections).toBe(0);
  });

  it("refuses a name when the rule accepts only the first address", async () => {
    const site = await serve();
    names["mixed.test"] = [["127.0.0.1", "10.0.0.1"]];
    await expectRefused(text(`http://mixed.test:${site.port}/`, loopbackRule()));
    expect(escaped).toEqual([]);
    expect(site.connections).toBe(0);
  });

  it("gives the rule the canonical address, the host name and the port", async () => {
    const seen: unknown[] = [];
    const guard = guardWith((address, target) => {
      seen.push([address, target]);
      return false;
    });
    names["rule.test"] = [["::ffff:127.0.0.1"]];
    await expectRefused(text("http://rule.test/", guard));
    await expectRefused(text("https://rule.test/", guard));
    await expectRefused(text("http://[::1]:8080/", guard));
    await expectRefused(text("http://rule.test:0/", guard));
    expect(seen).toEqual([
      ["127.0.0.1", { hostname: "rule.test", port: 80 }],
      ["127.0.0.1", { hostname: "rule.test", port: 443 }],
      ["::1", { hostname: "::1", port: 8080 }],
      ["127.0.0.1", { hostname: "rule.test", port: 0 }],
    ]);
    expect(escaped).toEqual([]);
  });

  it("fails on an empty answer without a connection", async () => {
    names["empty.test"] = [[]];
    await expect(text("http://empty.test/", strict)).rejects.toMatchObject({
      cause: { code: "ENOTFOUND" },
    });
    expect(escaped).toEqual([]);
  });
});

describe("a private literal", () => {
  it("is refused when the guard has no address rule, whatever its URL check says", async () => {
    const site = await serve();
    await expectRefused(text(`http://127.0.0.1:${site.port}/`, strict));
    expect(site.connections).toBe(0);
  });

  it("is reached when the rule allows it", async () => {
    const site = await serve();
    expect(await text(`http://127.0.0.1:${site.port}/`, loopbackRule())).toBe("ok");
  });

  it("is refused when the request does not follow redirects, too", async () => {
    const site = await serve();
    await expectRefused(
      guardedFetch(`http://127.0.0.1:${site.port}/`, { redirect: "manual" }, strict),
    );
    expect(site.connections).toBe(0);
  });

  it("is refused whatever dispatcher the caller puts into init", async () => {
    const site = await serve();
    const { Agent } = createRequire(import.meta.url)("undici") as typeof import("undici");
    const init = { dispatcher: new Agent() } as RequestInit;
    await expectRefused(guardedFetch(`http://127.0.0.1:${site.port}/`, init, strict));
    expect(site.connections).toBe(0);
  });

  it.each([
    [
      "a rule that throws",
      () => {
        throw new Error("broken");
      },
    ],
    ["a rule that answers with a promise", async () => true],
    ["a property that is not a function", true],
  ])("is refused with %s", async (_, rule) => {
    const site = await serve();
    const guard = guardWith(rule as unknown as AddressRule);
    await expectRefused(text(`http://127.0.0.1:${site.port}/`, guard));
    expect(site.connections).toBe(0);
  });
});

describe("kept connections", () => {
  it("are used again for the same host only", async () => {
    const site = await serve();
    names["a.test"] = [["127.0.0.1"]];
    names["b.test"] = [["10.0.0.1"]];
    const guard = loopbackRule();
    expect(await text(`http://a.test:${site.port}/`, guard)).toBe("ok");
    await settle();
    await expectRefused(text(`http://b.test:${site.port}/`, guard));
    expect(await text(`http://a.test:${site.port}/`, guard)).toBe("ok");
    expect(site.connections).toBe(1);
    expect(escaped).toEqual([]);
  });

  it("are not shared between rules, the strict default and no guard", async () => {
    const site = await serve();
    names["a.test"] = [["127.0.0.1"]];
    const url = `http://a.test:${site.port}/`;
    expect(await text(url, loopbackRule())).toBe("ok");
    await settle();
    await expectRefused(
      text(
        url,
        guardWith(() => false),
      ),
    );
    await expectRefused(text(url, strict));
    expect(site.connections).toBe(1);
    expect(await text(url)).toBe("ok");
    await settle();
    await expectRefused(text(url, strict));
    expect(site.connections).toBe(2);
  });

  it("are checked again when the next one is opened", async () => {
    const site = await serve();
    names["a.test"] = [["127.0.0.1"], ["10.0.0.1"]];
    const guard = loopbackRule();
    expect(await text(`http://a.test:${site.port}/`, guard)).toBe("ok");
    site.server.closeAllConnections();
    await settle();
    await expectRefused(text(`http://a.test:${site.port}/`, guard));
    expect(escaped).toEqual([]);
    expect(site.connections).toBe(1);
  });
});

describe("slow connections", () => {
  it("waits for a slow address when the next one is dead", async () => {
    const site = await serve();
    names["slow.test"] = [["127.0.0.1", "::1"]];
    slowHandshake = { port: site.port, ms: 600 };
    const url = `http://slow.test:${site.port}/`;
    // Node's own attempt timeout gives this up, so the handshake really is slow.
    await expect(fetch(url)).rejects.toThrow("fetch failed");
    expect(await text(url, bothRule())).toBe("ok");
  });

  it("tries IPv4 first, so a dead IPv6 path costs nothing", async () => {
    const site = await serve();
    names["dead.test"] = [["::1", "127.0.0.1"]];
    deadV6Port = site.port;
    const guard = bothRule();
    const start = performance.now();
    expect(await text(`http://dead.test:${site.port}/`, guard)).toBe("ok");
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe("without a guard", () => {
  it("refuses FormData, which it would send as text", async () => {
    const init = { method: "POST", body: new FormData() };
    await expect(guardedFetch("http://127.0.0.1/", init)).rejects.toThrow("FormData");
  });

  it("reaches loopback by address and by name", async () => {
    const site = await serve();
    names.localhost = [["127.0.0.1"]];
    expect(await text(`http://127.0.0.1:${site.port}/`)).toBe("ok");
    expect(await text(`http://localhost:${site.port}/`)).toBe("ok");
  });

  it("waits for a slow address too", async () => {
    const site = await serve();
    names["slow.test"] = [["127.0.0.1", "::1"]];
    slowHandshake = { port: site.port, ms: 600 };
    expect(await text(`http://slow.test:${site.port}/`)).toBe("ok");
  });
});

describe("the default guard for declared addresses", () => {
  const SPEC = JSON.stringify({ openapi: "3.1.0", paths: { "/a": { get: {} } } });
  const declared = (baseUrl: string, target: string) =>
    findDeclaredOpenapi(
      {
        baseUrl,
        homepage: {
          url: baseUrl,
          html: "",
          headers: { link: `<${target}>; rel="service-desc"` },
        },
      },
      { timeout: 5000, userAgent: "t" },
    );

  it("opens no connection from a public site to a name of a private address", async () => {
    const site = await serve((_, res) => res.end(SPEC));
    names["inside.test"] = [["127.0.0.1"]];
    const target = `http://inside.test:${site.port}/openapi.json`;
    expect(await declared("https://site.test", target)).toBeUndefined();
    expect(lookups).toContain("inside.test");
    expect(site.connections).toBe(0);
  });

  it("reads a file on loopback for a localhost site", async () => {
    const site = await serve((_, res) => res.end(SPEC));
    names.localhost = [["127.0.0.1"]];
    const target = `http://localhost:${site.port}/openapi.json`;
    expect(await declared(`http://localhost:${site.port}`, target)).toMatchObject({ url: target });
  });

  it("does not reach a metadata address from a private site", async () => {
    names["meta.test"] = [["169.254.169.254"]];
    expect(await declared("http://10.0.0.5", "http://meta.test/openapi.json")).toBeUndefined();
    expect(lookups).toContain("meta.test");
    expect(escaped).toEqual([]);
  });

  it("shares kept connections between the guards of two private sites", async () => {
    const site = await serve();
    names["a.test"] = [["127.0.0.1"]];
    const url = `http://a.test:${site.port}/`;
    expect(await text(url, defaultGuard("http://localhost:3000"))).toBe("ok");
    await settle();
    expect(await text(url, defaultGuard("http://10.0.0.5"))).toBe("ok");
    expect(site.connections).toBe(1);
  });

  it("reads a file of the audited host name at a private address", async () => {
    const site = await serve((_, res) => res.end(SPEC));
    names["docs.corp.test"] = [["127.0.0.1"]];
    const target = `http://docs.corp.test:${site.port}/openapi.json`;
    expect(await declared("https://Docs.Corp.test", target)).toMatchObject({ url: target });
  });

  it("does not reach a metadata address under the audited host name", async () => {
    names["docs.corp.test"] = [["169.254.169.254"]];
    const target = "http://docs.corp.test/openapi.json";
    expect(await declared("https://docs.corp.test", target)).toBeUndefined();
    expect(lookups).toContain("docs.corp.test");
    expect(escaped).toEqual([]);
  });
});

describe("a run without a guard of the caller", () => {
  const everything = Object.assign(() => true, { isAllowedAddress: () => true });
  const RUNS: [string, (url: string, options: { isAllowedTarget?: TargetGuard }) => unknown][] = [
    [
      "runAudit",
      (url, options) =>
        runAudit(url, { maxPages: 1, timeout: 3000, ...options }, undefined, [llmsTxtLinksResolve]),
    ],
    [
      "probeSiteMetadata",
      (url, options) => probeSiteMetadata(url, { ...DEFAULT_OPTIONS, ...options }),
    ],
    [
      "crawlSite",
      (url, options) => crawlSite(url, { ...DEFAULT_OPTIONS, maxPages: 1, ...options }),
    ],
    ["runGenerate", (url, options) => runGenerate(url, { maxPages: 1, ...options })],
  ];

  /** A site with a redirect and a link in llms.txt to names of private addresses. */
  async function leading() {
    const inside = await serve();
    names["inside.test"] = [["127.0.0.1"]];
    names["linked.test"] = [["10.0.0.5"]];
    const target = `http://inside.test:${inside.port}`;
    const site = await serve((req, res) => {
      if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end("<title>Site</title><h1>Site</h1><p>Some words about the site.</p>");
      } else if (req.url === "/llms.txt") {
        res.setHeader("content-type", "text/plain");
        res.end(`# Site\n\n> Text\n\n## Docs\n\n- [Linked](http://linked.test/a): text\n`);
      } else if (req.url === "/robots.txt") {
        res.writeHead(302, { location: `${target}/redirected` }).end();
      } else {
        res.writeHead(404).end();
      }
    });
    names["site.test"] = [["127.0.0.1"]];
    names.localhost = [["127.0.0.1"]];
    return { site, inside, paths: () => inside.requests.map(({ url }) => url) };
  }

  it.each(RUNS)("%s does not go from a public site to a private address", async (_, run) => {
    const { site, inside } = await leading();
    await run(`http://site.test:${site.port}/`, {});
    expect(site.requests.length).toBeGreaterThan(2);
    expect(inside.connections).toBe(0);
    expect(escaped).toEqual([]);
  });

  it("runGenerate does not follow a link of the homepage to a private address", async () => {
    const inside = await serve();
    names["inside.test"] = [["127.0.0.1"]];
    names["site.test"] = [["127.0.0.1"]];
    const site = await serve((req, res) => {
      if (req.url === "/next") {
        res.writeHead(302, { location: `http://inside.test:${inside.port}/` }).end();
        return;
      }
      if (req.url !== "/") res.statusCode = 404;
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/" ? '<h1>Site</h1><p>Some words.</p><a href="/next">Next</a>' : "");
    });
    await runGenerate(`http://site.test:${site.port}/`, { maxPages: 3 });
    expect(site.requests.map(({ url }) => url)).toContain("/next");
    expect(inside.connections).toBe(0);
  });

  it.each(RUNS)("%s reaches the network from a local site", async (_, run) => {
    const { site, paths } = await leading();
    await run(`http://localhost:${site.port}/`, {});
    expect(paths()).toContain("/redirected");
  });

  it.each(RUNS)("%s obeys a guard that allows everything", async (name, run) => {
    const { site, paths } = await leading();
    await run(`http://site.test:${site.port}/`, { isAllowedTarget: everything });
    expect(paths()).toContain("/redirected");
    if (name === "runAudit") expect(escaped).toContain("10.0.0.5");
  });
});

describe("the headers on the wire", () => {
  const sent = (request: IncomingMessage) => {
    const pairs: [string, string][] = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      pairs.push([request.rawHeaders[i], request.rawHeaders[i + 1]]);
    }
    return pairs.filter(([name]) => name.toLowerCase() !== "host");
  };

  it.each([
    ["no headers", {}],
    ["an empty object", { headers: {} }],
    ["a plain object", { headers: { Accept: "text/markdown" } }],
    ["pairs", { headers: [["Accept", "text/markdown"]] }],
    ["a Headers", { headers: new Headers({ accept: "text/markdown" }) }],
    ["a body", { method: "POST", body: "x" }],
    ["a User-Agent", { headers: { "User-Agent": "mine", Accept: "text/markdown" } }],
    ["a User-Agent after another", { headers: { Accept: "*/*", "user-agent": "mine" } }],
  ] as [string, RequestInit][])("are those of Node's fetch with %s", async (_, init) => {
    const site = await serve();
    const url = `http://127.0.0.1:${site.port}/`;
    await (await fetch(url, init)).text();
    await (await guardedFetch(url, init)).text();
    await (await guardedFetch(url, init, loopbackRule())).text();
    const [native, open, guarded] = site.requests.map((request) => request.rawHeaders);
    expect(open).toEqual(native);
    expect(guarded).toEqual(native);
  });

  it.each([
    ["a plain object", (headers: [string, string][]) => Object.fromEntries(headers)],
    ["pairs", (headers: [string, string][]) => headers],
  ])("keep the case of their names after a redirect, given as %s", async (_, shape) => {
    const second = await serve();
    const first = await serve(redirect(() => `http://b.test:${second.port}/`));
    names["a.test"] = [["127.0.0.1"]];
    names["b.test"] = [["127.0.0.1"]];
    const headers = shape([
      ["User-Agent", "kept"],
      ["X-Mixed-Case", "1"],
      ["AuthoriZation", "secret"],
    ]);
    await (await guardedFetch(`http://a.test:${first.port}/`, { headers }, loopbackRule())).text();
    expect(sent(first.requests[0])).toContainEqual(["AuthoriZation", "secret"]);
    const after = sent(second.requests[0]);
    expect(after).toContainEqual(["User-Agent", "kept"]);
    expect(after).toContainEqual(["X-Mixed-Case", "1"]);
    expect(after.map(([name]) => name.toLowerCase())).not.toContain("authorization");
  });
});

describe("isEnvProxyOn", () => {
  it.each([
    [{}, false],
    [{ NODE_USE_ENV_PROXY: "0", HTTP_PROXY: "http://proxy.test" }, false],
    [{ NODE_USE_ENV_PROXY: "1" }, true],
    [{ NODE_OPTIONS: "--max-old-space-size=100 --use-env-proxy" }, true],
    [{ NODE_USE_ENV_PROXY: "1", NODE_OPTIONS: "--no-use-env-proxy" }, false],
    [{ NODE_OPTIONS: "--no-use_env_proxy --use-env-proxy" }, true],
  ])("reads %j as %s", (env, isOn) => {
    expect(isEnvProxyOn(env)).toBe(isOn);
  });
});

// The proxy variables belong to a process, so the requests run in a child process. Its proxy takes
// every tunnel to the one site.
const PROXY_CHILD = `
import dns from "node:dns";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";

const { guardedFetch } = await import(process.env.FETCHER);
dns.lookup = (_host, ...rest) => {
  const record = { address: "127.0.0.1", family: 4 };
  if (rest[0]?.all) rest.at(-1)(null, [record]);
  else rest.at(-1)?.(null, record.address, record.family);
};
const site = http.createServer((_, res) => res.end("ok"));
site.listen(0, "127.0.0.1");
await once(site, "listening");
let tunnels = [];
const proxy = http.createServer();
proxy.on("connect", (request, socket) => {
  tunnels.push(request.url.split(":")[0]);
  const upstream = net.connect(site.address().port, "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
process.env.HTTP_PROXY = "http://127.0.0.1:" + proxy.address().port;

const guard = (rule) => Object.assign(() => true, rule && { isAllowedAddress: rule });
const cases = {
  "no rule": ["a.test", guard()],
  "no guard": ["b.test", undefined],
  "a rule": ["c.test", guard(() => false)],
  "NO_PROXY, refusing rule": ["direct.test", guard(() => false)],
  "NO_PROXY, allowing rule": ["direct.test", guard((a) => a === "127.0.0.1")],
};
const result = {};
for (const [name, [host, isAllowedTarget]] of Object.entries(cases)) {
  tunnels = [];
  const url = "http://" + host + ":" + site.address().port + "/";
  try {
    const response = await guardedFetch(url, { signal: AbortSignal.timeout(8000) }, isAllowedTarget);
    result[name] = { body: await response.text(), tunnels };
  } catch (error) {
    result[name] = { error: error.name, tunnels };
  }
}
console.log(JSON.stringify(result));
process.exit(0);
`;

/** A proxy of the machine that runs the tests must not take part. */
function withoutProxyVariables(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["NODE_USE_ENV_PROXY", "NODE_OPTIONS"]) delete env[name];
  for (const name of ["http_proxy", "https_proxy", "no_proxy"]) {
    delete env[name];
    delete env[name.toUpperCase()];
  }
  return env;
}

describe("the proxy of the environment", () => {
  it("is used without a guard and with an address rule, not for a guard without one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connection-proxy-"));
    try {
      writeFileSync(join(dir, "child.mjs"), PROXY_CHILD);
      const env = withoutProxyVariables();
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", join(dir, "child.mjs")],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: {
            ...env,
            NODE_USE_ENV_PROXY: "1",
            NO_PROXY: "direct.test",
            FETCHER: new URL("../src/shared/fetcher.ts", import.meta.url).href,
          },
          timeout: 30_000,
        },
      );
      expect(JSON.parse(stdout)).toEqual({
        "no rule": { error: "TargetNotAllowedError", tunnels: [] },
        "no guard": { body: "ok", tunnels: ["b.test"] },
        "a rule": { body: "ok", tunnels: ["c.test"] },
        "NO_PROXY, refusing rule": { error: "TargetNotAllowedError", tunnels: [] },
        "NO_PROXY, allowing rule": { body: "ok", tunnels: [] },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Node reads NODE_EXTRA_CA_CERTS only at start, so the requests run in a child process.
const CHILD = `
import dns from "node:dns";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const { guardedFetch } = await import(process.env.FETCHER);
dns.lookup = (_host, ...rest) => {
  const record = { address: "127.0.0.1", family: 4 };
  if (rest[0]?.all) rest.at(-1)(null, [record]);
  else rest.at(-1)(null, record.address, record.family);
};
const server = https.createServer(
  { key: readFileSync(process.env.CERTS + "leaf.key"), cert: readFileSync(process.env.CERTS + "leaf.pem") },
  (req, res) => res.end(req.socket.servername),
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const ruled = () => Object.assign(() => true, { isAllowedAddress: (a) => a === "127.0.0.1" });
let tunnels = 0;
const request = async (host, guard) => {
  tunnels = 0;
  const url = \`https://\${host}:\${server.address().port}/\`;
  try {
    const response = await guardedFetch(url, { signal: AbortSignal.timeout(8000) }, guard);
    return { status: response.status, sni: await response.text(), tunnels };
  } catch (error) {
    return { error: error.cause?.code ?? error.name, tunnels };
  }
};
const both = async (guard) => [await request("good.test", guard), await request("other.test", guard)];
const result = { direct: await both(ruled()) };

const proxy = http.createServer();
proxy.on("connect", (_request, socket) => {
  tunnels++;
  const upstream = net.connect(server.address().port, "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
process.env.NODE_USE_ENV_PROXY = "1";
process.env.HTTPS_PROXY = "http://127.0.0.1:" + proxy.address().port;
result["no guard"] = await both(undefined);
result["a rule"] = await both(ruled());
result["no rule"] = await both(() => true);
console.log(JSON.stringify(result));
process.exit(0);
`;

describe("TLS", () => {
  it("sends the host name and checks the certificate against it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connection-tls-"));
    try {
      const openssl = (...args: string[]) =>
        execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      const newKey = ["-newkey", "rsa:2048", "-nodes"];
      openssl(
        "req",
        "-x509",
        ...newKey,
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-days",
        "2",
        "-subj",
        "/CN=test-ca",
      );
      openssl(
        "req",
        ...newKey,
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.csr",
        "-subj",
        "/CN=good.test",
      );
      writeFileSync(
        join(dir, "leaf.ext"),
        "subjectAltName=DNS:good.test\nbasicConstraints=CA:FALSE\n",
      );
      openssl(
        "x509",
        "-req",
        "-in",
        "leaf.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        "leaf.pem",
        "-days",
        "2",
        "-extfile",
        "leaf.ext",
      );
      writeFileSync(join(dir, "child.mjs"), CHILD);

      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", join(dir, "child.mjs")],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: {
            ...withoutProxyVariables(),
            NODE_EXTRA_CA_CERTS: join(dir, "ca.pem"),
            CERTS: `${dir}/`,
            FETCHER: new URL("../src/shared/fetcher.ts", import.meta.url).href,
          },
          timeout: 30_000,
        },
      );
      const answers = (tunnels: number) => [
        { status: 200, sni: "good.test", tunnels },
        { error: "ERR_TLS_CERT_ALTNAME_INVALID", tunnels },
      ];
      const refused = { error: "TargetNotAllowedError", tunnels: 0 };
      expect(JSON.parse(stdout)).toEqual({
        direct: answers(0),
        "no guard": answers(1),
        "a rule": answers(1),
        "no rule": [refused, refused],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

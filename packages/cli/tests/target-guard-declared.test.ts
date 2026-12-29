import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { crawlSite, DEFAULT_OPTIONS } from "@w2agent/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { publicSiteGuard } from "../src/target-guard.js";

const PUBLIC = "93.184.216.34";
const DNS: Record<string, string[]> = {
  "site.test": [PUBLIC],
  "api.test": [PUBLIC],
  "hop.test": [PUBLIC],
  "rebind.test": [PUBLIC],
  "private.test": ["10.0.0.1"],
};
const resolve = async (host: string) => {
  if (!DNS[host]) throw new Error("ENOTFOUND");
  return DNS[host].map((address) => ({ address }));
};
const SPEC = JSON.stringify({ openapi: "3.1.0", paths: { "/a": { get: {} } } });

let server: http.Server;
let port: number;
let pointer: string;
let requests: string[] = [];
/** The address that the server card of the AI Catalog declares. */
let remote: string | undefined;
beforeAll(async () => {
  server = http.createServer((request, response) => {
    requests.push(`${request.headers.host}${request.url}`);
    // A kept connection would answer the next test without a new lookup.
    response.setHeader("connection", "close");
    if (request.url === "/") {
      response.setHeader("content-type", "text/html");
      response.setHeader("link", `<${pointer}>; rel="service-desc"`);
      response.end("<title>T</title><p>Hello</p>");
    } else if (request.url === "/hop") {
      response.writeHead(302, { location: `http://127.0.0.1:${port}/secret.json` }).end();
    } else if (request.url === "/.well-known/ai-catalog.json" && remote) {
      const entry = {
        identifier: "urn:air:site.test:mcp:server",
        type: "application/mcp-server-card+json",
        data: { remotes: [{ type: "streamable-http", url: remote }] },
      };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ entries: [entry] }));
    } else if (request.url === "/rpc") {
      response.writeHead(401, { "www-authenticate": `Bearer resource_metadata="/prm"` }).end();
    } else if (request.url === "/secret.json") {
      response.end(SPEC);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

const original = dns.lookup;
const guards: { stop(): void }[] = [];
afterEach(() => {
  for (const guard of guards.splice(0)) guard.stop();
  dns.lookup = original;
  requests = [];
  remote = undefined;
  vi.restoreAllMocks();
});

/**
 * Every *.test name connects to this machine, which is a private address. So the hosts that must
 * answer are allowed by name, as with --allow-host. All other hosts get the normal rules.
 */
async function crawlWithPointer(target: string) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  dns.lookup = ((host: string, options: object, done: never) =>
    (original as unknown as (...args: unknown[]) => void)(
      host.endsWith(".test") ? "127.0.0.1" : host,
      options,
      done,
    )) as never;
  pointer = target;
  const start = `http://site.test:${port}/`;
  const guard = await publicSiteGuard(start, ["site.test", "hop.test", "api.test"], resolve, {});
  if (!guard) throw new Error("no guard");
  guards.push(guard);
  const asked: string[] = [];
  const allowed = new Map<string, boolean>();
  const { metadata } = await crawlSite(start, {
    ...DEFAULT_OPTIONS,
    maxPages: 1,
    timeout: 2_000,
    requestDelay: 0,
    isAllowedTarget: Object.assign(
      async (url: string) => {
        asked.push(url);
        const isAllowed = await guard(url);
        allowed.set(url, isAllowed);
        return isAllowed;
      },
      { isAllowedAddress: guard.isAllowedAddress },
    ),
  });
  expect(requests).toContain(`site.test:${port}/`);
  expect(asked).toContain(target);
  return { declared: metadata.declared, asked, allowed };
}

const secrets = () => requests.filter((request) => request.endsWith("/secret.json"));

describe("publicSiteGuard and a declared API file", () => {
  it("reads the file of a host that may be reached", async () => {
    const target = `http://api.test:${port}/secret.json`;
    const { declared } = await crawlWithPointer(target);
    expect(declared?.openapi?.url).toBe(target);
    expect(secrets()).toEqual([`api.test:${port}/secret.json`]);
  });

  it.each([
    ["a private address", "127.0.0.1", false],
    ["a name of a private address", "private.test", false],
    ["a name that connects to a private address after the check", "rebind.test", true],
  ])("sends nothing to %s", async (_label, host, passesCheck) => {
    const target = `http://${host}:${port}/secret.json`;
    const { declared, allowed } = await crawlWithPointer(target);
    expect(allowed.get(target)).toBe(passesCheck);
    expect(declared).toBeUndefined();
    expect(secrets()).toEqual([]);
  });

  it("does not follow a redirect to a private address", async () => {
    const { declared, asked } = await crawlWithPointer(`http://hop.test:${port}/hop`);
    expect(requests).toContain(`hop.test:${port}/hop`);
    expect(asked).toContain(`http://127.0.0.1:${port}/secret.json`);
    expect(declared).toBeUndefined();
    expect(secrets()).toEqual([]);
  });
});

describe("publicSiteGuard and a declared MCP server", () => {
  it.each([
    ["a host that may be reached", "api.test", true],
    ["a private address", "127.0.0.1", false],
  ])("judges %s", async (_label, host, reached) => {
    remote = `http://${host}:${port}/rpc`;
    const { declared } = await crawlWithPointer(`http://api.test:${port}/secret.json`);
    expect(declared?.mcp?.url).toBe(reached ? remote : undefined);
    expect(requests.includes(`${host}:${port}/rpc`)).toBe(reached);
  });
});

import { channel } from "node:diagnostics_channel";
import dns from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { fetchPage } from "@w2agent/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyEmptyCrawl } from "../src/commands/integrate.js";
import { publicSiteGuard } from "../src/target-guard.js";

const PUBLIC = "93.184.216.34";
const DNS: Record<string, string[]> = {
  "site.test": [PUBLIC],
  "other.test": [PUBLIC],
  "mixed.test": [PUBLIC, "192.168.1.1"],
  "intranet.test": ["10.0.0.1"],
  "wiki.intranet.test": ["10.0.0.2"],
};
const resolve = async (host: string) => {
  if (!DNS[host]) throw new Error("ENOTFOUND");
  return DNS[host].map((address) => ({ address }));
};

const guards: { stop(): void }[] = [];
async function guardFor(
  url: string,
  allowed: string[] = [],
  lookup: typeof resolve = resolve,
  env: NodeJS.ProcessEnv = {},
) {
  const guard = await publicSiteGuard(url, allowed, lookup, env);
  if (guard) guards.push(guard);
  return guard;
}

let server: http.Server;
let port: number;
let requests: string[] = [];
/** TCP connections, also those that send no request. */
let connections = 0;
beforeAll(async () => {
  server = http.createServer((request, response) => {
    requests.push(`${request.headers.host}${request.url}`);
    // A kept connection would answer the next test without a new lookup.
    response.setHeader("connection", "close");
    if (request.url === "/hop") response.writeHead(302, { location: `http://10.0.0.9:${port}/` });
    if (request.url === "/meta") {
      response.writeHead(302, { location: `http://169.254.169.254:${port}/secret` });
    }
    response.end("<title>T</title>");
  });
  server.on("connection", () => connections++);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

/** A server can see a connection a moment after the client has given it up. */
const settle = () => new Promise((done) => setTimeout(done, 50));

/** What the operating system answers when fetch connects: every *.test name is this machine. */
const original = dns.lookup;
function connectToLoopback() {
  dns.lookup = ((host: string, options: object, done: never) =>
    (original as unknown as (...args: unknown[]) => void)(
      host.endsWith(".test") ? "127.0.0.1" : host,
      options,
      done,
    )) as never;
}

const notices = vi.spyOn(console, "error").mockImplementation(() => {});
afterEach(() => {
  for (const guard of guards.splice(0)) guard.stop();
  requests = [];
  connections = 0;
  notices.mockClear();
  dns.lookup = original;
});

describe("publicSiteGuard by name and DNS answer", () => {
  it.each([
    ["http://169.254.169.254/latest", false],
    ["http://localhost:8080/", false],
    ["http://[::ffff:7f00:1]/", false],
    ["http://[::ffff:0:7f00:1]/", false],
    ["http://[fec0::2]/", false],
    ["http://[2606:4700::1]/", true],
    ["https://mixed.test/", false],
    ["https://intranet.test/", false],
    ["https://other.test/", true],
    ["https://site.test/page", true],
  ])("from a public site, %s: %s", async (url, allowed) => {
    const guard = await guardFor("https://site.test/");
    expect(await guard?.(url)).toBe(allowed);
  });

  it.each([
    "http://localhost:3000/",
    "http://app.localhost/",
    "http://127.0.0.1/",
    "http://192.168.1.20:8080/",
  ])("has no guard when the user names the local address %s", async (url) => {
    expect(await guardFor(url)).toBeUndefined();
  });

  it("stays on when the start host also has a private address", async () => {
    const guard = await guardFor("https://mixed.test/");
    expect(guard).toBeDefined();
    expect(await guard?.("http://192.168.1.1/")).toBe(false);
    expect(await guard?.("https://intranet.test/")).toBe(false);
    expect(await guard?.("https://mixed.test/")).toBe(false);
  });

  it("for an intranet start allows that host and public hosts only", async () => {
    const guard = await guardFor("https://intranet.test/");
    expect(await guard?.("https://intranet.test/a")).toBe(true);
    expect(await guard?.("https://other.test/")).toBe(true);
    expect(await guard?.("https://wiki.intranet.test/")).toBe(false);
    expect(await guard?.("http://10.0.0.1/")).toBe(false);
  });

  it("keeps the guard for a public name that starts like a private address", async () => {
    const guard = await guardFor("https://10.site.test/", [], async () => [{ address: PUBLIC }]);
    expect(await guard?.("http://10.0.0.1/")).toBe(false);
    expect(await guard?.("https://127.other.test/")).toBe(true);
  });

  it("allows an intranet start only at its first address and at the ports of a site", async () => {
    let answer = "10.0.0.1";
    const guard = await guardFor("http://intranet.test:8080/", [], async () => [
      { address: answer },
    ]);
    expect(await guard?.("http://intranet.test:8080/a")).toBe(true);
    expect(await guard?.("https://intranet.test/a")).toBe(true);
    expect(await guard?.("http://intranet.test:6379/")).toBe(false);
    answer = "127.0.0.1";
    expect(await guard?.("http://intranet.test:8080/a")).toBe(false);
  });

  it("allows a private host that the user allowed", async () => {
    const guard = await guardFor("https://intranet.test/", ["Wiki.Intranet.test"]);
    expect(await guard?.("https://wiki.intranet.test/")).toBe(true);
    const mixed = await guardFor("https://mixed.test/", ["mixed.test"]);
    expect(await mixed?.("https://mixed.test/")).toBe(true);
  });

  it("does not look up a host that the user allowed, which a proxy may know", async () => {
    const asked: string[] = [];
    const guard = await guardFor("https://site.test/", ["wiki.intranet.test"], async (host) => {
      asked.push(host);
      return [{ address: PUBLIC }];
    });
    expect(await guard?.("https://wiki.intranet.test/")).toBe(true);
    expect(asked).toEqual(["site.test"]);
  });

  it("asks again for each request", async () => {
    let answer = PUBLIC;
    const guard = await guardFor("https://site.test/", [], async () => [{ address: answer }]);
    expect(await guard?.("https://other.test/")).toBe(true);
    answer = "127.0.0.1";
    expect(await guard?.("https://other.test/")).toBe(false);
    expect(await guard?.("https://site.test/")).toBe(false);
  });

  it("names the option once when it refuses a host", async () => {
    const guard = await guardFor("https://site.test/");
    await guard?.("https://intranet.test/");
    await guard?.("http://10.0.0.1/");
    expect(notices).toHaveBeenCalledOnce();
    expect(notices.mock.calls[0][0]).toContain("--allow-host intranet.test");
  });
});

describe("publicSiteGuard at connect time", () => {
  const page = (host: string, isAllowedTarget?: Awaited<ReturnType<typeof guardFor>>) =>
    fetchPage(`http://${host}:${port}/`, {
      timeout: 2_000,
      userAgent: "test",
      ...(isAllowedTarget ? { isAllowedTarget } : {}),
    });

  it("reaches the loopback server without a guard", async () => {
    connectToLoopback();
    expect((await page("other.test")).status).toBe(200);
    expect(requests).toHaveLength(1);
  });

  it("opens no connection when the name changes to a private address after the check", async () => {
    connectToLoopback();
    const guard = await guardFor("https://site.test/");
    expect(await guard?.(`http://other.test:${port}/`)).toBe(true);
    expect((await page("other.test", guard)).status).toBe(0);
    expect((await page("site.test", guard)).status).toBe(0);
    expect(requests).toEqual([]);
    await settle();
    expect(connections).toBe(0);
    expect(notices).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("--allow-host other.test"),
    );
  });

  it("sends nothing when the first lookup fails and the second gives a private address", async () => {
    connectToLoopback();
    const guard = await guardFor("https://site.test/");
    expect((await page("unknown.test", guard)).status).toBe(0);
    expect(requests).toEqual([]);
  });

  it("sends nothing when a start name moves from one private address to another", async () => {
    connectToLoopback();
    let answer = "10.0.0.1";
    const guard = await guardFor(`http://site.test:${port}/`, [], async () => [
      { address: answer },
    ]);
    answer = PUBLIC;
    expect((await page("site.test", guard)).status).toBe(0);
    expect(requests).toEqual([]);
  });

  it("connects to an intranet site only at its first address and the ports of a site", async () => {
    connectToLoopback();
    let others = 0;
    const other = http.createServer((_, response) => response.end());
    other.on("connection", () => others++);
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const otherPort = (other.address() as AddressInfo).port;
    try {
      const start = `http://intranet.test:${port}/`;
      const guard = await guardFor(start, [], async () => [{ address: "127.0.0.1" }]);
      expect((await page("intranet.test", guard)).status).toBe(200);
      expect(connections).toBe(1);
      const elsewhere = await fetchPage(`http://intranet.test:${otherPort}/`, {
        timeout: 2_000,
        userAgent: "test",
        // The URL check refuses this port too. Without it, only the address rule stands before the
        // connection.
        isAllowedTarget: Object.assign(() => true, { isAllowedAddress: guard?.isAllowedAddress }),
      });
      expect(elsewhere.status).toBe(0);
      await settle();
      expect(others).toBe(0);

      const moved = await guardFor(start, [], async () => [{ address: "10.0.0.1" }]);
      expect((await page("intranet.test", moved)).status).toBe(0);
      await settle();
      expect(connections).toBe(1);
    } finally {
      other.close();
    }
  });

  it("keeps a request through the proxy of the environment, also on this machine", async () => {
    connectToLoopback();
    let tunnels = 0;
    const proxy = http.createServer().on("connect", (_request, socket) => {
      tunnels++;
      const upstream = net.connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    // The engine reads these from the process, and undici reads the lower case names first.
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("http_proxy", `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    vi.stubEnv("no_proxy", "");
    try {
      const guard = await guardFor("https://site.test/", [], resolve, process.env);
      expect((await page("other.test", guard)).status).toBe(200);
      expect(tunnels).toBe(1);
      expect(notices).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      proxy.close();
    }
  });

  it("allows an IPv6 host with and without brackets", async () => {
    for (const host of ["[::1]", "::1"]) {
      const guard = await guardFor("https://site.test/", [host]);
      expect(await guard?.("http://[::1]:1/")).toBe(true);
      const socket = { remoteAddress: "::1", remotePort: 1, destroy: vi.fn() };
      const connectParams = { hostname: "::1", port: 1, protocol: "http:" };
      channel("undici:client:connected").publish({ socket, connectParams });
      expect(socket.destroy).not.toHaveBeenCalled();
      guard?.stop();
    }
  });

  it("allows a proxy on an IPv6 address", async () => {
    const env = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://[::1]:8080" };
    await guardFor("https://site.test/", [], resolve, env);
    const socket = { remoteAddress: "::1", remotePort: 8080, destroy: vi.fn() };
    const connected = channel("undici:client:connected");
    connected.publish({ socket, connectParams: { hostname: "::1", port: 8080 } });
    connected.publish({ socket, connectParams: { hostname: "site.test", port: 443 } });
    // TLS to the site, on top of the connection to the proxy.
    const tunnel = { ...socket, _parent: socket };
    connected.publish({ socket: tunnel, connectParams: { hostname: "site.test", port: 443 } });
    expect(socket.destroy).not.toHaveBeenCalled();
    // A direct connection to the address of the proxy is no use of the proxy.
    const direct = { ...socket };
    connected.publish({ socket: direct, connectParams: { hostname: "site.test", port: 8080 } });
    expect(socket.destroy).toHaveBeenCalledOnce();
  });

  it("covers a fetch that was given no guard", async () => {
    connectToLoopback();
    await guardFor("https://site.test/");
    await expect(fetch(`http://other.test:${port}/`)).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it("lets an intranet start and an allowed host through", async () => {
    connectToLoopback();
    const loopback = async () => [{ address: "127.0.0.1" }];
    const start = `http://intranet.test:${port}/`;
    const guard = await guardFor(start, ["wiki.intranet.test"], loopback);
    expect((await page("intranet.test", guard)).status).toBe(200);
    expect((await page("wiki.intranet.test", guard)).status).toBe(200);
  });

  it("ends with the guard", async () => {
    connectToLoopback();
    (await guardFor("https://site.test/"))?.stop();
    expect((await page("other.test")).status).toBe(200);
  });
});

describe("publicSiteGuard and the spelling of an address", () => {
  /** True when a connection of `host` to this address stays open. */
  const connects = (host: string, remoteAddress: string, remotePort = 80) => {
    const socket = { remoteAddress, remotePort, destroy: vi.fn() };
    const connectParams = { hostname: host, port: remotePort, protocol: "http:" };
    channel("undici:client:connected").publish({ socket, connectParams });
    return socket.destroy.mock.calls.length === 0;
  };
  const startAt = (address: string, allowed: string[] = []) =>
    guardFor("http://site.test/", allowed, async () => [{ address }]);

  it.each([
    "169.254.169.254",
    "169.254.170.23",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::FFFF:A9FE:A9FE",
    "64:ff9b::169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::a9fe:a9fe",
    "fe80::a9fe:a9fe",
    "fe80::a9fe:a9fe%en0",
    "fd00:ec2::254",
    "fd00:0ec2:0:0:0:0:0:0254",
    "fd00:ec2::23",
    "fd20:ce::254",
    "fd00:c1::a9fe:a9fe",
    "fd00:42::42",
    "100.100.100.200",
    "::ffff:100.100.100.200",
    "168.63.129.16",
    "::ffff:a83f:8110",
  ])("never reaches cloud metadata at %s", async (address) => {
    const guard = await startAt(address);
    expect(await guard?.("http://site.test/")).toBe(false);
    expect(connects("site.test", address)).toBe(false);
    expect(connects("other.test", address)).toBe(false);
  });

  it.each([
    ["10.0.0.1", "10.0.0.1"],
    ["10.0.0.1", "::ffff:10.0.0.1"],
    ["::ffff:a00:1", "10.0.0.1"],
    ["100.100.100.201", "100.100.100.201"],
    ["fd00:0ec2:0:0:0:0:0:1", "fd00:ec2::1"],
    ["fd12:3456::1", "FD12:3456:0:0:0:0:0:1"],
  ])("reaches an intranet site at %s that connects as %s", async (address, remote) => {
    const guard = await startAt(address);
    expect(await guard?.("http://site.test/")).toBe(true);
    expect(connects("site.test", remote)).toBe(true);
    expect(connects("site.test", remote, 6379)).toBe(false);
    expect(connects("other.test", remote)).toBe(false);
  });

  it.each([
    ["10.0.0.1", "::ffff:10.0.0.2"],
    ["fd12:3456::1", "fd12:3456::1:1"],
    ["10.0.0.1", "::ffff:a9fe:a9fe"],
  ])("an intranet site at %s does not reach %s", async (address, remote) => {
    await startAt(address);
    expect(connects("site.test", remote)).toBe(false);
  });

  it("reaches a public site through the IPv6 form of its address", async () => {
    const guard = await startAt("64:ff9b::5db8:d822");
    expect(await guard?.("http://site.test/")).toBe(true);
    expect(connects("site.test", "64:ff9b::5db8:d822")).toBe(true);
  });

  it.each([
    "168.63.129.16",
    "[::ffff:a9fe:a9fe]",
    "[fd00:ec2::254]",
  ])("keeps the guard when the user names the metadata address %s", async (host) => {
    const guard = await guardFor(`http://${host}/`);
    expect(await guard?.(`http://${host}/`)).toBe(true);
    expect(await guard?.("http://10.0.0.1/")).toBe(false);
  });

  it("does not take a name with a final dot for the name without it", async () => {
    const guard = await guardFor("https://site.test/", ["wiki."], async () => [
      { address: "10.0.0.1" },
    ]);
    expect(await guard?.("http://wiki./")).toBe(true);
    expect(await guard?.("http://wiki/")).toBe(false);
  });

  it("does not look up a start host that the user allowed", async () => {
    const lookup = vi.fn(resolve);
    await guardFor("https://site.test/", ["site.test"], lookup);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("lets a local site use a metadata address only when the user allows it", async () => {
    // Without a guard here, the engine uses its own one, which refuses metadata addresses.
    expect(await publicSiteGuard("http://localhost:3000")).toBeUndefined();
    const other = await publicSiteGuard("http://localhost:3000", ["idp.test"]);
    expect(await other?.("http://169.254.169.254/x")).toBe(false);
    const guard = await publicSiteGuard("http://localhost:3000", ["169.254.169.254"]);
    expect(await guard?.("http://169.254.169.254/x")).toBe(true);
    expect(
      guard?.isAllowedAddress?.("169.254.169.254", { hostname: "169.254.169.254", port: 80 }),
    ).toBe(true);
    guard?.stop();
  });

  it("keeps every other metadata address closed for a local site", async () => {
    const guard = await publicSiteGuard("http://localhost:3000", ["169.254.169.254"]);
    const at = (hostname: string, address = hostname) =>
      guard?.isAllowedAddress?.(address, { hostname, port: 80 });
    for (const other of ["169.254.170.2", "[fd00:ec2::254]"]) {
      expect(await guard?.(`http://${other}/x`), other).toBe(false);
    }
    expect(at("169.254.170.2")).toBe(false);
    expect(at("metadata.google.internal", "169.254.169.254")).toBe(false);
    const named = await publicSiteGuard("http://localhost:3000", ["metadata.google.internal"]);
    const address = { hostname: "metadata.google.internal", port: 80 };
    expect(named?.isAllowedAddress?.("169.254.169.254", address)).toBe(true);
    // A name of the site's choice that leads to the allowed address is not what the user allowed.
    expect(at("rebind.test", "169.254.169.254")).toBe(false);
    expect(await guard?.("http://localhost:3000/a")).toBe(true);
    expect(at("localhost", "127.0.0.1")).toBe(true);
    expect(at("intranet.test", "10.0.0.5")).toBe(true);
  });

  it("follows the choice of the user, also for a metadata address", async () => {
    const guard = await startAt("::ffff:a9fe:a9fe", ["site.test"]);
    expect(await guard?.("http://site.test/")).toBe(true);
    expect(connects("site.test", "::ffff:a9fe:a9fe")).toBe(true);
    expect(connects("other.test", "::ffff:a9fe:a9fe")).toBe(false);
  });
});

describe("integrate after an empty crawl", () => {
  it("does not follow a local site to a metadata address", async () => {
    // The metadata address is this machine, so nothing leaves it.
    const { connect } = net;
    const spy = vi
      .spyOn(net, "connect")
      .mockImplementation(((options: { host?: string }) =>
        connect({ ...options, host: "127.0.0.1" } as net.TcpNetConnectOpts)) as never);
    try {
      await classifyEmptyCrawl(`http://localhost:${port}/meta`, 2_000);
    } finally {
      spy.mockRestore();
    }
    expect(requests).toEqual([`localhost:${port}/meta`]);
  });

  it("does not follow the site to a private host when it looks for the reason", async () => {
    connectToLoopback();
    const seen: string[] = [];
    const isAllowedTarget = Object.assign(
      async (url: string) => {
        seen.push(url);
        return !url.includes("10.0.0.9");
      },
      { isAllowedAddress: (address: string) => address === "127.0.0.1" },
    );
    await classifyEmptyCrawl(`http://site.test:${port}/hop`, 2_000, isAllowedTarget);
    expect(seen).toContain(`http://10.0.0.9:${port}/`);
  });
});

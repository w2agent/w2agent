import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { lookup } from "node:dns/promises";
import type { Socket } from "node:net";
import { type AuditOptions, canonicalHost, isMetadataHost, isPrivateHost } from "@w2agent/core";

export type TargetGuard = NonNullable<AuditOptions["isAllowedTarget"]> & { stop(): void };

/** Node's fetch publishes each connection here, before it sends a request on it. */
const CONNECTED = "undici:client:connected";
interface Connected {
  socket: Socket;
  connectParams: { hostname: string; port?: string | number; protocol?: string };
}

/** Connections to a proxy. fetch sends each request for a site through one of them. */
const proxySockets = new WeakSet<object>();

/** The proxies that Node's fetch uses. Node reads these variables only when it is told to. */
function activeProxies(env: NodeJS.ProcessEnv): string[] {
  const enabled =
    env.NODE_USE_ENV_PROXY === "1" ||
    [...process.execArgv, env.NODE_OPTIONS ?? ""].some((arg) => arg.includes("--use-env-proxy"));
  if (!enabled) return [];
  return [env.http_proxy ?? env.HTTP_PROXY, env.https_proxy ?? env.HTTPS_PROXY].flatMap((value) => {
    try {
      return value ? [endpoint(new URL(value))] : [];
    } catch {
      return [];
    }
  });
}

function endpoint({ hostname, port, protocol }: Connected["connectParams"]): string {
  return `${canonicalHost(hostname)}:${port || (protocol === "https:" ? 443 : 80)}`;
}

/**
 * The user names a site, but its redirects, links and metadata name other hosts. They must not send
 * this machine to its own network. Until `stop`, every fetch of the process may reach public
 * addresses and `allowedHosts`. If all addresses of the start host are private (an intranet site),
 * these addresses are allowed too, for that name and the ports of a site only: the owner of any name
 * can make it private. Never an address where cloud machines keep credentials, unless the user
 * allowed the host.
 * Each request is checked by name, and each connection by the address that it really has, because a
 * name can change its answer in between.
 *
 * No guard when the start is a private address or localhost: the user works on that network. With a
 * metadata address as start, only that address is allowed. A DNS
 * answer never turns the guard off, because the owner of the site controls it.
 *
 * One run per process: a second run shares the connections and the subscription of the first.
 */
export async function publicSiteGuard(
  startUrl: string,
  allowedHosts: string[] = [],
  resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true }),
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetGuard | undefined> {
  const { hostname: startName, port: startPort } = new URL(startUrl);
  const startHost = canonicalHost(startName);
  if (isPrivateHost(startHost) && !isMetadataHost(startHost)) return undefined;

  // A failed lookup decides nothing: fetch looks the name up itself, or its proxy does.
  const addressesOf = (hostname: string) =>
    resolve(hostname.replace(/^\[|\]$/g, "")).then(
      (records) => records.map((record) => canonicalHost(record.address)),
      (): string[] => [],
    );
  const exempt = new Set(allowedHosts.map(canonicalHost));
  if (isPrivateHost(startHost)) exempt.add(startHost);
  const startAddresses = exempt.has(startHost) ? [] : await addressesOf(startName);
  const isIntranet =
    startAddresses.length > 0 &&
    startAddresses.every((address) => isPrivateHost(address) && !isMetadataHost(address));
  const sitePorts = new Set(["80", "443", startPort]);
  /** `address` in its canonical form. */
  const mayReach = (hostname: string, port: string, address: string) =>
    !isPrivateHost(address) ||
    exempt.has(canonicalHost(hostname)) ||
    (isIntranet &&
      canonicalHost(hostname) === startHost &&
      sitePorts.has(port) &&
      startAddresses.includes(address));

  let noticed = false;
  const refuse = (hostname: string) => {
    if (noticed) return;
    noticed = true;
    console.error(
      `Skipped ${hostname}: it is in a private network. To allow it, add --allow-host ${hostname}`,
    );
  };

  const proxies = new Set(activeProxies(env));
  const onConnected = (message: unknown) => {
    const { socket, connectParams } = message as Connected;
    const { hostname } = connectParams;
    if (socket.remoteAddress === undefined) return;
    const address = canonicalHost(socket.remoteAddress);
    // Through a proxy, a site has the address of the proxy: its connection is the socket of the
    // proxy itself, or TLS on top of it. The address alone could be a direct connection.
    if (proxies.has(endpoint(connectParams))) proxySockets.add(socket);
    const { _parent: below } = socket as { _parent?: object | null };
    if (proxySockets.has(socket) || (below && proxySockets.has(below))) return;
    if (mayReach(hostname, String(socket.remotePort), address)) return;
    refuse(hostname);
    socket.destroy(new Error(`${hostname} has a private address`));
  };
  subscribe(CONNECTED, onConnected);

  const guard = async (url: string) => {
    const { hostname, port, protocol } = new URL(url);
    if (exempt.has(canonicalHost(hostname))) return true;
    const realPort = port || (protocol === "https:" ? "443" : "80");
    const addresses = isPrivateHost(hostname)
      ? [canonicalHost(hostname)]
      : await addressesOf(hostname);
    const isAllowed = addresses.every((address) => mayReach(hostname, realPort, address));
    if (!isAllowed) refuse(hostname);
    return isAllowed;
  };
  return Object.assign(guard, { stop: () => void unsubscribe(CONNECTED, onConnected) });
}

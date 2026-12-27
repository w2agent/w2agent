import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { lookup } from "node:dns/promises";
import type { Socket } from "node:net";
import { type AuditOptions, isPrivateHost } from "@w2agent/core";

export type TargetGuard = NonNullable<AuditOptions["isAllowedTarget"]> & { stop(): void };

/** Node's fetch publishes each connection here, before it sends a request on it. */
const CONNECTED = "undici:client:connected";
interface Connected {
  socket: Socket;
  connectParams: { hostname: string; port?: string | number; protocol?: string };
}

/** The proxies that Node's fetch uses. Node reads these variables only when it is told to. */
function activeProxies(env: NodeJS.ProcessEnv): string[] {
  const enabled =
    env.NODE_USE_ENV_PROXY === "1" ||
    [...process.execArgv, env.NODE_OPTIONS ?? ""].some((arg) => arg.includes("--use-env-proxy"));
  if (!enabled) return [];
  return [env.HTTP_PROXY, env.http_proxy, env.HTTPS_PROXY, env.https_proxy].flatMap((value) => {
    try {
      return value ? [endpoint(new URL(value))] : [];
    } catch {
      return [];
    }
  });
}

function endpoint({ hostname, port, protocol }: Connected["connectParams"]): string {
  return `${hostname}:${port || (protocol === "https:" ? 443 : 80)}`;
}

/**
 * The user names a site, but its redirects, links and metadata name other hosts. They must not send
 * this machine to its own network. Until `stop`, every fetch of the process may reach public
 * addresses, `allowedHosts`, and the start host if all its addresses are private (an intranet site).
 * Each request is checked by name, and each connection by the address that it really has, because a
 * name can change its answer in between.
 *
 * No guard when the start is a private address or localhost: the user works on that network. A DNS
 * answer never turns the guard off, because the owner of the site controls it.
 */
export async function publicSiteGuard(
  startUrl: string,
  allowedHosts: string[] = [],
  resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true }),
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetGuard | undefined> {
  const startHost = new URL(startUrl).hostname;
  if (isPrivateHost(startHost)) return undefined;

  // A failed lookup decides nothing: fetch looks the name up itself, or its proxy does.
  const addressesOf = (hostname: string) =>
    resolve(hostname.replace(/^\[|\]$/g, "")).then(
      (records) => records.map((record) => record.address),
      () => [],
    );
  const exempt = new Set(allowedHosts.map((host) => host.toLowerCase()));
  const startAddresses = await addressesOf(startHost);
  if (startAddresses.length > 0 && startAddresses.every(isPrivateHost)) exempt.add(startHost);

  let noticed = false;
  const refuse = (hostname: string) => {
    if (noticed) return;
    noticed = true;
    console.error(
      `Skipped ${hostname}: it is in a private network. To allow it, add --allow-host ${hostname}`,
    );
  };

  const proxies = new Set(activeProxies(env));
  const proxyAddresses = new Set<string>();
  const onConnected = (message: unknown) => {
    const { socket, connectParams } = message as Connected;
    const { hostname } = connectParams;
    const address = socket.remoteAddress;
    if (address === undefined) return;
    const remote = `${address}:${socket.remotePort}`;
    // Through a proxy, the connection for a site has the address of the proxy.
    if (proxies.has(endpoint(connectParams))) proxyAddresses.add(remote);
    if (proxyAddresses.has(remote) || exempt.has(hostname) || !isPrivateHost(address)) return;
    refuse(hostname);
    socket.destroy(new Error(`${hostname} has a private address`));
  };
  subscribe(CONNECTED, onConnected);

  const guard = async (url: string) => {
    const { hostname } = new URL(url);
    if (exempt.has(hostname)) return true;
    const isPrivate =
      isPrivateHost(hostname) || (await addressesOf(hostname)).some((a) => isPrivateHost(a));
    if (isPrivate) refuse(hostname);
    return !isPrivate;
  };
  return Object.assign(guard, { stop: () => void unsubscribe(CONNECTED, onConnected) });
}

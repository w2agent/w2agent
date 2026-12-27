import { lookup } from "node:dns/promises";
import { type AuditOptions, isPrivateHost } from "@w2agent/core";

type Guard = NonNullable<AuditOptions["isAllowedTarget"]>;

/**
 * The user names a site, but its redirects, links and metadata name other hosts. A public site must
 * not send this machine to its own network. No guard for a private start: the user chose that network.
 */
export async function publicSiteGuard(
  startUrl: string,
  allowedHosts: string[] = [],
  resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true }),
): Promise<Guard | undefined> {
  const known = new Map<string, Promise<boolean>>();
  const isPrivate = (hostname: string) => {
    let answer = known.get(hostname);
    if (!answer) {
      // An unknown name is left to the request, which can go through a proxy that knows it.
      answer = isPrivateHost(hostname)
        ? Promise.resolve(true)
        : resolve(hostname.replace(/^\[|\]$/g, "")).then(
            (records) => records.some((record) => isPrivateHost(record.address)),
            () => false,
          );
      known.set(hostname, answer);
    }
    return answer;
  };
  if (await isPrivate(new URL(startUrl).hostname)) return undefined;
  return async (url) => {
    const { hostname } = new URL(url);
    return allowedHosts.includes(hostname) || !(await isPrivate(hostname));
  };
}

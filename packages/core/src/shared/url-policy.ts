import { BlockList, isIP } from "node:net";

const PRIVATE_IPV4_PATTERNS: RegExp[] = [
  /^127\./, // loopback
  /^0\./, // "this" network
  /^10\./, // RFC1918
  /^192\.168\./, // RFC1918
  /^169\.254\./, // link-local / cloud metadata
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./, // RFC1918 172.16/12
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./, // shared address space 100.64/10
  /^(22[4-9]|2[3-5][0-9])\./, // multicast and reserved
];

/** The first six groups of an IPv6 address that holds an IPv4 address. */
const IPV4_PREFIXES = new Set(["0:0:0:0:0:ffff", "0:0:0:0:ffff:0", "64:ff9b:0:0:0:0"]);

const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * Addresses where cloud machines get their credentials and settings, besides the link-local ranges.
 * Some are inside ranges that private networks use too, so these are exact addresses.
 */
const CLOUD_METADATA = new Set([
  "fd00:ec2::254", // AWS
  "fd00:ec2::23", // AWS EKS Pod Identity
  "fd20:ce::254", // Google Cloud
  "fd00:c1::a9fe:a9fe", // Oracle Cloud
  "fd00:42::42", // Scaleway
  "100.100.100.200", // Alibaba Cloud
  "168.63.129.16", // Azure, a public address that only its machines reach
]);

/**
 * One spelling for each host name or address: lower case, no brackets or zone, short IPv6, and IPv4
 * inside IPv6 (::ffff:0:0/96, ::ffff:0:0:0/96 and 64:ff9b::/96) as IPv4. Compare addresses only in this form.
 */
export function canonicalHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return host;
  let address = host.replace(/%.*$/, "");
  try {
    address = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return host;
  }
  // "::" stands for as many zero groups as are missing from eight.
  const [head, tail] = address.split("::").map((part) => part.split(":").filter(Boolean));
  const groups = tail
    ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail]
    : head;
  const prefix = groups.slice(0, 6).join(":");
  if (!IPV4_PREFIXES.has(prefix)) return address;
  const [high, low] = groups.slice(6).map((group) => parseInt(group, 16));
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/**
 * True for an address that no site has, also not in a private network: link-local, cloud metadata,
 * and the local NAT64 range 64:ff9b:1::/48, which can hold any IPv4 address in several ways.
 */
export function isMetadataHost(hostname: string): boolean {
  const host = canonicalHost(hostname);
  if (CLOUD_METADATA.has(host)) return true;
  if (IPV4.test(host)) return host.startsWith("169.254.");
  return /^(fe[89ab][0-9a-f]|64:ff9b:1):/.test(host);
}

/**
 * For a host in a URL: a name or an address that is surely not public. False does not mean public. For
 * the address of a connection use `isPublicAddress`.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = canonicalHost(hostname).replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "ip6-localhost" || host === "ip6-loopback") return true;
  if (isMetadataHost(host)) return true;

  // A public name can start with the same digits: 10.example.com
  if (IPV4.test(host)) return PRIVATE_IPV4_PATTERNS.some((re) => re.test(host));

  // IPv6 loopback, fc00::/7 (unique local) and fec0::/10 (site-local, no longer in use)
  return host === "::1" || host === "::" || /^(f[cd][0-9a-f]{0,2}|fe[c-f][0-9a-f]):/.test(host);
}

// Special-purpose blocks of the IANA registries that no public website is in. The IPv6 blocks are
// only those inside 2000::/3: everything outside it is refused anyway.
const SPECIAL = new BlockList();
for (const block of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "2001::/23", // Teredo, benchmarking and other protocol assignments
  "2001:db8::/32",
  "2002::/16", // 6to4 holds any IPv4 address
  "3fff::/20",
]) {
  const [network, prefix] = block.split("/");
  SPECIAL.addSubnet(network, Number(prefix), network.includes(":") ? "ipv6" : "ipv4");
}

const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");

/** True only for an IP address that is globally reachable unicast. A host name is not one. */
export function isPublicAddress(address: string): boolean {
  const host = canonicalHost(address);
  const family = isIP(host);
  // isPrivateHost also knows the metadata addresses that are in no special-purpose block.
  if (family === 0 || isPrivateHost(host)) return false;
  if (family === 4) return !SPECIAL.check(host, "ipv4");
  return GLOBAL_UNICAST.check(host, "ipv6") && !SPECIAL.check(host, "ipv6");
}

export function stripWww(hostname: string): string {
  return hostname.startsWith("www.") ? hostname.slice(4) : hostname;
}

/** `example.com` and `www.example.com` are one website. Scheme and port must match. */
export function isSameWebsite(a: URL, b: URL): boolean {
  return (
    a.protocol === b.protocol && a.port === b.port && stripWww(a.hostname) === stripWww(b.hostname)
  );
}

export function isOriginAllowed(
  url: string,
  baseOrigin: string,
  allowedHosts: string[] = [],
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (isPrivateHost(parsed.hostname)) return false;
  if (parsed.origin === baseOrigin) return true;
  return allowedHosts.includes(parsed.hostname);
}

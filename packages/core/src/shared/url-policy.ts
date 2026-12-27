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
 * One spelling for each host name or address: lower case, no brackets, zone or final dot, short
 * IPv6, and IPv4 inside IPv6 (::ffff:0:0/96 and 64:ff9b::/96) as IPv4. Compare addresses only in
 * this form.
 */
export function canonicalHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (!host.includes(":")) return host;
  let address = host.replace(/%.*$/, "");
  try {
    address = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return host;
  }
  const mapped = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (!mapped) return address;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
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

export function isPrivateHost(hostname: string): boolean {
  const host = canonicalHost(hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "ip6-localhost" || host === "ip6-loopback") return true;
  if (isMetadataHost(host)) return true;

  // A public name can start with the same digits: 10.example.com
  if (IPV4.test(host)) return PRIVATE_IPV4_PATTERNS.some((re) => re.test(host));

  // IPv6 loopback and fc00::/7, unique local
  return host === "::1" || host === "::" || /^f[cd][0-9a-f]{0,2}:/.test(host);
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

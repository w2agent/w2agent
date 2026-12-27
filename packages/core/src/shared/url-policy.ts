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

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "ip6-localhost" || host === "ip6-loopback") return true;

  // A public name can start with the same digits: 10.example.com
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return PRIVATE_IPV4_PATTERNS.some((re) => re.test(host));

  // IPv6 loopback / link-local / unique-local
  if (host === "::1" || host === "::") return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  // IPv4 inside IPv6, in the form that URL and DNS results use
  const mapped =
    /^(?:::ffff:|64:ff9b::)(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/.exec(host);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return isPrivateHost(mapped[3] ?? `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (host.startsWith("fc") || host.startsWith("fd")) {
    // fc00::/7 — ULA (both fc and fd high-bytes)
    if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true;
  }

  return false;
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

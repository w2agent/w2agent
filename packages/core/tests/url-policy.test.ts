import { describe, expect, it } from "vitest";
import { isOriginAllowed, isPrivateHost, isPublicAddress } from "../src/shared/url-policy.js";

describe("isPrivateHost", () => {
  it.each([
    ["127.0.0.1"],
    ["127.255.255.254"],
    ["0.0.0.0"],
    ["localhost"],
    ["169.254.169.254"], // AWS/GCP metadata
    ["10.0.0.1"],
    ["10.255.255.254"],
    ["172.16.0.1"],
    ["172.31.255.254"],
    ["192.168.1.1"],
    ["::1"],
    ["fc00::1"], // IPv6 ULA
    ["fd00::1"],
    ["fe80::1"], // IPv6 link-local
  ])("blocks %s", (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  it.each([
    ["example.com"],
    ["api.example.com"],
    ["8.8.8.8"],
    ["172.15.0.1"], // just outside RFC1918
    ["172.32.0.1"], // just outside RFC1918
    ["2606:4700::1"], // cloudflare IPv6
  ])("allows %s", (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });
});

describe("isPublicAddress", () => {
  // Each special block: the last address before it, its first and last, the first after it.
  // `null` where the neighbour is inside another refused block.
  it.each([
    ["0.0.0.0/8", null, "0.0.0.0", "0.255.255.255", "1.0.0.0"],
    ["10.0.0.0/8", "9.255.255.255", "10.0.0.0", "10.255.255.255", "11.0.0.0"],
    ["100.64.0.0/10", "100.63.255.255", "100.64.0.0", "100.127.255.255", "100.128.0.0"],
    ["127.0.0.0/8", "126.255.255.255", "127.0.0.0", "127.255.255.255", "128.0.0.0"],
    ["169.254.0.0/16", "169.253.255.255", "169.254.0.0", "169.254.255.255", "169.255.0.0"],
    ["172.16.0.0/12", "172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0"],
    ["192.0.0.0/24", "191.255.255.255", "192.0.0.0", "192.0.0.255", "192.0.1.0"],
    ["192.0.2.0/24", "192.0.1.255", "192.0.2.0", "192.0.2.255", "192.0.3.0"],
    ["192.88.99.0/24", "192.88.98.255", "192.88.99.0", "192.88.99.255", "192.88.100.0"],
    ["192.168.0.0/16", "192.167.255.255", "192.168.0.0", "192.168.255.255", "192.169.0.0"],
    ["198.18.0.0/15", "198.17.255.255", "198.18.0.0", "198.19.255.255", "198.20.0.0"],
    ["198.51.100.0/24", "198.51.99.255", "198.51.100.0", "198.51.100.255", "198.51.101.0"],
    ["203.0.113.0/24", "203.0.112.255", "203.0.113.0", "203.0.113.255", "203.0.114.0"],
    ["224.0.0.0/4 and 240.0.0.0/4", "223.255.255.255", "224.0.0.0", "255.255.255.255", null],
    ["2000::/3", "1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", null, null, "4000::"],
    [
      "2001::/23",
      "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001::",
      "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:200::",
    ],
    [
      "2001:db8::/32",
      "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:db8::",
      "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:db9::",
    ],
    [
      "2002::/16",
      "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2002::",
      "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2003::",
    ],
    [
      "3fff::/20",
      "3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "3fff::",
      "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
      "3fff:1000::",
    ],
  ])("refuses %s and not its neighbours", (_block, before, first, last, after) => {
    for (const inside of [first, last]) {
      if (inside) expect(isPublicAddress(inside), inside).toBe(false);
    }
    const outside = _block === "2000::/3" ? ["2000::", "3ffe::1"] : [before, after];
    for (const address of outside) {
      if (address) expect(isPublicAddress(address), address).toBe(true);
    }
    if (_block === "2000::/3") {
      expect(isPublicAddress(before as string)).toBe(false);
      expect(isPublicAddress(after as string)).toBe(false);
    }
  });

  it.each([
    "::",
    "::1",
    "::7f00:1", // IPv4-compatible
    "::808:808",
    "::1:0:0:1",
    "64:ff9b:1::808:808",
    "100::1",
    "5f00::1",
    "fc00::1",
    "fdff::1",
    "fd00:ec2::254",
    "fe80::1",
    "fe80::1%en0",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:0:a00:1",
    "64:ff9b::7f00:1",
    "[::1]",
    "100.100.100.200",
    "168.63.129.16",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    "8.8.8.8",
    "2606:4700::1",
    "[2606:4700::1]",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "168.63.129.17",
  ])("accepts %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    "",
    "1.2.3",
    "999.1.1.1",
    "example.com",
    "localhost",
    "8.8.8.8.",
    "08.8.8.8",
    "a:b",
  ])("is false for %j, which is not an IP address", (value) => {
    expect(isPublicAddress(value)).toBe(false);
  });
});

describe("isOriginAllowed", () => {
  const baseOrigin = "https://example.com";

  it("allows same-origin URL", () => {
    expect(isOriginAllowed("https://example.com/api", baseOrigin)).toBe(true);
  });

  it("rejects different-origin URL by default", () => {
    expect(isOriginAllowed("https://api.evil.example/x", baseOrigin)).toBe(false);
  });

  it("allows off-origin URL when host is in allowlist", () => {
    expect(isOriginAllowed("https://api.partner.com/x", baseOrigin, ["api.partner.com"])).toBe(
      true,
    );
  });

  it("rejects off-origin allowlisted host that resolves to a private IP literal", () => {
    expect(
      isOriginAllowed("http://169.254.169.254/latest/meta-data/", baseOrigin, ["169.254.169.254"]),
    ).toBe(false);
  });

  it("rejects off-origin hostname that is a private literal even if allowlisted", () => {
    expect(isOriginAllowed("http://localhost:8080/x", baseOrigin, ["localhost"])).toBe(false);
  });

  it("rejects malformed URL", () => {
    expect(isOriginAllowed("not a url", baseOrigin)).toBe(false);
  });

  it("rejects non-http(s) protocols", () => {
    expect(isOriginAllowed("file:///etc/passwd", baseOrigin, ["localhost"])).toBe(false);
    expect(isOriginAllowed("gopher://example.com/", baseOrigin)).toBe(false);
  });
});

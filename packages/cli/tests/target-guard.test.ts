import { describe, expect, it } from "vitest";
import { publicSiteGuard } from "../src/target-guard.js";

const DNS: Record<string, string[]> = {
  "site.test": ["93.184.216.34"],
  "other.test": ["93.184.216.35"],
  "inside.test": ["93.184.216.35", "192.168.1.1"],
  "intranet.test": ["10.0.0.1"],
};
let lookups = 0;
const resolve = async (host: string) => {
  lookups++;
  if (!DNS[host]) throw new Error("ENOTFOUND");
  return DNS[host].map((address) => ({ address }));
};

describe("publicSiteGuard", () => {
  it.each([
    ["http://169.254.169.254/latest", false],
    ["http://localhost:8080/", false],
    ["http://[::ffff:7f00:1]/", false],
    ["https://inside.test/", false],
    ["https://other.test/", true],
    ["https://unknown.test/", true],
    ["https://site.test/page", true],
  ])("from a public site, %s: %s", async (url, allowed) => {
    const guard = await publicSiteGuard("https://site.test/", [], resolve);
    expect(await guard?.(url)).toBe(allowed);
  });

  it.each([
    "http://localhost:3000/",
    "http://127.0.0.1/",
    "https://intranet.test/",
  ])("has no guard when the user names %s", async (url) => {
    expect(await publicSiteGuard(url, [], resolve)).toBeUndefined();
  });

  it("allows a private host that the user allowed", async () => {
    const guard = await publicSiteGuard("https://site.test/", ["intranet.test"], resolve);
    expect(await guard?.("https://intranet.test/")).toBe(true);
  });

  it("looks a host up once", async () => {
    const guard = await publicSiteGuard("https://site.test/", [], resolve);
    lookups = 0;
    await Promise.all([1, 2, 3].map((i) => guard?.(`https://other.test/${i}`)));
    expect(lookups).toBe(1);
  });
});

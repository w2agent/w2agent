import robotsParser from "robots-parser";
import { describe, expect, it } from "vitest";
import { analyzeUsagePreferences } from "../src/audit/checks/preferences.js";
import { parseRobots } from "../src/shared/robots.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

const ORIGIN = "https://example.com";
const ROBOTS_URL = `${ORIGIN}/robots.txt`;

/** A fixed sequence, so that a failure repeats. */
function randomInt(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * max);
  };
}

describe("parseRobots", () => {
  it("answers like robots-parser", () => {
    const lines = [
      "User-agent: *",
      "User-agent: GPTBot",
      "user-agent : gptbot/1.0 # note",
      "User-agent:",
      "User-agent: /1",
      "User-agent: ClaudeBot",
      "Disallow: /",
      "Disallow:",
      "disallow: /a*b$",
      "Allow: /a",
      "Allow: /",
      "Crawl-delay: 5",
      "Crawl-delay: soon",
      "Sitemap: https://example.com/sitemap.xml",
      "Unknown: 1",
      ": x",
      "",
      "# User-agent: *",
      "no colon",
    ];
    const agents = ["*", "GPTBot", "ClaudeBot/2.0", "other", "constructor", ""];
    const urls = ["/", "/a", "/axxb", "/axxbc?q=1", "/z"].map((path) => ORIGIN + path);
    const next = randomInt(7);
    for (let round = 0; round < 3_000; round++) {
      const size = 1 + next(14);
      const text = Array.from({ length: size }, () => lines[next(lines.length)]).join("\n");
      const expected = robotsParser(ROBOTS_URL, text);
      const actual = parseRobots(ROBOTS_URL, text);
      for (const agent of agents) {
        expect(actual.getCrawlDelay(agent), text).toBe(expected.getCrawlDelay(agent));
        for (const url of urls) {
          expect(actual.isAllowed(url, agent), `${text}\n${agent} ${url}`).toBe(
            expected.isAllowed(url, agent),
          );
        }
      }
    }
    expect(parseRobots(ROBOTS_URL, "").isAllowed("https://other.example/", "*")).toBeUndefined();
  });

  it("does not multiply agents by rules", async () => {
    const file = (n: number) =>
      Array.from({ length: n }, (_, i) => `User-agent: a${i}\n`).join("") + "allow:/\n".repeat(n);
    await expectLinearCost(
      (text) => parseRobots(ROBOTS_URL, text).isAllowed(`${ORIGIN}/`, "a1"),
      file,
      2_000,
    );
  }, 60_000);

  it("does not search the groups again for each URL", async () => {
    const urls = Array.from({ length: 2_000 }, (_, i) => `${ORIGIN}/cart/${i}`);
    const file = (n: number) =>
      Array.from({ length: n }, (_, i) => `User-agent: a${i}\nAllow: /\n`).join("");
    const robots = parseRobots(ROBOTS_URL, file(40_000));
    const start = performance.now();
    for (const url of urls) robots.isAllowed(url, "*");
    const many = performance.now() - start;
    const fresh = performance.now();
    parseRobots(ROBOTS_URL, file(40_000)).isAllowed(urls[0], "*");
    expect(many).toBeLessThan(10 * (performance.now() - fresh));
  });

  it("stops when wildcards and long URLs multiply", () => {
    const text = `User-agent: *\n${`Disallow: /${"*a".repeat(500)}$\n`.repeat(900)}`;
    const robots = parseRobots(ROBOTS_URL, text);
    expect(robots.isAllowed(`${ORIGIN}/`, "*")).toBe(true);
    expect(robots.isAllowed(`${ORIGIN}/${"a".repeat(100_000)}b`, "*")).toBeUndefined();
  });
});

describe("content signals of a group with many agents", () => {
  const analyze = (robotsTxt: string) =>
    analyzeUsagePreferences([], { baseUrl: ORIGIN, wellKnown: {}, robotsTxt } as never);
  const agents = (n: number) => Array.from({ length: n }, (_, i) => `User-agent: a${i}\n`).join("");
  const signals = (n: number) =>
    Array.from({ length: n }, (_, i) => `Content-Signal: k${i}=no\n`).join("");

  it("limits the listing", () => {
    const listed = Object.keys(analyze(agents(3_000) + signals(3_000)).signals);
    expect(listed.length).toBeGreaterThan(100);
    expect(listed.join("").length).toBeLessThan(4_000_000);
  });

  it("still reads an opt-out after the limit", () => {
    const text = `${agents(3_000)}${signals(3_000)}User-agent: *\nContent-Signal: ai-train=no\n`;
    expect(analyze(text).trainingOptOut).toBe(true);
  });
});

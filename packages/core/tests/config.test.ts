import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ignoredConfigKeys, loadConfig, mergeConfigWithOptions } from "../src/index.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "w2agent-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function read(yaml: string) {
  writeFileSync(join(dir, "w2agent.config.yaml"), yaml);
  const config = loadConfig(dir);
  return { options: mergeConfigWithOptions(config, {}), ignored: ignoredConfigKeys(config) };
}

describe("the audit section of a config file", () => {
  it("sets the documented keys", () => {
    const audit = {
      maxPages: 5,
      timeout: 2000,
      categories: ["technical", "content-quality"],
      verbose: true,
      userAgent: "my-bot/1.0 (+https://a.test)",
    };
    expect(read(JSON.stringify({ audit }))).toEqual({ options: audit, ignored: [] });
  });

  it("cannot set other audit options", () => {
    const { options, ignored } = read(
      "audit:\n  prefetchedPages: [{url: a}]\n  prefetchedMetadata: {}\n  concurrency: 99\n  requestDelay: 0\n  isAllowedTarget: x\n  __proto__: {concurrency: 9}\n  maxPages: 3\n",
    );
    expect(options).toEqual({ maxPages: 3 });
    expect(options.concurrency).toBeUndefined();
    expect(ignored).toEqual(
      expect.arrayContaining(["audit.prefetchedPages", "audit.concurrency", "audit.requestDelay"]),
    );
    expect(ignored).not.toContain("audit.maxPages");
  });

  it.each([
    ["maxPages", "'5'"],
    ["maxPages", "0"],
    ["timeout", "1.5"],
    ["timeout", ".inf"],
    ["categories", "technical"],
    ["categories", "[technical, toString]"],
    ["verbose", "'yes'"],
    ["userAgent", "7"],
    ["userAgent", '"a\\r\\nX: y"'],
  ])("ignores %s: %s", (key, value) => {
    expect(read(`audit:\n  ${key}: ${value}\n`)).toEqual({
      options: {},
      ignored: [`audit.${key}`],
    });
  });

  it.each(["audit: text", "audit: [1]"])("ignores a section of a wrong type: %s", (yaml) => {
    expect(read(yaml)).toEqual({ options: {}, ignored: ["audit"] });
  });

  it.each(["", "text", "audit:", "other: 1"])("accepts a file without the section: %j", (yaml) => {
    expect(read(yaml)).toEqual({ options: {}, ignored: [] });
  });

  it("prints no warning of the parser with text of the file", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    read('audit:\n  userAgent: !x\u009b31m "bot/1"\n');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("gives the options of the caller priority", () => {
    writeFileSync(join(dir, "w2agent.config.yaml"), "audit: {maxPages: 5, timeout: 9}");
    expect(mergeConfigWithOptions(loadConfig(dir), { maxPages: 1 })).toEqual({
      maxPages: 1,
      timeout: 9,
    });
  });
});

import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { argvSecrets, npxCommand, redactArgv, redactMessage } from "../src/agent/output.js";
import { hideUrlCredentials, normalizeSiteUrl } from "../src/agent/url-credentials.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const LEAK = /canary|can@ary|can%61ry|can%40ary/i;

/** Credential URLs in every spelling the CLI or the URL parser accepts, for one host. */
const forms = (host: string): [name: string, url: string][] => [
  ["plain", `http://user:canary@${host}/`],
  ["no scheme", `user:canary@${host}`],
  ["protocol-relative", `//user:canary@${host}`],
  ["one slash", `https:/user:canary@${host}`],
  ["no slash", `https:user:canary@${host}`],
  ["backslashes", `https:\\\\user:canary@${host}`],
  ["backslash path", `https://user:canary@${host}\\path`],
  ["leading space", ` https://user:canary@${host}`],
  ["space in the password", `https://user:x canary@${host}`],
  ["tab in the scheme", `ht\ttps://user:canary@${host}`],
  ["tab between slashes", `https:/\t/canary@${host}`],
  ["tab in the password", `https://user:x\tcanary@${host}`],
  ["uppercase scheme", `HTTPS://user:canary@${host}`],
  ["@ in the password", `http://user:can@ary@${host}`],
  ["percent-encoded", `http://user:can%61ry@${host}`],
  ["encoded @", `http://user:can%40ary@${host}`],
  ["username only", `http://canary@${host}`],
  ["empty username", `http://:canary@${host}`],
  ["other scheme", `ftp://user:canary@${host}`],
  ["unknown scheme", `foo:/user:canary@${host}`],
  ["slash in the password", `http://user:x/canary@${host}`],
  ["digits and # in the password", `https://admin:2024#canary@${host}`],
  ["digits and / in the password", `https://admin:2024/canary@${host}`],
  ["digits and ? without a scheme", `admin:2024?canary@${host}`],
  ["quote in the password", `https://user:x"canary@${host}`],
  ["encoded separator", `https://user:canary%40${host}`],
  ["fully encoded", encodeURIComponent(`https://user:canary@${host}`)],
  [
    "encoded URL in a query",
    `http://ok.test/?n=${encodeURIComponent("https://u:canary@localhost")}`,
  ],
  ["does not parse", "http://user:canary@bad host/"],
  ["no host", "http://user:canary@"],
  ["URL in a query", "http://ok.test/?next=https://user:canary@localhost"],
];

describe("URL credentials in an argv", () => {
  it.each(forms("site.test"))("hides them: %s", (_name, url) => {
    for (const argv of [
      ["w2agent", "integrate", url],
      ["w2agent", "integrate", "a.test", "--a2a-endpoint", url],
      ["w2agent", "integrate", "a.test", `--a2a-endpoint=${url}`],
      ["w2agent", "integrate", `-url=${url}`],
      ["w2agent", "integrate", `--site.url=${url}`],
      ["w2agent", "integrate", `-d${url}`],
      ["w2agent", "integrate", `--${url}`],
      ["w2agent", "integrate", "--", url],
      ["w2agent", "integrate", "--", `--output=${url}`],
    ]) {
      expect(redactArgv(argv).join(" ")).not.toMatch(LEAK);
      expect(npxCommand(argv)).not.toMatch(LEAK);
      // Error text repeats the URL as typed, as the CLI normalizes it, or as the parser prints it.
      const printed = [url, url.trim(), normalizeSiteUrl(url)];
      for (const text of [url, normalizeSiteUrl(url)]) {
        if (URL.canParse(text)) printed.push(new URL(text).href);
      }
      for (const text of printed) {
        for (const shown of [text, JSON.stringify(text)]) {
          expect(redactMessage(`failed: ${shown} (x)`, argvSecrets(argv))).not.toMatch(LEAK);
        }
      }
    }
  });

  it("keeps the rest of the URL", () => {
    expect(hideUrlCredentials("https://u:p@localhost/x?y=1#z")).toBe(
      "https://<credentials>@localhost/x?y=1#z",
    );
    expect(hideUrlCredentials("u:p@localhost/x")).toBe("<credentials>@localhost/x");
  });

  it.each([
    "w2agent@0.1.0",
    "w2agent@latest",
    "@w2agent/core",
    "@w2agent/core@0.2.0",
    "@scope/pkg",
    "example.com",
    "https://medium.com/@me",
    "https://a.test/x:y@z",
    "http://localhost:3000/@me",
    "https://a.test:8080/@me",
    `https://a.test/?u=${encodeURIComponent("https://medium.com/@me")}`,
    "https://a.test/?mail=me@localhost",
    "https://a.test/@scope/pkg@1.0.0",
  ])("leaves %s alone", (value) => {
    expect(redactArgv(["w2agent", "integrate", value])).toEqual(["w2agent", "integrate", value]);
  });

  it("reads a version-shaped host as a host", () => {
    expect(hideUrlCredentials("canary@127.0.1")).toBe("<credentials>@127.0.1");
  });

  it("stays fast on a long value", () => {
    for (const filler of ["a", "@", ":", ":/", "a:/"]) {
      const start = performance.now();
      argvSecrets(["w2agent", "audit", `https://${filler.repeat(100_000)}.test/@me`]);
      argvSecrets(["w2agent", "audit", `@${filler.repeat(100_000)}`]);
      expect(performance.now() - start, filler).toBeLessThan(1000);
    }
  });

  it("leaves a path with an @ alone", () => {
    const argv = ["w2agent", "integrate", "a.test", "--output", "out@home", "--project-dir=p@q"];
    expect(redactArgv(argv)).toEqual(argv);
  });

  it("never prints a raw --api-key, --token or w2agent token in a command", () => {
    for (const argv of [
      ["w2agent", "login", "--api-key", "canary"],
      ["w2agent", "login", "--api-key=canary"],
      ["w2agent", "agent", "update", "s", "--token", "canary"],
      ["w2agent", "agent", "update", "s", "--token=canary"],
      ["w2agent", "integrate", "a.test", "--output", "--token=canary"],
      ["w2agent", "integrate", "a.test", "--output", "--api-key", "canary"],
      ["w2agent", "integrate", "a.test/?key=w2a_canary"],
    ]) {
      expect(npxCommand(argv)).not.toContain("canary");
      expect(npxCommand(argv)).toContain("<api-key>");
    }
  });
});

describe("built CLI: URL credentials never reach the output", () => {
  let server: Server;
  let host = "";

  beforeAll(async () => {
    const page = `<html><head><title>Hi</title></head><body><h1>Hi</h1><p>${"Some text. ".repeat(60)}</p></body></html>`;
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(page);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  function run(args: string[]): Promise<string> {
    const cwd = mkdtempSync(join(tmpdir(), "w2agent-url-credentials-"));
    const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, W2AGENT_API_URL: `http://${host}` };
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
      });
      child.stderr.on("data", (d) => {
        out += d;
      });
      child.on("close", () => resolve(out));
    });
  }

  it.each([
    ["audit", "--json"],
    ["generate", "-o", "out"],
    ["integrate", "--platform", "nextjs", "-o", "out"],
    ["integrate", "--platform", "nextjs", "-o", "out", "--json"],
    ["mcp", "-o", "out"],
    ["deploy"],
    ["guide"],
  ])("%s %s", async (command, ...flags) => {
    for (const [name, url] of forms(host)) {
      const out = await run([command, url, ...flags]);
      expect(out, name).not.toBe("");
      expect(out, name).not.toMatch(LEAK);
    }
  });

  it("a mistyped command, an unknown option and a URL option", async () => {
    const url = `http://user:canary@${host}`;
    for (const args of [
      [url],
      ["audit", host, `--bogus=${url}`],
      ["audit", `-url=${url}`],
      ["audit", `-u${url}`],
      ["agent", "status", `http://user:x"canary@${host}`],
      ["integrate", host, `--site-url=${url.replace("http:", "ftp:")}`],
      ["integrate", `http://${host}`, "-p", "nextjs", "-o", "out", "--a2a-endpoint", url],
    ]) {
      const out = await run(args);
      expect(out).not.toBe("");
      expect(out).not.toMatch(LEAK);
    }
  });
});

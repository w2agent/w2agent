import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const page = `<html><head><title>Hi</title></head><body><h1>Hi</h1><p>${"Some text. ".repeat(60)}</p></body></html>`;

let server: Server;
let site = "";
let requests = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    requests++;
    res.setHeader("content-type", "text/html");
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

/** A Next.js project; the CLI runs in it with the default output directory. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "w2agent-url-option-"));
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "package.json"), '{"dependencies":{"next":"15.0.0"}}');
  return dir;
}

function run(cwd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: cwd, USERPROFILE: cwd };
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      out += d;
    });
    child.on("close", (code) => resolve({ code, out }));
  });
}

const credentials = [
  "https://user:canary@localhost/a2a",
  "https://canary@localhost",
  "https://john.doe:12/canary@localhost",
  "https://user:canary%40localhost",
  "https:\\\\user:canary@localhost",
  "user:canary@localhost",
];
const commands: [name: string, args: string[], flag: string][] = [
  ["integrate", ["-p", "nextjs"], "--a2a-endpoint"],
  ["integrate --install", ["-p", "nextjs", "--install"], "--a2a-endpoint"],
  ["integrate --json", ["-p", "nextjs", "--json"], "--a2a-endpoint"],
  ["integrate --json", ["-p", "nextjs", "--json"], "--site-url"],
  ["generate", [], "--a2a-endpoint"],
  ["generate", ["-f", "skill-md,openclaw"], "--mcp-endpoint"],
];

describe("built CLI: a URL that goes into a published file", () => {
  it.each(commands)("%s %j refuses credentials in %s", async (name, flags, flag) => {
    const before = requests;
    for (const value of credentials) {
      const cwd = project();
      const { code, out } = await run(cwd, [name.split(" ")[0], site, ...flags, flag, value]);
      expect(code, value).toBe(2);
      expect(out).toContain(`Invalid ${flag}: it must not contain credentials.`);
      if (flags.includes("--json")) expect(JSON.parse(out).error.reason).toBe("invalid_url");
      expect(out).not.toContain("canary");
      // No agent-card.json, and nothing else.
      expect(readdirSync(cwd).sort()).toEqual(["app", "package.json"]);
      expect(readdirSync(join(cwd, "app"))).toEqual([]);
    }
    expect(requests).toBe(before);
  });

  it.each(commands)("%s %j refuses a %s that is no http(s) URL", async (name, flags, flag) => {
    for (const value of ["ftp://a.test/x", "a.test/x", "https://user:canary", ""]) {
      const { code, out } = await run(project(), [name.split(" ")[0], site, ...flags, flag, value]);
      expect(code, value).toBe(2);
      expect(out).toContain(`Invalid ${flag}. Use an absolute http(s) URL`);
      expect(out).not.toContain("canary");
    }
  });

  it("writes the card for a clean endpoint", async () => {
    const cwd = project();
    const endpoint = "https://acme.example/a2a?v=1";
    const { code } = await run(cwd, ["generate", site, "--a2a-endpoint", endpoint]);
    expect(code).toBe(0);
    const card = join(cwd, "w2agent-output", "agent-card.json");
    expect(existsSync(card)).toBe(true);
    expect(JSON.parse(readFileSync(card, "utf-8")).supportedInterfaces[0].url).toBe(endpoint);
  });
});

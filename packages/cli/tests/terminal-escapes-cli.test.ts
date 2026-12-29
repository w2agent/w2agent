import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { argvSecrets, enterJsonMode, redactMessage } from "../src/agent/output.js";
import { formatJson } from "../src/output/json.js";
import { plainText } from "../src/output/terminal.js";

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const ESC = "\u001b";
/** Sets the title, clears the line (7-bit and C1 form) and reverses the text after it. */
const BAD = `EVIL${ESC}]0;t\u0007${ESC}[2K\u009b2J\u202eabc`;
const CLEAN = "EVIL]0;t[2K2Jabc";
const CONTROLS = /(?![\t\n])[\p{Cc}\p{Bidi_Control}]/u;

let server: Server;
let url: string;
let home: string;
let respond: (path: string) => { status?: number; statusText?: string; body: string } | undefined;
let headers: Record<string, string> = {};

function run(args: string[]): Promise<{ code: number; out: string; stdout: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    USERPROFILE: home,
    W2AGENT_API_URL: url,
    W2AGENT_WEBHOOK_TOKEN: "whk",
  };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliEntry, ...args],
      { cwd: home, timeout: 60_000, env },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, out: `${stdout}${stderr}`, stdout });
      },
    );
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const answer = respond(req.url ?? "");
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (answer?.statusText) res.statusMessage = answer.statusText;
    res.statusCode = answer ? (answer.status ?? 200) : 404;
    res.end(answer?.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  home = mkdtempSync(join(tmpdir(), "w2agent-escapes-"));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  headers = {};
  respond = () => undefined;
});

const PAGE = `<html><head><title>T</title></head><body><main><h1>T</h1><p>Text of the page, long enough to be read as content.</p><form action="/search" method="get"><label>Search <input name="q"></label></form></main></body></html>`;

describe.skipIf(!existsSync(cliEntry))("text of a project in the output of integrate", () => {
  const integrate = (platform: string, dir: string, ...more: string[]) => {
    respond = (path) => (path === "/" ? { body: PAGE } : undefined);
    headers = { "content-type": "text/html" };
    return run([
      ...["integrate", url, "-m", "1", "--platform", platform, "--project-dir", dir],
      ...more,
    ]);
  };

  it.each(["--dry-run", "--install"])("WP_PLUGIN_DIR, %s", async (mode) => {
    const dir = mkdtempSync(join(home, "wp-"));
    mkdirSync(join(dir, "wp-content", "plugins"), { recursive: true });
    const config = `<?php\ndefine('WP_PLUGIN_DIR', '/outside/${BAD}\n  Installed: fake');\n`;
    writeFileSync(join(dir, "wp-config.php"), config);
    const { out } = await integrate("wordpress", dir, mode);
    expect(out).toContain(`${CLEAN} `);
    expect(out).not.toMatch(CONTROLS);
    expect(out).not.toMatch(/^ {2}Installed: fake/m);
  });

  it.each(["--dry-run", "--install"])("srcDir of Nuxt, %s", async (mode) => {
    const dir = mkdtempSync(join(home, "nuxt-"));
    writeFileSync(join(dir, "package.json"), '{"dependencies":{"nuxt":"^3.12.0"}}');
    writeFileSync(join(dir, "nuxt.config.ts"), `export default { srcDir: "${BAD}", }`);
    const { out } = await integrate("nuxt", dir, mode);
    expect(out).toContain(CLEAN);
    expect(out).not.toMatch(CONTROLS);
  });
});

describe.skipIf(!existsSync(cliEntry))("text of the API in the output", () => {
  const event = (type: string, data: unknown) => `data: ${JSON.stringify({ type, data })}\n\n`;
  const result = {
    slug: BAD,
    agentEndpoint: BAD,
    pagesIndexed: BAD,
    totalPagesFound: 9,
    tools: [{ name: BAD }],
    webhookUrl: BAD,
    webhookToken: `${BAD}_x`,
  };
  const deploy = ["deploy", "https://site.example"];

  it.each([
    ["the result of deploy", deploy, { body: event("result", result) }],
    ["the result with the token", [...deploy, "--show-token"], { body: event("result", result) }],
    ["an error event", deploy, { body: event("progress", BAD) + event("error", BAD) }],
    ["an error object", deploy, { body: event("error", { message: BAD }) }],
    ["an error answer", deploy, { status: 500, body: JSON.stringify({ error: BAD }) }],
    ["a refused request", deploy, { status: 403, body: JSON.stringify({ error: BAD }) }],
    [
      "agent status",
      ["agent", "status", "s"],
      {
        body: JSON.stringify({
          agentEndpoint: BAD,
          pagesIndexed: BAD,
          tools: [BAD, { name: BAD }],
          updatedAt: BAD,
        }),
      },
    ],
  ])("%s", async (_, args, answer) => {
    respond = () => answer;
    const { out } = await run(args);
    expect(out).toContain(CLEAN);
    expect(out).not.toMatch(CONTROLS);
  });

  it.each(["status", "update"])("the status text of agent %s", async (command) => {
    respond = () => ({
      status: 500,
      statusText: "EVIL\u00c2\u009b2J" /* sent as latin1, read as UTF-8 */,
      body: "",
    });
    const { out } = await run(["agent", command, "s"]);
    expect(out).toContain("500 EVIL2J");
    expect(out).not.toMatch(CONTROLS);
  });

  it("the target of a redirect", async () => {
    respond = () => ({ status: 302, body: "" });
    headers = { location: "https://x.example/EVIL\u009b2J" };
    const { out } = await run(["agent", "status", "s"]);
    expect(out).toContain("EVIL2J");
    expect(out).not.toMatch(CONTROLS);
  });

  it("whoami and the saved address", async () => {
    mkdirSync(join(home, ".w2agent"), { recursive: true });
    const saved = JSON.stringify({ token: "w2a_saved", email: BAD, created: "" });
    writeFileSync(join(home, ".w2agent", "config.json"), saved);
    respond = () => ({ body: JSON.stringify({ email: BAD, plan: BAD }) });
    try {
      for (const command of ["whoami", "login"]) {
        const { out } = await run([command]);
        expect(out).toContain(CLEAN);
        expect(out).not.toMatch(CONTROLS);
      }
    } finally {
      rmSync(join(home, ".w2agent"), { recursive: true });
    }
  });
});

describe("control characters in JSON", () => {
  const value = { text: `a\u007f\u0085\u009b2J\u061c\u200e\u202e\u2066é"\\\n` };

  it("formatJson writes them as escapes with the same value", () => {
    const text = formatJson(value as never);
    expect(text).not.toMatch(CONTROLS);
    expect(text).toContain("\\u009b2J\\u061c\\u200e\\u202e\\u2066é");
    expect(JSON.parse(text)).toEqual(value);
  });

  it.each([
    ["an object", value],
    ["a report text", JSON.stringify(value)],
  ])("JSON mode does so for %s", async (_, doc) => {
    const write = process.stdout.write;
    let text = "";
    process.stdout.write = ((chunk: string, done: () => void) => {
      text += chunk;
      done();
      return true;
    }) as never;
    const target = { log() {}, info() {}, warn() {}, debug() {}, error() {} };
    const mode = enterJsonMode(target);
    try {
      await mode.emit(doc);
    } finally {
      process.stdout.write = write;
      mode.restore();
    }
    expect(text).not.toMatch(CONTROLS);
    expect(JSON.parse(text)).toEqual(value);
  });

  it("a secret with such a character is still hidden in JSON text", () => {
    const secrets = argvSecrets(["w2agent", "login", "--api-key", "secret\u202evalue"]);
    const text = formatJson({ text: "secret\u202evalue" } as never);
    expect(redactMessage(text, secrets)).not.toContain("value");
  });

  it
    .skipIf(!existsSync(cliEntry))
    .each([
      [["integrate", "http://user:hunter\u200e2secret@"]],
      [["generate", "http://user:hunter\u200e2secret@127.0.0.1:1/", "-m", "1"]],
      [["agent", "deploy", "http://user:hunter\u200e2secret@127.0.0.1:1/", "-m", "1"]],
    ])("a password with such a character is hidden in human output: %j", async (args) => {
    const { code, out } = await run(args);
    expect(code).not.toBe(0);
    expect(out).not.toMatch(/hunter|2secret/);
  });

  it.skipIf(!existsSync(cliEntry))("also for a usage error", async () => {
    const { stdout } = await run(["audit", "https://a.test", `--x\u202e\u009b`, "--json"]);
    expect(stdout).not.toMatch(CONTROLS);
    expect(JSON.parse(stdout).error.reason).toBe("invalid_argument");
  });
});

describe("plainText", () => {
  it("removes bidi controls, also in a text of several lines", () => {
    expect(plainText("a\u202eb\u2066c\u200fd\u061ce")).toBe("abcde");
    expect(plainText("a\u202e\nb\tc", true)).toBe("a\nb\tc");
  });
});

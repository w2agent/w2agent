import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const PAGE =
  "<html><head><title>Shop</title></head><body><main><h1>Shop</h1>" +
  "<p>Text of the page, long enough to be read as content of the page.</p>" +
  '<form action="/search"><label>Search <input name="q"></label></form></main></body></html>';
const ORIGINAL = "original\n";

let server: Server;
let url: string;
let root: string;
/** The folder a command runs in: it stands for a cloned repository. */
let project: string;
/** A file and a folder of the user that no command may touch. */
let victim: string;
let outside: string;
const roots: string[] = [];

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliEntry, ...args],
      { cwd: project, timeout: 60_000, env: { ...process.env, NO_COLOR: "1", HOME: root } },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

function link(target: string, ...path: string[]): string {
  const at = join(project, ...path);
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
  return at;
}

function expectNothingOutside(): void {
  expect(readFileSync(victim, "utf-8")).toBe(ORIGINAL);
  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(join(root, "missing"))).toBe(false);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/robots.txt") {
      res.setHeader("content-type", "text/plain");
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    if (req.url === "/") {
      res.setHeader("content-type", "text/html");
      res.end(PAGE);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "w2agent-links-"));
  roots.push(root);
  project = join(root, "project");
  outside = join(root, "outside");
  victim = join(root, "victim");
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(victim, ORIGINAL);
});

/** Each command that fills an output folder, with a file and a folder that it writes. */
const COMMANDS = [
  {
    name: "generate",
    args: () => ["generate", url, "-m", "1"],
    file: "llms-full.txt",
    folder: "markdown",
  },
  {
    name: "integrate",
    args: () => ["integrate", url, "-m", "1", "--platform", "nextjs"],
    file: "llms-full.txt",
    folder: "nextjs",
  },
  {
    name: "integrate without a platform",
    args: () => ["integrate", url, "-m", "1"],
    file: "llms-full.txt",
    folder: "webmcp",
  },
  {
    name: "agent deploy",
    args: () => ["agent", "deploy", url, "-m", "1"],
    file: "mcp-server/package.json",
    folder: "mcp-server",
  },
];

describe.skipIf(!existsSync(cliEntry)).each(COMMANDS)(
  "links in the output folder of $name",
  ({ args, file, folder }) => {
    const out = (...path: string[]) => join(project, "w2agent-output", ...path);

    it("refuses a file that is a link, before the first write", async () => {
      link(victim, "w2agent-output", file);
      const { code, stderr } = await run(args());
      expectNothingOutside();
      expect(code).toBe(1);
      expect(stderr).toContain(file);
      expect(stderr).toMatch(/symbolic link/);
      expect(readdirSync(out())).toEqual([file.split("/")[0]]);
      expect(readdirSync(dirname(out(file)))).toHaveLength(1);
    });

    it("refuses a dangling link", async () => {
      link(join(root, "missing"), "w2agent-output", file);
      const { code } = await run(args());
      expectNothingOutside();
      expect(code).toBe(1);
    });

    it("refuses a folder that is a link to another place", async () => {
      link(outside, "w2agent-output", folder);
      const { code } = await run(args());
      expectNothingOutside();
      expect(code).toBe(1);
      expect(readdirSync(out())).toEqual([folder]);
    });

    it.each([
      ["by default", []],
      ["by name", ["-o", "w2agent-output/"]],
    ])("refuses the default folder as a link out of the project, %s", async (_, output) => {
      link(outside, "w2agent-output");
      const { code, stderr } = await run([...args(), ...output]);
      expectNothingOutside();
      expect(code).toBe(1);
      expect(stderr).toContain("w2agent-output");
    });

    it("writes through another output folder of the user that is a link", async () => {
      const chosen = join(root, "chosen");
      symlinkSync(outside, chosen);
      const { code } = await run([...args(), "-o", chosen]);
      expect(code).toBe(0);
      expect(statSync(join(outside, file)).isFile()).toBe(true);
    });

    it("replaces the files of an earlier run and keeps their mode", async () => {
      expect((await run(args())).code).toBe(0);
      const first = readFileSync(out(file), "utf-8");
      const names = readdirSync(out(), { recursive: true });
      writeFileSync(out(file), "old");
      chmodSync(out(file), 0o750);
      expect((await run(args())).code).toBe(0);
      expect(readFileSync(out(file), "utf-8").length).toBe(first.length);
      if (process.platform !== "win32") expect(statSync(out(file)).mode & 0o777).toBe(0o750);
      expect(readdirSync(out(), { recursive: true })).toEqual(names);
    });
  },
);

describe.skipIf(!existsSync(cliEntry))("other writes and links", () => {
  it("integrate --json reports a refused link as an error envelope", async () => {
    link(victim, "w2agent-output", "llms-full.txt");
    const args = ["integrate", url, "-m", "1", "--platform", "nextjs", "--json"];
    const { code, stdout } = await run(args);
    expectNothingOutside();
    expect(code).toBe(1);
    const { ok, error } = JSON.parse(stdout);
    expect(ok).toBe(false);
    expect(error.reason).toBe("unknown_failure");
    expect(error.message).toContain("llms-full.txt");
  });

  it("generate leaves the git config alone when robots.txt is a link to it", async () => {
    const config = join(project, ".git", "config");
    mkdirSync(dirname(config));
    writeFileSync(config, ORIGINAL);
    link("../.git/config", "w2agent-output", "robots.txt");
    const { code } = await run(["generate", url, "-m", "1"]);
    expect(readFileSync(config, "utf-8")).toBe(ORIGINAL);
    expect(code).toBe(1);
  });

  it("allows links that stay in the output folder and in the project", async () => {
    mkdirSync(join(project, "build", "pages"), { recursive: true });
    link("build", "w2agent-output");
    link("pages", "build", "markdown");
    expect((await run(["generate", url, "-m", "1"])).code).toBe(0);
    expect(readdirSync(join(project, "build", "pages"))).toHaveLength(1);
  });

  it("audit --output refuses a link", async () => {
    link(victim, "report.json");
    const args = ["audit", url, "-d", "1", "--json", "--output", "report.json"];
    const { code, stdout } = await run(args);
    expectNothingOutside();
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.message).toMatch(/report\.json.*symbolic link/);
  });

  it("audit --output replaces an earlier report and leaves no other file", async () => {
    writeFileSync(join(project, "report.json"), "old");
    const args = ["audit", url, "-d", "1", "-f", "json", "--output", "report.json"];
    expect((await run(args)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(project, "report.json"), "utf-8")).url).toContain(url);
    expect(readdirSync(project)).toEqual(["report.json"]);
  });
});

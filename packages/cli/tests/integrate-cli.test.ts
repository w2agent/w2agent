import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { npxCommand } from "../src/agent/output.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "index.js");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], cwd: string): Promise<Run> {
  const home = mkdtempSync(join(tmpdir(), "w2agent-integrate-home-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of ["AI_AGENT", "CLAUDECODE", "CODEX_CI"]) delete env[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function tmp(label: string): string {
  return mkdtempSync(join(tmpdir(), `w2agent-integrate-${label}-`));
}

function treeHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        h.update(`dir:${p}\n`);
        walk(p);
      } else {
        h.update(`file:${p}\n`);
        h.update(readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest("hex");
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

function projectDir(): string {
  const dir = tmp("project");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "site", version: "1.0.0", dependencies: { next: "15" } }),
  );
  mkdirSync(join(dir, "app"));
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "public", "llms.txt"), "stale");
  return dir;
}

describe("built CLI: integrate agent mode", () => {
  let nextSite: Server;
  let plainSite: Server;
  let nextOrigin: string;
  let plainOrigin: string;
  let nextRequests = 0;

  beforeAll(async () => {
    nextSite = createServer((req, res) => {
      nextRequests++;
      res.setHeader("content-type", "text/html");
      if (req.url === "/robots.txt" || req.url?.startsWith("/.well-known")) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.end(
        `<html><head><title>Acme</title><meta name="description" content="Acme widgets"></head><body>
<script id="__NEXT_DATA__" type="application/json">{}</script>
<script src="/_next/static/chunks/main.js"></script>
<h1>Acme widgets</h1><p>We sell widgets.</p><a href="/about">About</a></body></html>`,
      );
    });
    plainSite = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html><head><title>Plain</title></head><body><h1>Plain page</h1></body></html>");
    });
    await Promise.all([
      new Promise<void>((r) => nextSite.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => plainSite.listen(0, "127.0.0.1", r)),
    ]);
    nextOrigin = `http://127.0.0.1:${(nextSite.address() as { port: number }).port}`;
    plainOrigin = `http://127.0.0.1:${(plainSite.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((r) => nextSite.close(() => r())),
      new Promise<void>((r) => plainSite.close(() => r())),
    ]);
  });

  it("--dry-run --json prints one planned document and writes nothing", async () => {
    const project = projectDir();
    const cwd = tmp("cwd");
    const before = treeHash(project);
    const r = await run(
      ["integrate", nextOrigin, "--dry-run", "--json", "--project-dir", project],
      cwd,
    );
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.outcome).toBe("planned");
    expect(doc.platform).toBe("nextjs");
    expect(doc.changes.length).toBeGreaterThan(0);
    for (const c of doc.changes) {
      expect(["create", "skip", "manual"]).toContain(c.action);
      expect(typeof c.reason).toBe("string");
      expect(c.path.startsWith("/")).toBe(false);
    }
    expect(doc.changes.some((c: { action: string }) => c.action === "create")).toBe(true);
    expect(doc.changes).toContainEqual(
      expect.objectContaining({ action: "manual", path: "public/llms.txt" }),
    );
    expect(doc.next).toHaveLength(1);
    expect(doc.next[0]).toContain("--install");
    expect(doc.next[0]).not.toContain("--dry-run");
    expect(doc.next[0]).toContain("--json");
    expect(treeHash(project)).toBe(before);
    expect(existsSync(join(cwd, "w2agent-output"))).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("seeds the home markdown when --platform forces Next.js on an undetected site", async () => {
    const project = projectDir();
    const r = await run(
      [
        "integrate",
        plainOrigin,
        "--dry-run",
        "--platform",
        "nextjs",
        "--json",
        "--project-dir",
        project,
      ],
      tmp("cwd"),
    );
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.changes).toContainEqual(
      expect.objectContaining({ action: "create", path: ".w2agent/index.md" }),
    );
  });

  it("seeds the home markdown for a start page under a base path", async () => {
    const project = projectDir();
    const r = await run(
      ["integrate", `${nextOrigin}/docs`, "--dry-run", "--json", "--project-dir", project],
      tmp("cwd"),
    );
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.changes).toContainEqual(
      expect.objectContaining({ action: "create", path: ".w2agent/index.md" }),
    );
  });

  it("--dry-run without --install writes nothing in human mode either", async () => {
    const project = projectDir();
    const cwd = tmp("cwd");
    const before = treeHash(project);
    const r = await run(["integrate", nextOrigin, "--dry-run", "--project-dir", project], cwd);
    expect(r.code).toBe(0);
    expect(treeHash(project)).toBe(before);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("--site-url: dry run plans content with the production origin only; install writes it", async () => {
    const project = projectDir();
    const cwd = tmp("cwd");
    const common = ["--site-url", "https://acme.example", "--json", "--project-dir", project];
    const dry = await run(["integrate", nextOrigin, "--dry-run", ...common], cwd);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout).outcome).toBe("planned");
    expect(readFileSync(join(project, "public", "llms.txt"), "utf-8")).toBe("stale");

    const r = await run(["integrate", nextOrigin, "--install", ...common], cwd);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.outcome).toBe("installed");
    expect(doc.next).toEqual([["w2agent", "audit", nextOrigin, "--json"]]);
    const installed = files(project).filter((p) => !p.endsWith("package.json"));
    expect(installed.length).toBeGreaterThan(0);
    const host = nextOrigin.replace("http://", "");
    let mentionsSite = false;
    for (const p of installed) {
      const text = readFileSync(p, "utf-8");
      expect(text, p).not.toContain(host);
      if (text.includes("acme.example")) mentionsSite = true;
    }
    expect(mentionsSite).toBe(true);
    expect(doc.warnings).toEqual([expect.stringContaining("public/llms.txt")]);
  });

  it("default output-dir mode with --json lists the files and respects --site-url", async () => {
    const cwd = tmp("cwd");
    const out = join(tmp("out"), "gen");
    const r = await run(
      ["integrate", nextOrigin, "--json", "--output", out, "--site-url", "https://acme.example"],
      cwd,
    );
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.outcome).toBe("generated");
    expect(doc.platform).toBe("nextjs");
    expect(doc.outputDir).toBe(out);
    expect(doc.files.length).toBeGreaterThan(0);
    for (const f of doc.files) {
      expect(existsSync(join(out, f))).toBe(true);
      expect(readFileSync(join(out, f), "utf-8")).not.toContain(nextOrigin.replace("http://", ""));
    }
    expect(doc.next[0]).toContain("--dry-run");
  });

  it("no platform detected under --json: envelope, exit 1, nothing written even with an output dir", async () => {
    const cwd = tmp("cwd");
    const out = join(tmp("out"), "gen");
    const r = await run(["integrate", plainOrigin, "--json", "--output", out], cwd);
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.error.reason).toBe("no_platform_detected");
    expect(doc.error.userActionRequired).toBe(true);
    expect(doc.error.next.map((n: string[]) => n.at(-1)).sort()).toEqual(
      ["astro", "docusaurus", "nextjs", "nuxt", "shopify", "wordpress"].sort(),
    );
    for (const n of doc.error.next) expect(n.slice(-2, -1)).toEqual(["--platform"]);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("no platform detected with --dry-run in human mode writes nothing", async () => {
    const cwd = tmp("cwd");
    const out = join(tmp("out"), "gen");
    const r = await run(["integrate", plainOrigin, "--dry-run", "--output", out], cwd);
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("no platform detected in human mode writes core files and exits 0", async () => {
    const out = join(tmp("out"), "gen");
    const r = await run(["integrate", plainOrigin, "--output", out], tmp("cwd"));
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("exit code is 1");
    expect(existsSync(join(out, "llms.txt"))).toBe(true);
  });

  it("flags go before a -- terminator in dry-run and no-platform next", async () => {
    const project = projectDir();
    const dry = await run(
      ["integrate", "--dry-run", "--json", "--project-dir", project, "--", nextOrigin],
      tmp("cwd"),
    );
    expect(dry.code).toBe(0);
    const next = JSON.parse(dry.stdout).next[0] as string[];
    expect(next.slice(-2)).toEqual(["--", nextOrigin]);
    expect(next).toContain("--install");
    expect(next.indexOf("--install")).toBeLessThan(next.indexOf("--"));

    const none = await run(["integrate", "--json", "--", plainOrigin], tmp("cwd"));
    expect(none.code).toBe(1);
    for (const n of JSON.parse(none.stdout).error.next as string[][]) {
      expect(n.slice(-2)).toEqual(["--", plainOrigin]);
      expect(n[n.length - 4]).toBe("--platform");
    }
  });

  it("the dry-run next applies, and the install next re-audits the crawl URL with --timeout/--allow-host", async () => {
    const project = projectDir();
    const dry = await run(
      [
        "integrate",
        nextOrigin,
        "--dry-run",
        "--json",
        "--project-dir",
        project,
        "--timeout",
        "8000",
        "--allow-host",
        "cdn.example",
        "--site-url",
        "https://acme.example",
      ],
      tmp("cwd"),
    );
    const apply = JSON.parse(dry.stdout).next[0] as string[];
    expect(apply[0]).toBe("w2agent");
    const installed = await run(apply.slice(1), tmp("cwd"));
    expect(installed.code).toBe(0);
    const doc = JSON.parse(installed.stdout);
    expect(doc.outcome).toBe("installed");
    expect(doc.next).toEqual([
      [
        "w2agent",
        "audit",
        nextOrigin,
        "--json",
        "--timeout",
        "8000",
        "--allow-host",
        "cdn.example",
      ],
    ]);
    const audit = await run(doc.next[0].slice(1), tmp("cwd"));
    expect(audit.code).toBe(0);
    expect(() => JSON.parse(audit.stdout)).not.toThrow();
  }, 120_000);

  it("a forced platform with no readable pages still scaffolds, with a warning, in both modes", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as { port: number }).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const origin = `http://127.0.0.1:${port}`;
    const project = projectDir();
    const j = await run(
      [
        "integrate",
        origin,
        "--dry-run",
        "--platform",
        "nextjs",
        "--json",
        "--project-dir",
        project,
        "--timeout",
        "3000",
      ],
      tmp("cwd"),
    );
    expect(j.code).toBe(0);
    const doc = JSON.parse(j.stdout);
    expect(doc.outcome).toBe("planned");
    expect(doc.warnings.join("\n")).toContain("No readable pages");
    const h = await run(
      [
        "integrate",
        origin,
        "--dry-run",
        "--platform",
        "nextjs",
        "--project-dir",
        project,
        "--timeout",
        "3000",
      ],
      tmp("cwd"),
    );
    expect(h.code).toBe(0);
    expect(h.stderr).toContain("No readable pages");
    const withSite = await run(
      [
        "integrate",
        origin,
        "--dry-run",
        "--platform",
        "nextjs",
        "--site-url",
        "https://acme.example",
        "--project-dir",
        project,
        "--timeout",
        "3000",
      ],
      tmp("cwd"),
    );
    expect(withSite.code).toBe(0);
    expect(withSite.stderr.split("No readable pages").length - 1).toBe(1);
  });

  it("unknown platform: exit 2 invalid_argument before any request", async () => {
    const before = nextRequests;
    const r = await run(["integrate", nextOrigin, "--platform", "bogus", "--json"], tmp("cwd"));
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error.reason).toBe("invalid_argument");
    expect(nextRequests).toBe(before);
  });

  it.each([
    [["--max-pages", "0"], "invalid_argument"],
    [["--timeout", "abc"], "invalid_argument"],
    [["--site-url", "localhost:3000"], "invalid_url"],
    [["--site-url", "ftp://acme.example"], "invalid_url"],
  ])("usage error %j: exit 2 %s before any request", async (extra, reason) => {
    const before = nextRequests;
    const r = await run(["integrate", nextOrigin, "--json", ...extra], tmp("cwd"));
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error.reason).toBe(reason);
    expect(nextRequests).toBe(before);
  });

  it("invalid URL: exit 2 in both modes", async () => {
    const j = await run(["integrate", "not-a-url", "--json"], tmp("cwd"));
    expect(j.code).toBe(2);
    expect(JSON.parse(j.stdout).error.reason).toBe("invalid_url");
    const h = await run(["integrate", "not-a-url"], tmp("cwd"));
    expect(h.code).toBe(2);
    expect(h.stdout).toBe("");
    expect(h.stderr).toContain("Invalid URL");
  });

  it("--install into a missing project dir: not_a_project exit 1 before any request", async () => {
    const before = nextRequests;
    const missing = join(tmp("gone"), "nope");
    const r = await run(
      ["integrate", nextOrigin, "--install", "--json", "--project-dir", missing],
      tmp("cwd"),
    );
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).error.reason).toBe("not_a_project");
    expect(existsSync(missing)).toBe(false);
    expect(nextRequests).toBe(before);
  });

  it("--install --json on a package.json without next: resolver refusal is a not_a_project envelope, exit 1", async () => {
    const dir = tmp("nonnext");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x" }));
    const r = await run(
      [
        "integrate",
        nextOrigin,
        "--platform",
        "nextjs",
        "--install",
        "--json",
        "--project-dir",
        dir,
      ],
      tmp("cwd"),
    );
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.error.reason).toBe("not_a_project");
    expect(doc.error.message).toContain("is not a Next.js project");
    expect(readdirSync(dir)).toEqual(["package.json"]);

    const dry = await run(
      [
        "integrate",
        nextOrigin,
        "--platform",
        "nextjs",
        "--dry-run",
        "--json",
        "--project-dir",
        dir,
      ],
      tmp("cwd"),
    );
    expect(dry.code).toBe(1);
    expect(JSON.parse(dry.stdout).error.reason).toBe("not_a_project");
    expect(readdirSync(dir)).toEqual(["package.json"]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "--install --json with a failed write is an error envelope, exit 1",
    async () => {
      const project = projectDir();
      chmodSync(join(project, "app"), 0o500);
      try {
        const r = await run(
          ["integrate", nextOrigin, "--install", "--json", "--project-dir", project],
          tmp("cwd"),
        );
        expect(r.code).toBe(1);
        const doc = JSON.parse(r.stdout);
        expect(doc.ok).toBe(false);
        expect(doc.error.reason).toBe("unknown_failure");
        expect(doc.error.message).toContain("could not be written");
        expect(doc.error.message).toContain("Installed:");
        expect(doc.error.message).not.toContain("Nothing was installed");
        const created = doc.error.changes
          .filter((c: { action: string }) => c.action === "create")
          .map((c: { path: string }) => c.path);
        expect(created).toContain("w2agent-build.mjs");
        expect(existsSync(join(project, "w2agent-build.mjs"))).toBe(true);
        expect(
          doc.error.changes.some(
            (c: { action: string; path: string }) =>
              c.action === "skip" && c.path.startsWith("app/"),
          ),
        ).toBe(true);
        expect(doc.error.postInstallSteps.join("\n")).toContain("prebuild");
      } finally {
        chmodSync(join(project, "app"), 0o700);
      }
    },
  );

  it("detected JS platform with no package.json: not_a_project exit 1, nothing written", async () => {
    const empty = tmp("empty");
    const r = await run(
      ["integrate", nextOrigin, "--dry-run", "--json", "--project-dir", empty],
      tmp("cwd"),
    );
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).error.reason).toBe("not_a_project");
    expect(readdirSync(empty)).toEqual([]);
    const forced = await run(
      [
        "integrate",
        nextOrigin,
        "--install",
        "--platform",
        "nextjs",
        "--json",
        "--project-dir",
        empty,
      ],
      tmp("cwd"),
    );
    expect(forced.code).toBe(1);
    expect(JSON.parse(forced.stdout).error.reason).toBe("not_a_project");
    expect(readdirSync(empty)).toEqual([]);
  });

  it.each([
    ["dead port", "dead", "unreachable"],
    ["HTTP 500 homepage", "status500", "unknown_failure"],
    ["401 with www-authenticate", "status401", "auth_gated"],
  ])("empty crawl (%s): classified failure, exit 1, nothing written, in both modes", async (_n, which, reason) => {
    let origin: string;
    let closer: Server | undefined;
    if (which === "dead") {
      const dead = createServer();
      await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
      const port = (dead.address() as { port: number }).port;
      await new Promise<void>((r) => dead.close(() => r()));
      origin = `http://127.0.0.1:${port}`;
    } else {
      closer = createServer((_req, res) => {
        res.statusCode = which === "status500" ? 500 : 401;
        if (which === "status401") res.setHeader("www-authenticate", 'Basic realm="x"');
        res.end("nope");
      });
      await new Promise<void>((r) => closer?.listen(0, "127.0.0.1", r));
      origin = `http://127.0.0.1:${(closer.address() as { port: number }).port}`;
    }
    try {
      for (const mode of [["--json"], []]) {
        const cwd = tmp("cwd");
        const project = projectDir();
        const before = treeHash(project);
        const r = await run(
          [
            "integrate",
            origin,
            "--install",
            "--project-dir",
            project,
            "--timeout",
            "3000",
            ...mode,
          ],
          cwd,
        );
        expect(r.code).toBe(1);
        expect(readdirSync(cwd)).toEqual([]);
        expect(treeHash(project)).toBe(before);
        if (mode.length > 0) {
          const doc = JSON.parse(r.stdout);
          expect(doc.ok).toBe(false);
          expect(doc.error.reason).toBe(reason);
        } else {
          expect(r.stdout).toBe("");
          expect(r.stderr.length).toBeGreaterThan(0);
        }
      }
    } finally {
      if (closer) await new Promise<void>((r) => closer?.close(() => r()));
    }
  });

  it("an empty --platform value is a usage error before any request", async () => {
    const before = nextRequests;
    const r = await run(["integrate", nextOrigin, "--platform=", "--json"], tmp("cwd"));
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error.reason).toBe("invalid_argument");
    expect(nextRequests).toBe(before);
  });

  it("--site-url with credentials is rejected without echoing them", async () => {
    const before = nextRequests;
    const r = await run(
      ["integrate", nextOrigin, "--site-url", "https://user:hunter2@acme.example", "--json"],
      tmp("cwd"),
    );
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error.reason).toBe("invalid_url");
    expect(r.stdout).not.toContain("hunter2");
    expect(nextRequests).toBe(before);
  });

  it("a page with no title leaves no crawl hostname in installed files", async () => {
    const bare = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url !== "/") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.end(
        '<html><body><script id="__NEXT_DATA__" type="application/json">{}</script><p>We sell widgets.</p></body></html>',
      );
    });
    await new Promise<void>((r) => bare.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(bare.address() as { port: number }).port}`;
    try {
      const project = projectDir();
      const r = await run(
        [
          "integrate",
          origin,
          "--install",
          "--json",
          "--site-url",
          "https://acme.example",
          "--project-dir",
          project,
        ],
        tmp("cwd"),
      );
      expect(r.code).toBe(0);
      const doc = JSON.parse(r.stdout);
      expect(doc.outcome).toBe("installed");
      expect(doc.warnings).toEqual([expect.stringContaining("public/llms.txt")]);
      let sawHeading = false;
      for (const p of files(project).filter((f) => !f.endsWith("package.json"))) {
        const text = readFileSync(p, "utf-8");
        expect(text, p).not.toContain("127.0.0.1");
        if (/^# acme\.example$/m.test(text)) sawHeading = true;
      }
      expect(sawHeading).toBe(true);
    } finally {
      await new Promise<void>((r) => bare.close(() => r()));
    }
  });

  it("the printed tip installs when pasted, with a forced platform on an undetected site", async () => {
    const project = projectDir();
    const out = join(tmp("out"), "gen dir");
    const first = await run(
      ["integrate", plainOrigin, "--platform", "nextjs", "--output", out],
      project,
    );
    const tip = first.stdout.match(/npx w2agent (integrate .*--install)/)?.[1];
    expect(tip).toBe(`integrate ${plainOrigin} --platform nextjs --install`);
    const second = await run((tip as string).split(" "), project);
    expect(second.code).toBe(0);
    expect(existsSync(join(project, "w2agent-build.mjs"))).toBe(true);
  });

  it("the printed tip replaces a URL that a shell would split", async () => {
    const r = await run(
      ["integrate", `${nextOrigin}/?a=1&b=2`, "--output", join(tmp("out"), "gen")],
      tmp("cwd"),
    );
    expect(r.stdout).toContain("npx w2agent integrate https://your-site.example --install");
  });

  it("the printed tip hides URL credentials", async () => {
    const r = await run(
      [
        "integrate",
        nextOrigin,
        "--allow-host",
        "https://user:canary@localhost/a2a",
        "--output",
        join(tmp("out"), "gen"),
      ],
      tmp("cwd"),
    );
    expect(r.stdout).toContain("--allow-host your-site.example --install");
    expect(r.stdout).not.toContain("canary");
  });

  it("printed commands hold nothing that a shell acts on", () => {
    const hosts = [
      "a&calc&b.test",
      "a'b.test",
      "a$(id).test",
      "a`id`.test",
      "a;id.test",
      "a(b).test",
    ];
    const values = [
      ...hosts,
      "a%PATH%",
      "=dir",
      "a b",
      'a"b',
      "a|b",
      "a\nb",
      "",
      "~",
      "*",
      "!x",
      "@x",
    ];
    for (const value of values) {
      for (const argv of [
        [value],
        [`https://${value}`],
        ["a.test", "--site-url", value],
        ["a.test", `--site-url=${value}`],
        ["a.test", "--mcp-endpoint", `https://${value}/mcp`],
        ["a.test", "--allow-host", value],
        ["a.test", "--output", value],
        ["a.test", `--output=${value}`],
        ["a.test", `-o${value}`],
        ["a.test", "--sections", value],
        ["a.test", "--api-key", value],
        ["a.test", "--", value],
        ["a.test", `--${value}`],
      ]) {
        const command = npxCommand(["w2agent", "integrate", ...argv]);
        expect(command, JSON.stringify(argv)).toMatch(
          /^npx w2agent integrate( [\w./:+-][\w./:=,+-]*)+$/,
        );
      }
    }
  });

  it("printed commands keep ordinary arguments", () => {
    const argv =
      "a.test:8080 --output ./out/my-dir --format=llms-txt,full --site-url https://b.test/x";
    expect(npxCommand(["w2agent", "integrate", ...argv.split(" "), "--install"])).toBe(
      `npx w2agent integrate https://${argv} --install`,
    );
    expect(npxCommand(["w2agent", "integrate", "a.test", "-o", "C:\\sites\\one"])).toBe(
      "npx w2agent integrate https://a.test -o C:/sites/one",
    );
    expect(npxCommand(["w2agent", "integrate", "https://x.example/@me", "-o", "my dir"])).toBe(
      "npx w2agent integrate https://your-site.example -o ./your-folder",
    );
  });

  it("the human tip keeps --site-url", async () => {
    const out = join(tmp("out"), "gen");
    const r = await run(
      ["integrate", nextOrigin, "--output", out, "--site-url", "https://acme.example"],
      tmp("cwd"),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--site-url https://acme.example --install");
  });
});

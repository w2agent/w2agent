import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { outputProblems } from "../../../scripts/recommended-installs.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const exec = promisify(execFile);

const PROJECTS: Record<string, Record<string, string>> = {
  wordpress: {},
  shopify: {},
  nextjs: {
    "package.json": '{"dependencies":{"next":"15.0.0"}}',
    "app/page.tsx": "export default function Page() { return null; }",
  },
  astro: {
    "package.json": '{"dependencies":{"astro":"5.0.0"}}',
    "astro.config.mjs": "export default {};",
  },
  nuxt: {
    "package.json": '{"dependencies":{"nuxt":"3.15.0"}}',
    "nuxt.config.ts": "export default defineNuxtConfig({});",
  },
  docusaurus: {
    "package.json": '{"dependencies":{"@docusaurus/core":"3.0.0"}}',
    "docusaurus.config.js": "module.exports = {};",
  },
};

let server: Server;
let origin: string;
const home = mkdtempSync(join(tmpdir(), "w2agent-recommend-cli-"));

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      '<html><head><title>Fixture</title><meta name="description" content="A fixture site"></head><body><main><h1>Fixture</h1><p>Enough text to count as a readable page for the crawler.</p></main></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function cli(args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    W2AGENT_API_URL: "http://127.0.0.1:1",
  };
  for (const name of ["AI_AGENT", "CLAUDECODE", "CODEX_CI"]) delete env[name];
  const { stdout, stderr } = await exec(process.execPath, [CLI, ...args], {
    cwd: home,
    env,
    timeout: 90_000,
  });
  return `${stdout}\n${stderr}`;
}

describe("integrate output recommends only published packages", () => {
  it.each(Object.keys(PROJECTS))("%s", { timeout: 120_000 }, async (platform) => {
    const project = join(home, `${platform}-project`);
    mkdirSync(project, { recursive: true });
    for (const [name, content] of Object.entries(PROJECTS[platform] ?? {})) {
      mkdirSync(dirname(join(project, name)), { recursive: true });
      writeFileSync(join(project, name), content, "utf-8");
    }
    const base = ["integrate", origin, "--platform", platform];
    const printed = await cli([...base, "--output", join(home, `${platform}-out`)]);
    expect(printed).toContain("Integration files:");
    const installed = await cli([...base, "--install", "--project-dir", project]);

    const written = readdirSync(join(home, `${platform}-out`), {
      recursive: true,
      encoding: "utf-8",
    })
      // Next.js has route directories named index.md.
      .filter((name) => /(INSTALL\.md|\.mjs)$/.test(name))
      .map((name) => readFileSync(join(home, `${platform}-out`, name), "utf-8"));
    expect([printed, installed, ...written].flatMap((t) => outputProblems(t))).toEqual([]);
    // Positive control: the next steps of these platforms carry the CLI install advice.
    if (["nextjs", "astro", "nuxt"].includes(platform)) {
      expect(installed).toContain("npm install -D w2agent");
    }
  });

  it("help and schema text", async () => {
    const texts = [await cli(["schema"]), await cli(["integrate", "--help"])];
    expect(texts.flatMap((t) => outputProblems(t))).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  installProblems,
  outputProblems,
  publishedPackages,
} from "../../../scripts/recommended-installs.mjs";
import type { GenerateContext, GeneratedFile } from "../src/generate/types.js";
import { allAdapters } from "../src/index.js";
import { executeInstallPlan, formatInstallSummary } from "../src/install/executor.js";
import { planInstall } from "../src/install/planner.js";

// Minimal projects that each adapter accepts, so that resolveInstall yields its next steps.
const PROJECTS: Record<string, Record<string, string>> = {
  nextjs: {
    "package.json": '{"dependencies":{"next":"15.0.0"}}',
    "tsconfig.json": "{}",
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

const coreFile = (filename: string, content: string): GeneratedFile => ({
  filename,
  content,
  size: content.length,
});

const CORE_FILES = [
  coreFile("llms.txt", "# Site\n"),
  coreFile("llms-full.txt", "# Site\n"),
  coreFile("robots.txt", "User-agent: *\nAllow: /\n"),
  coreFile(".well-known/agent-card.json", '{"name":"Site"}'),
  coreFile("webmcp.js", "// tools\n"),
];

const CONTEXT: GenerateContext = {
  pages: [],
  rawPages: [],
  metadata: { title: "Site", description: "A site" },
  baseUrl: "https://example.com",
};

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(id: string): string {
  const dir = mkdtempSync(join(tmpdir(), `w2agent-recommend-${id}-`));
  dirs.push(dir);
  for (const [name, content] of Object.entries(PROJECTS[id] ?? {})) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, "utf-8");
  }
  return dir;
}

describe("recommended installs", () => {
  const published = publishedPackages();

  it("reads the published set from the publish workflow", () => {
    expect([...published].sort()).toEqual(["@w2agent/core", "w2agent"]);
    const commented = "  cd packages/core && pnpm pack\n  # cd ../astro && pnpm pack\n";
    expect([...publishedPackages(commented)]).toEqual(["@w2agent/core"]);
  });

  it("flags unpublished targets and accepts published ones", () => {
    for (const bad of [
      "npm install @w2agent/astro",
      "`pnpm add -D @w2agent/nuxt@0.1.0`.",
      "npx astro add @w2agent/astro",
      "npx nuxi module add @w2agent/nuxt",
      "yarn add w2agent @w2agent/docusaurus",
      "run npm install -D <path-to-w2agent>/packages/cli) ",
      "npx astro@latest add @w2agent/astro",
      "bun install @w2agent/nuxt",
      "pnpm --filter web add @w2agent/astro",
      "npm --prefix site install @w2agent/docusaurus",
      "npx @w2agent/astro",
      "pnpm dlx @w2agent/nuxt",
    ]) {
      expect(installProblems(bad), bad).not.toEqual([]);
    }
    for (const fine of [
      "npm install -D w2agent@0.1.0 && npm i @w2agent/core.",
      "pnpm --filter @w2agent/astro build",
      "pnpm --filter @w2agent/core add zod",
      "npx --no -- w2agent generate https://example.com",
      "npx w2agent@0.1.0 audit https://example.com",
      "npm install ./vendor/w2agent-astro-0.1.0.tgz",
    ]) {
      expect(installProblems(fine), fine).toEqual([]);
    }
    expect(outputProblems('(it is not published on " +\n    "npm yet)')).not.toEqual([]);
    expect(outputProblems(" * It is not published on npm\n * yet")).not.toEqual([]);
    expect(outputProblems("modules: ['@w2agent/nuxt']")).not.toEqual([]);
  });

  it.each(
    allAdapters().map((a) => [a.id, a] as const),
  )("%s output recommends only published packages", (id, adapter) => {
    const files = adapter.generateIntegration(CONTEXT, CORE_FILES);
    const dir = project(id);
    const plan = planInstall(adapter, [...CORE_FILES, ...files], dir);
    const summary = formatInstallSummary(
      plan,
      executeInstallPlan(plan, dir),
      dir,
      CONTEXT.baseUrl,
      adapter.name,
    );
    const text = [
      ...files.map((f) => f.content),
      ...plan.postInstallSteps,
      ...plan.warnings,
      summary,
    ];
    expect(text.flatMap((t) => outputProblems(t, published))).toEqual([]);

    if (id in PROJECTS) {
      // Positive control: the CLI install advice is there to be scanned.
      expect(files.map((f) => f.content).join("\n")).toContain("npm install -D w2agent");
    }
    if (id === "nextjs" || id === "nuxt" || id === "astro") {
      expect(plan.postInstallSteps.join("\n")).toContain("npm install -D w2agent");
    }
  });
});

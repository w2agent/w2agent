import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { PlatformAdapter, PlatformId } from "../adapters/types.js";
import type { GeneratedFile } from "../generate/types.js";
import { guardInstallActions } from "./guard.js";
import { readProjectFile } from "./project-file.js";
import type { InstallAction, InstallPlan } from "./types.js";

const SKIP_ON_INSTALL = ["INSTALL.md"];

const OWN_ROBOTS_PLATFORMS = new Set<PlatformId>(["wordpress", "shopify"]);

const MERGE_FILES = ["middleware.ts"];

const CONFIG_FILE = /^(?:next|nuxt|astro|docusaurus)\.config\.\w+$|^package\.json$/;

/** The plan depends on these files, so it can be wrong when one of them is not read. */
function unreadConfigWarnings(projectDir: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(projectDir);
  } catch {}
  return names
    .filter((name) => CONFIG_FILE.test(name) && readProjectFile(projectDir, name) === null)
    .map(
      (name) =>
        `Could not read ${name} (only a regular file of at most 1 MB inside the project is read). The plan uses default settings, so check where the files go.`,
    );
}

export function planInstall(
  adapter: PlatformAdapter,
  generatedFiles: GeneratedFile[],
  projectDir: string,
): InstallPlan {
  // Custom resolver if the adapter has one, otherwise the fallback plan
  const plan = adapter.resolveInstall
    ? adapter.resolveInstall(generatedFiles, projectDir)
    : planInstallFallback(adapter.id, generatedFiles, projectDir);

  const guarded = guardInstallActions(plan.actions, projectDir);
  const actions = guarded.actions;
  if (
    actions.length > 0 &&
    generatedFiles.some((f) => f.filename === "robots.txt") &&
    !OWN_ROBOTS_PLATFORMS.has(adapter.id) &&
    !actions.some((a) => (a.dest.split("/").pop() ?? "").startsWith("robots."))
  ) {
    actions.push({
      type: "manual",
      dest: "robots.txt",
      reason:
        "AI-crawler rules were generated but not installed. Review them and merge them into your site's robots.txt; `npx w2agent integrate <url> --output <dir>` writes the generated file.",
    });
  }
  return {
    ...plan,
    actions,
    warnings: [...unreadConfigWarnings(projectDir), ...plan.warnings, ...guarded.warnings],
  };
}

function planInstallFallback(
  platformId: PlatformId,
  generatedFiles: GeneratedFile[],
  projectDir: string,
): InstallPlan {
  const prefix = `${platformId}/`;
  const platformFiles = generatedFiles.filter((f) => f.filename.startsWith(prefix));
  const actions: InstallAction[] = [];
  const warnings: string[] = [];
  const postInstallSteps: string[] = [];

  // Check if platform has route handlers (e.g., Next.js app/llms.txt/route.ts)
  const hasRouteHandlers = platformFiles.some(
    (f) => f.filename.includes("/app/llms.txt/") || f.filename.includes("/app/llms-full.txt/"),
  );

  // Seed files (core llms.txt / llms-full.txt) go to public/ if no route handlers
  if (!hasRouteHandlers) {
    const seedFiles = generatedFiles.filter(
      (f) => f.filename === "llms.txt" || f.filename === "llms-full.txt",
    );
    for (const file of seedFiles) {
      actions.push({
        type: "write",
        dest: `public/${file.filename}`,
        content: file.content,
      });
    }
  }

  for (const file of platformFiles) {
    const relPath = file.filename.slice(prefix.length);
    const baseName = relPath.split("/").pop() || relPath;

    if (SKIP_ON_INSTALL.includes(baseName)) {
      continue;
    }

    const destPath = resolve(projectDir, relPath);

    if (MERGE_FILES.includes(baseName) && existsSync(destPath)) {
      const existing = readProjectFile(projectDir, relPath) ?? "";
      if (existing.includes("w2agent") || existing.includes("llms.txt")) {
        actions.push({
          type: "skip",
          dest: relPath,
          reason: "already has w2agent integration",
        });
        continue;
      }
      const mergedName = relPath.replace(/\.ts$/, ".w2agent.ts");
      actions.push({
        type: "write",
        dest: mergedName,
        content: file.content,
      });
      warnings.push(
        `Existing ${baseName} found — saved as ${baseName.replace(/\.ts$/, ".w2agent.ts")}. Merge manually.`,
      );
      continue;
    }

    actions.push({
      type: "write",
      dest: relPath,
      content: file.content,
    });
  }

  return { platform: platformId, actions, warnings, postInstallSteps };
}

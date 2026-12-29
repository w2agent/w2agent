import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type AuditOptions,
  classifyHomepage,
  DEFAULT_GENERATE_OPTIONS,
  executeInstallPlan,
  fetchPage,
  formatInstallSummary,
  getAdapter,
  type InstallPlan,
  type PlatformId,
  planInstall,
  runGenerate,
  withGuard,
} from "@w2agent/core";
import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import {
  currentArgv,
  enterJsonMode,
  failWith,
  insertFlags,
  type JsonMode,
  jsonRequested,
  npxCommand,
  REASONS,
  type Reason,
  reasonOfError,
  sanitizeNext,
} from "../agent/output.js";
import { normalizeSiteUrl } from "../agent/url-credentials.js";
import { plainData, plainText } from "../output/terminal.js";
import { DEFAULT_OUTPUT_DIR, writeOutputFiles } from "../output-files.js";
import { publicSiteGuard } from "../target-guard.js";
import { isPlausibleUrl, parsePositiveInt } from "./audit.js";
import {
  applyArgv,
  dryRunArgv,
  JS_PLATFORMS,
  mapPlanChanges,
  rewriteOrigin,
  VALID_PLATFORMS,
} from "./integrate-support.js";
import { publishedUrlProblem } from "./url-option.js";

const PLATFORM_NAMES: Record<PlatformId, string> = {
  wordpress: "WordPress",
  nextjs: "Next.js",
  shopify: "Shopify",
  docusaurus: "Docusaurus",
  nuxt: "Nuxt",
  astro: "Astro",
};

function projectProblem(
  projectDir: string,
  platformId: PlatformId | undefined,
): string | undefined {
  if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) {
    return `Project directory does not exist: ${projectDir}`;
  }
  if (
    platformId &&
    JS_PLATFORMS.includes(platformId) &&
    !existsSync(join(projectDir, "package.json"))
  ) {
    return `No package.json in ${projectDir}; ${PLATFORM_NAMES[platformId]} needs a JavaScript project root. Pass --project-dir.`;
  }
  return undefined;
}

export function registerIntegrateCommand(program: Command): void {
  program
    .command("integrate")
    .description(
      "Generate platform-specific integration files (WordPress plugin, Next.js middleware, etc.)",
    )
    .argument("<url>", "URL to generate integration for")
    .option("-o, --output <dir>", "Output directory", DEFAULT_OUTPUT_DIR)
    .option(
      "-p, --platform <platform>",
      "Force platform: wordpress, nextjs, shopify, docusaurus, nuxt, astro",
    )
    .option("-m, --max-pages <number>", "Maximum pages to crawl", "100")
    .option("--timeout <ms>", "Request timeout in milliseconds", "10000")
    .option(
      "--a2a-endpoint <url>",
      "Your live A2A agent endpoint URL (no agent card is integrated without it)",
    )
    .option(
      "--allow-host <host>",
      "Allow a host on another origin for generated tools, or let the crawl reach one in a private network (repeatable)",
      (value: string, acc: string[] = []) => acc.concat(value),
      [] as string[],
    )
    .option("--install", "Install files directly into your project instead of an output directory")
    .option("--project-dir <dir>", "Project root for --install (default: current directory)", ".")
    .option("--dry-run", "Show what --install would do without writing files")
    .option(
      "--site-url <url>",
      "Production URL to put in generated content when crawling another origin (e.g. localhost)",
    )
    .option("--json", "Print one JSON document on stdout (the result, or an error envelope)")
    .action(async (url: string, opts, command: Command) => {
      const json: JsonMode | undefined = jsonRequested() ? enterJsonMode() : undefined;
      const argv = currentArgv();
      const fail = async (
        failure: Parameters<typeof failWith>[1],
        human: string = failure.message,
      ) => failWith(json, failure, argv, chalk.red(plainText(human)));

      url = normalizeSiteUrl(url);

      if (!isPlausibleUrl(url)) {
        await fail({
          reason: "invalid_url",
          message: `Invalid URL: "${url}". Please provide a full URL like https://example.com.`,
        });
        return;
      }

      if (opts.platform !== undefined && !VALID_PLATFORMS.includes(opts.platform as PlatformId)) {
        await fail({
          reason: "invalid_argument",
          message: `Unknown platform: ${opts.platform}. Valid options: ${VALID_PLATFORMS.join(", ")}`,
          next: [["w2agent", "schema"]],
        });
        return;
      }

      for (const [flag, value] of [
        ["max-pages", opts.maxPages],
        ["timeout", opts.timeout],
      ]) {
        if (parsePositiveInt(value) === undefined) {
          await fail({
            reason: "invalid_argument",
            message: `Invalid --${flag} "${value}". Use a positive integer.`,
            next: [["w2agent", "schema"]],
          });
          return;
        }
      }

      const urlProblem =
        publishedUrlProblem("--site-url", opts.siteUrl) ??
        publishedUrlProblem("--a2a-endpoint", opts.a2aEndpoint);
      if (urlProblem) {
        await fail({ reason: "invalid_url", message: urlProblem });
        return;
      }
      const siteOrigin = opts.siteUrl === undefined ? undefined : new URL(opts.siteUrl).origin;

      const planning = Boolean(opts.install || opts.dryRun);
      const projectDir = resolve(opts.projectDir);
      const forcedPlatform = opts.platform as PlatformId | undefined;
      if (planning) {
        const problem = projectProblem(projectDir, forcedPlatform);
        if (problem) {
          await fail({ reason: "not_a_project", message: problem });
          return;
        }
      }

      const allowedOffOriginHosts: string[] | undefined =
        Array.isArray(opts.allowHost) && opts.allowHost.length > 0 ? opts.allowHost : undefined;

      const timeout = parsePositiveInt(opts.timeout) as number;
      const isAllowedTarget = await publicSiteGuard(url, allowedOffOriginHosts);
      const spinner = json ? undefined : ora("Starting integration generation...").start();

      try {
        const result = await runGenerate(
          url,
          {
            maxPages: parsePositiveInt(opts.maxPages) as number,
            timeout,
            formats: ["llms-txt", "full", "robots-txt", "agent-card", "webmcp"],
            a2aEndpoint: opts.a2aEndpoint,
            ...(allowedOffOriginHosts ? { allowedOffOriginHosts } : {}),
            ...(isAllowedTarget ? { isAllowedTarget } : {}),
            ...(forcedPlatform ? { platform: forcedPlatform } : {}),
          },
          (status) => {
            if (spinner) spinner.text = plainText(status);
          },
        );

        spinner?.stop();

        const warnings: string[] = [];

        // The crawler reports an unusable site as zero pages rather than throwing.
        // With a forced platform the scaffolding is still useful, so go on and say why it is empty.
        if (result.pagesProcessed === 0) {
          const empty = await classifyEmptyCrawl(url, timeout, isAllowedTarget);
          if (!forcedPlatform) {
            await fail(empty);
            return;
          }
          const warning = `No readable pages were found at ${url}; generated files are scaffolding only. ${empty.message}`;
          warnings.push(warning);
          if (!json) console.error(chalk.yellow(`  ! ${plainText(warning)}`));
        }

        if (!opts.a2aEndpoint) {
          console.log(
            chalk.gray(
              "  - agent-card.json    skipped: pass --a2a-endpoint <url> only if this site runs an A2A agent",
            ),
          );
        }

        const platformId: PlatformId | undefined =
          forcedPlatform ?? (result.platform?.platform as PlatformId | undefined);

        if (!platformId) {
          if (json) {
            await fail({
              reason: "no_platform_detected",
              message: "Could not auto-detect the platform. Pass --platform.",
              next: VALID_PLATFORMS.map((id) => insertFlags(argv, ["--platform", id])),
            });
            return;
          }
          console.log("");
          console.log(chalk.yellow("  Could not auto-detect platform."));
          console.log("");
          console.log("  Specify manually with --platform:");
          for (const id of VALID_PLATFORMS) {
            console.log(`    ${chalk.cyan(npxCommand(insertFlags(argv, ["--platform", id])))}`);
          }
          console.log("");

          if (opts.install || opts.dryRun) {
            console.log(
              `  Nothing was written. Re-run with ${chalk.cyan("--platform <id> --install --project-dir <dir>")}.`,
            );
            process.exitCode = REASONS.no_platform_detected.exitCode;
            return;
          }

          const siteFiles = siteOrigin ? rewriteOrigin(result.files, url, siteOrigin) : undefined;
          writeOutputFiles(opts.output, siteFiles?.files ?? result.files);
          console.log(chalk.gray("  Core files were still generated in the output directory."));
          for (const w of siteFiles?.warnings ?? [])
            console.error(chalk.yellow(`  ! ${plainText(w)}`));
          return;
        }

        const adapter = getAdapter(platformId);
        if (!adapter) {
          await fail({ reason: "invalid_argument", message: `Unknown platform: ${platformId}` });
          return;
        }

        if (planning && !forcedPlatform) {
          const problem = projectProblem(projectDir, platformId);
          if (problem) {
            await fail({ reason: "not_a_project", message: problem });
            return;
          }
        }

        if (siteOrigin) {
          const rewritten = rewriteOrigin(result.files, url, siteOrigin);
          result.files = rewritten.files;
          warnings.push(...rewritten.warnings);
          if (!json)
            for (const w of rewritten.warnings) console.error(chalk.yellow(`  ! ${plainText(w)}`));
        }

        const platformFiles = result.files.filter((f) => f.filename.startsWith(`${platformId}/`));
        const platformName = PLATFORM_NAMES[platformId] || platformId;

        if (planning) {
          const plan = planInstall(adapter, result.files, projectDir);
          const changes = mapPlanChanges(plan, projectDir);

          if (opts.dryRun) {
            // Dry run: simulate result without writing
            if (json) {
              if (plan.actions.length === 0) {
                await fail({ reason: "not_a_project", message: plan.warnings.join(" ") });
                return;
              }
              await json.emit({
                ok: true,
                outcome: "planned",
                platform: platformId,
                changes,
                warnings: [...plan.warnings, ...warnings],
                postInstallSteps: plan.postInstallSteps,
                next: sanitizeNext([applyArgv(argv)], argv),
              });
              return;
            }
            const simulated = simulatePlan(plan);
            const summary = formatInstallSummary(
              plainPlan(plan),
              plainData(simulated),
              projectDir,
              url,
              platformName,
              true,
            );
            console.log(summary);
          } else {
            const execResult = executeInstallPlan(plan, projectDir);
            const upToDate = plan.actions.some(
              (a) => a.type === "skip" && a.reason === "already up to date",
            );
            const failedWrite = execResult.failed.length > 0;
            const nothingDone = execResult.installed.length === 0 && !upToDate;
            if (json) {
              if (failedWrite || nothingDone) {
                if (plan.actions.length === 0) {
                  await fail({ reason: "not_a_project", message: plan.warnings.join(" ") });
                  return;
                }
                const skippedText = execResult.skipped.join("; ");
                const message = failedWrite
                  ? `Some files could not be written: ${execResult.failed.join(", ")}. ${
                      execResult.installed.length > 0
                        ? `Installed: ${execResult.installed.join(", ")}. `
                        : "Nothing was installed. "
                    }${skippedText}. Post-install steps that name a failed file are left out; fix the cause and re-run (existing files are skipped).`
                  : `Nothing was installed. ${skippedText}`;
                await fail({
                  reason: "unknown_failure",
                  message,
                  changes: mapPlanChanges(plan, projectDir, execResult),
                  postInstallSteps: plan.postInstallSteps.filter(
                    (step) => !execResult.failed.some((f) => step.includes(f)),
                  ),
                });
                return;
              }
              await json.emit({
                ok: true,
                outcome: "installed",
                platform: platformId,
                changes: mapPlanChanges(plan, projectDir, execResult),
                warnings: [...plan.warnings, ...warnings],
                postInstallSteps: plan.postInstallSteps,
                next: sanitizeNext([reauditArgv(url, opts, command)], argv),
              });
              return;
            }
            const summary = formatInstallSummary(
              plainPlan(plan),
              plainData(execResult),
              projectDir,
              url,
              platformName,
            );
            console.log(summary);
            if (failedWrite || nothingDone) process.exitCode = 1;
          }
        } else {
          // Default mode: write to output directory
          const outputDir = writeOutputFiles(opts.output, result.files);

          if (json) {
            await json.emit({
              ok: true,
              outcome: "generated",
              platform: platformId,
              outputDir,
              files: result.files.map((f) => f.filename),
              warnings,
              next: sanitizeNext([dryRunArgv(argv)], argv),
            });
            return;
          }

          console.log("");
          console.log(chalk.bold(`  w2agent integrate — ${platformName} Integration`));
          console.log(chalk.gray(`  ${"─".repeat(40)}`));
          console.log("");
          console.log(`  URL: ${chalk.cyan(url)}`);
          const detected = result.platform;
          let platformNote: string;
          if (!detected) platformNote = " (forced)";
          else if (detected.platform === platformId)
            platformNote = ` (${Math.round(detected.confidence * 100)}% confidence)`;
          else
            platformNote = ` (forced; detected ${PLATFORM_NAMES[detected.platform as PlatformId] || detected.platform})`;
          console.log(`  Platform: ${chalk.magenta(platformName)}${platformNote}`);
          console.log(`  Time: ${(result.duration / 1000).toFixed(1)}s`);
          console.log("");
          console.log("  Integration files:");
          for (const file of platformFiles) {
            const size = formatSize(file.size);
            console.log(`  ${chalk.green("✓")} ${plainText(file.filename).padEnd(45)} (${size})`);
          }
          console.log("");
          console.log(`  Output: ${chalk.cyan(outputDir)}`);
          console.log("");

          console.log(
            chalk.gray(
              `  Tip: Use ${chalk.cyan("--install")} to copy files directly into your project:`,
            ),
          );
          // The same command as typed, so --platform, --site-url and the rest are kept.
          const install = applyArgv(dryRunArgv(argv));
          console.log(chalk.gray(`    ${chalk.cyan(npxCommand(install))}`));
          console.log("");

          const installFile = platformFiles.find((f) => f.filename.endsWith("INSTALL.md"));
          if (installFile) {
            console.log(chalk.gray(`  Or see ${installFile.filename} for manual instructions.`));
            console.log("");
          }
        }
      } catch (err) {
        const message = (err as Error).message;
        spinner?.fail(`Integration generation failed: ${plainText(message)}`);
        if (json) {
          await failWith(json, { reason: reasonOfError(err), message }, argv);
        } else {
          process.exitCode = 1;
        }
      }
    });
}

/** Audits the crawled URL (not --site-url): run it after the postInstallSteps and a restart of the local server. */
function reauditArgv(url: string, opts: Record<string, unknown>, command: Command): string[] {
  const argv = ["w2agent", "audit", url, "--json"];
  if (command.getOptionValueSource("timeout") === "cli")
    argv.push("--timeout", String(opts.timeout));
  if (Array.isArray(opts.allowHost)) {
    for (const host of opts.allowHost) argv.push("--allow-host", String(host));
  }
  return argv;
}

export async function classifyEmptyCrawl(
  url: string,
  timeout: number,
  isAllowedTarget?: AuditOptions["isAllowedTarget"],
): Promise<{ reason: Reason; message: string }> {
  const { userAgent } = DEFAULT_GENERATE_OPTIONS;
  // The same guard as in the crawl: `fetchPage` has no default one.
  const page = await fetchPage(url, withGuard(url, { timeout, userAgent, isAllowedTarget }));
  const failure = classifyHomepage(page, url);
  if (failure) return { reason: reasonOfError(failure), message: failure.message };
  const status = page.status > 0 ? ` (HTTP ${page.status})` : "";
  return {
    reason: "unknown_failure",
    message: `No readable pages were found at ${url}${status}.`,
  };
}

/** Paths and warnings of a plan can hold text from the files of the project. */
function plainPlan(plan: InstallPlan): InstallPlan {
  return plainData({ ...plan, actions: plan.actions.map(({ content, ...action }) => action) });
}

function simulatePlan(plan: ReturnType<typeof planInstall>) {
  const installed: string[] = [];
  const skipped: string[] = [];
  const manual: string[] = [];
  const failed: string[] = [];

  for (const action of plan.actions) {
    switch (action.type) {
      case "write":
        installed.push(action.dest);
        break;
      case "skip": {
        const msg = action.reason ? `${action.dest} (${action.reason})` : action.dest;
        skipped.push(msg);
        break;
      }
      case "manual": {
        const msg = action.reason ? `${action.dest}: ${action.reason}` : action.dest;
        manual.push(msg);
        break;
      }
    }
  }

  return { installed, skipped, manual, failed };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

#!/usr/bin/env node
// Release rule 1: runs the packed CLI against hostile, slow and large sites on the loopback address
// and compares it with a published version. Exit code 1 when a limit is broken or a result is
// clearly worse. It has no option for a target: it only ever talks to its own server.
//
//   pnpm release:hostile                          this checkout against w2agent@latest
//   pnpm release:hostile --new next --old 0.1.1   two published versions
//   pnpm release:hostile --only "100 pages"       cases whose name matches
import { readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { CASES, respond } from "./hostile-cases.mjs";
import { compareRuns, forbiddenPasses, isBad, missingPasses } from "./hostile-verdict.mjs";
import { installCli, makeTempDir, mapLimit, printTable, runCli } from "./lib.mjs";

const { values } = parseArgs({
  options: {
    new: { type: "string", default: "local" },
    old: { type: "string", default: "latest" },
    only: { type: "string", default: "" },
    jobs: { type: "string", default: "6" },
  },
});

const FORMATS =
  "llms-txt,full,markdown,robots-txt,schema-org,agents-md,faq,webmcp,mcp-server,skill-md,openclaw";

function outputFiles(dir) {
  try {
    return readdirSync(dir, { recursive: true })
      .map((name) => statSync(path.join(dir, name)))
      .filter((stat) => stat.isFile());
  } catch {
    return [];
  }
}

function readResult(command, run) {
  if (command === "audit") {
    try {
      const { overallScore, pagesScanned, rubricVersion, categories } = JSON.parse(run.stdout);
      if (typeof overallScore === "number") {
        const passed = categories.flatMap(({ checks }) =>
          checks.filter((check) => check.status === "pass").map((check) => check.id),
        );
        return { score: overallScore, pages: pagesScanned, rubric: rubricVersion, passed };
      }
    } catch {
      // no report
    }
    return undefined;
  }
  const files = outputFiles(path.join(run.dir, "out"));
  if (files.length === 0) return undefined;
  const kilobytes = Math.round(files.reduce((sum, { size }) => sum + size, 0) / 1024);
  const pages = outputFiles(path.join(run.dir, "out/markdown")).length;
  return { files: files.length, kilobytes, pages };
}

async function runCase(cli, { site, limits, command }) {
  const server = createServer((request, response) => {
    respond(site, `http://127.0.0.1:${server.address().port}`, request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const args =
    command === "audit"
      ? ["audit", url, "--json", "--depth", "100"]
      : ["generate", url, "--output", "out", "--format", FORMATS];
  try {
    const run = await runCli(cli.bin, args, limits, workDir);
    return { ...run, result: readResult(command, run) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const started = Date.now();
const workDir = makeTempDir();
console.log(`Installing w2agent: ${values.old} and ${values.new} (in ${workDir})`);
const oldCli = installCli(values.old, workDir);
const newCli = installCli(values.new, workDir);

const pattern = new RegExp(values.only, "i");
const jobs = CASES.flatMap((entry) => entry.commands.map((command) => ({ ...entry, command })))
  .filter(({ name, command }) => pattern.test(`${name} ${command}`))
  .flatMap((job) => [
    { job, cli: oldCli, side: "old" },
    { job, cli: newCli, side: "new" },
  ]);
if (jobs.length === 0) throw new Error(`No case matches ${values.only}`);
console.log(`${jobs.length} runs, ${values.jobs} at a time`);

const rows = new Map();
for (const { job } of jobs) rows.set(`${job.name} ${job.command}`, { job });
const runJob = async ({ job, cli, side }) => {
  rows.get(`${job.name} ${job.command}`)[side] = await runCase(cli, job);
};
const waiting = jobs.filter(({ job }) => job.idle);
const working = jobs.filter(({ job }) => !job.idle);
await Promise.all([
  mapLimit(waiting, waiting.length, runJob),
  mapLimit(working, Number(values.jobs), runJob),
]);

// The load of the machine can break a limit, a defect breaks it each time: repeat once with nothing
// else running, and keep the better run of each version.
async function repeatFailed(runs) {
  if (compareRuns(runs.job, runs).length === 0) return;
  // Load does not cause these.
  if (/memory|^exit ([1-9]|SIG)/.test(runs.new.outcome)) return;
  if (forbiddenPasses(runs.job, runs.new).length > 0) return;
  if (missingPasses(runs.job, runs.new).length > 0) return;
  for (const [side, cli] of [
    ["new", newCli],
    ["old", oldCli],
  ]) {
    if (side === "old" && isBad(runs.job, runs.old)) continue;
    const again = await runCase(cli, runs.job);
    if (isBad(runs.job, runs[side]) || (!isBad(runs.job, again) && again.cpu < runs[side].cpu)) {
      runs[side] = again;
    }
  }
}
const all = [...rows.values()];
await mapLimit(
  all.filter(({ job }) => job.idle),
  all.length,
  repeatFailed,
);
await mapLimit(
  all.filter(({ job }) => !job.idle),
  1,
  repeatFailed,
);

const describe = (run) => {
  const { result } = run;
  if (!result) return run.outcome;
  const text =
    result.score !== undefined
      ? `score ${result.score}, ${result.pages} pages`
      : `${result.files} files, ${result.kilobytes} KB`;
  return run.outcome === "exit 0" ? text : `${run.outcome} (${text})`;
};
const measure = (run) => [
  run.cpu.toFixed(1),
  run.wall.toFixed(0),
  Math.round(run.rss),
  describe(run),
];

const failures = [];
const table = [
  [
    "case",
    "command",
    "old: CPU s",
    "time s",
    "MB",
    "result",
    "new: CPU s",
    "time s",
    "MB",
    "result",
    "",
  ],
];
for (const { job, old, new: candidate } of rows.values()) {
  const problems = compareRuns(job, { old, new: candidate });
  if (problems.length > 0) failures.push(`${job.name}, ${job.command}: ${problems.join("; ")}`);
  table.push([
    job.name,
    job.command,
    ...measure(old),
    ...measure(candidate),
    problems.length > 0 ? "FAIL" : "ok",
  ]);
}
console.log(`\nold = w2agent ${oldCli.label}, new = w2agent ${newCli.label}\n`);
printTable(table);
console.log(`\n${rows.size} cases in ${Math.round((Date.now() - started) / 1000)} s`);
if (failures.length > 0) {
  console.log(`\nFAIL: ${failures.length} of ${rows.size}\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
} else {
  console.log("PASS");
}

#!/usr/bin/env node
// Release rule 3: audits the public sites of sites.txt with two versions of the CLI and compares
// the full reports. Exit code 1 when a difference stays after a second look. Normal audits of a few
// pages, few sites at the same time, one version after the other for each site.
//
//   pnpm release:scores                         this checkout against w2agent@latest
//   pnpm release:scores --new next --old 0.1.1  two published versions
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { installCli, makeTempDir, mapLimit, printTable, ROOT, runCli } from "./lib.mjs";

const LIMITS = { cpu: 120, wall: 300, rss: 4000, heap: 2048 };
/** Checks whose text holds a measured time. */
const TIMED = new Set(["response-time"]);

/** Short descriptions of what differs between two reports. The response time check is left out. */
export function compareReports(old, candidate) {
  const checksOf = (report) =>
    new Map(
      report.categories.flatMap((c) => c.checks).map((check) => [check.id, JSON.stringify(check)]),
    );
  const before = checksOf(old);
  const after = checksOf(candidate);
  const differences = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (!TIMED.has(id) && before.get(id) !== after.get(id)) differences.push(id);
  }
  if (old.rubricVersion !== candidate.rubricVersion) differences.push("rubric version");
  if (old.pagesScanned !== candidate.pagesScanned) differences.push("pages scanned");
  if (JSON.stringify(old.platform) !== JSON.stringify(candidate.platform)) {
    differences.push("platform");
  }
  const timedScores = (report) =>
    report.categories
      .flatMap((c) => c.checks)
      .filter((check) => TIMED.has(check.id))
      .map((check) => check.score)
      .join();
  const otherScores = (report) =>
    report.categories
      .filter((c) => !c.checks.some((check) => TIMED.has(check.id)))
      .map((c) => c.score)
      .join();
  if (otherScores(old) !== otherScores(candidate)) differences.push("category score");
  const timeMovedIt = timedScores(old) !== timedScores(candidate);
  if (old.overallScore !== candidate.overallScore && (differences.length > 0 || !timeMovedIt)) {
    differences.push("score");
  }
  return differences;
}

async function main() {
  const { values } = parseArgs({
    options: {
      new: { type: "string", default: "local" },
      old: { type: "string", default: "latest" },
      sites: { type: "string", default: path.join(ROOT, "scripts/release/sites.txt") },
      out: { type: "string" },
    },
  });
  const sites = readFileSync(values.sites, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const workDir = makeTempDir();
  const clis = [installCli(values.old, workDir), installCli(values.new, workDir)];
  console.log(`old = ${clis[0].label}, new = ${clis[1].label}, ${sites.length} sites\n`);

  const audit = async (cli, url) => {
    const run = await runCli(cli.bin, ["audit", url, "--json", "--depth", "5"], LIMITS, workDir);
    try {
      const report = JSON.parse(run.stdout);
      return report.categories ? report : { failure: report.error?.reason ?? run.outcome };
    } catch {
      return { failure: run.outcome };
    }
  };
  const differ = (a, b) => {
    if (a.failure || b.failure) return a.failure === b.failure ? [] : ["no report"];
    return compareReports(a, b);
  };

  const results = await mapLimit(sites, 3, async (url) => {
    const old = await audit(clis[0], url);
    const candidate = await audit(clis[1], url);
    let found = differ(old, candidate);
    let note = "";
    if (found.length > 0) {
      // A live site changes between two requests. Look again in the other order: a difference counts
      // when the new version differs from both runs of the old one in the same check.
      const candidateAgain = await audit(clis[1], url);
      const oldAgain = await audit(clis[0], url);
      const first = found;
      const second = differ(oldAgain, candidateAgain);
      const siteItself = new Set([...differ(old, oldAgain), ...differ(candidate, candidateAgain)]);
      found = first.filter((id) => second.includes(id) && !siteItself.has(id));
      const changing = [...new Set([...first, ...second])].filter((id) => !found.includes(id));
      if (changing.length > 0) note = `site changes: ${changing.join(", ")}`;
    }
    return { url, old, candidate, found, note };
  });

  const score = (r) => r.failure ?? r.overallScore;
  printTable([
    ["site", "old", "new", "result"],
    ...results.map(({ url, old, candidate, found, note }) => [
      url,
      score(old),
      score(candidate),
      [found.length > 0 ? `DIFFERENT: ${found.join(", ")}` : "same", note]
        .filter(Boolean)
        .join("; "),
    ]),
  ]);
  if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 1));
  const different = results.filter((r) => r.found.length > 0).length;
  const compared = results.filter((r) => !r.old.failure && !r.candidate.failure).length;
  console.log(`\n${compared} of ${sites.length} sites gave two reports, ${different} different`);
  if (different > 0 || compared < sites.length * 0.75) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();

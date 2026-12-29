import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compareReports } from "./compare-scores.mjs";
import { CASES } from "./hostile-cases.mjs";
import { compareRuns, isBad } from "./hostile-verdict.mjs";
import { makeTempDir, ROOT } from "./lib.mjs";

/** Runs publish.mjs with a stand-in for npm. `published` are the versions that npm knows. */
function publish(flag, versions, published = [], tag = `v${versions.w2agent}`) {
  const dir = makeTempDir();
  const log = path.join(dir, "npm.log");
  const npm = path.join(dir, "npm");
  writeFileSync(
    npm,
    `#!/bin/sh
if [ "$1" = view ]; then
  case " ${published.join(" ")} " in *" $2 "*) echo found ;; *) exit 1 ;; esac
else
  echo "$@" >> "${log}"
fi
`,
  );
  chmodSync(npm, 0o755);
  const tarballs = Object.entries(versions).map(([name, version], i) => {
    const root = path.join(dir, String(i));
    mkdirSync(path.join(root, "package"), { recursive: true });
    writeFileSync(path.join(root, "package/package.json"), JSON.stringify({ name, version }));
    execFileSync("tar", ["-czf", `${root}.tgz`, "-C", root, "package"]);
    return `${root}.tgz`;
  });
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/release/publish.mjs"), flag, tag, ...tarballs],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" },
  );
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { status: result.status, tags: lines.map((line) => line.match(/--tag (\S+)/)?.[1]) };
}

const CORE = "@w2agent/core";

test("a prerelease goes to the npm tag next", () => {
  const versions = { [CORE]: "0.2.2-rc.0", w2agent: "0.1.2-rc.0" };
  assert.deepEqual(publish("true", versions), { status: 0, tags: ["next", "next"] });
});

test("a final release goes to latest", () => {
  const versions = { [CORE]: "0.2.2", w2agent: "0.1.2" };
  assert.deepEqual(publish("false", versions), { status: 0, tags: ["latest", "latest"] });
});

test("a version that is on npm is skipped, also a final core in a prerelease", () => {
  const versions = { [CORE]: "0.2.2", w2agent: "0.1.3-rc.0" };
  assert.deepEqual(publish("true", versions, [`${CORE}@0.2.2`]), { status: 0, tags: ["next"] });
});

test("nothing is published when the kind of the release and the versions disagree", () => {
  const final = { [CORE]: "0.2.2", w2agent: "0.1.2" };
  const mixed = { [CORE]: "0.2.2-rc.0", w2agent: "0.1.2" };
  for (const [flag, versions, published] of [
    ["true", final],
    ["true", mixed],
    ["false", mixed],
    ["false", mixed, [`${CORE}@0.2.2-rc.0`]],
    ["", final],
  ]) {
    const { status, tags } = publish(flag, versions, published);
    assert.notEqual(status, 0);
    assert.deepEqual(tags, []);
  }
});

test("a tag that is not the version of the commit publishes nothing", () => {
  const versions = { [CORE]: "0.2.2", w2agent: "0.1.2" };
  const all = [`${CORE}@0.2.2`, "w2agent@0.1.2"];
  for (const published of [[], all]) {
    const { status, tags } = publish("false", versions, published, "v0.1.3");
    assert.notEqual(status, 0);
    assert.deepEqual(tags, []);
  }
});

test("publish.yml gives publish.mjs the prerelease flag, the tag and both tarballs", () => {
  const workflow = readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8");
  assert.match(workflow, /types: \[published\]/);
  assert.match(
    workflow,
    /PRERELEASE: \$\{\{ github\.event\.release\.prerelease \}\}\n\s+RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \}\}\n\s+run: node scripts\/release\/publish\.mjs "\$PRERELEASE" "\$RELEASE_TAG" "\$RUNNER_TEMP"\/core\/\*\.tgz "\$RUNNER_TEMP"\/cli\/\*\.tgz/,
  );
});

test("the hostile test fails a broken limit, a crash and a clearly worse result", () => {
  const job = { expect: "report" };
  const good = { outcome: "exit 0", cpu: 2, rss: 300, wall: 5, result: { score: 50, pages: 9 } };
  const judge = (change, old = good) => compareRuns(job, { old, new: { ...good, ...change } });
  assert.deepEqual(judge({}), []);
  assert.deepEqual(judge({ cpu: 3, rss: 500, wall: 20 }), []);
  assert.equal(judge({ outcome: "CPU limit" }).length, 1);
  assert.equal(judge({ outcome: "exit 1" }).length, 1);
  assert.equal(judge({ result: undefined }).length, 1);
  assert.equal(judge({ cpu: 10 }).length, 1);
  assert.equal(judge({ rss: 900 }).length, 1);
  assert.equal(judge({ wall: 60 }).length, 1);
  assert.equal(judge({ result: { score: 40, pages: 9 } }).length, 1);
  assert.equal(judge({ result: { score: 50, pages: 3 } }).length, 1);
  // A crash of the old version does not excuse one of the new version.
  assert.equal(judge({ outcome: "out of memory" }, { ...good, outcome: "CPU limit" }).length, 1);
  assert.deepEqual(judge({ cpu: 19 }, { ...good, outcome: "CPU limit" }), []);

  const large = { ...job, minPages: 100 };
  const crawled = { ...good, result: { score: 50, pages: 100 } };
  assert.deepEqual(compareRuns(large, { old: crawled, new: crawled }), []);
  // Also when the old version gives nothing to compare with.
  const failed = { ...good, outcome: "out of memory", result: undefined };
  assert.equal(compareRuns(large, { old: failed, new: good }).length, 1);
  for (const result of [{ files: 101, pages: 90 }, { files: 101 }, { score: 50 }]) {
    const partial = { ...good, result };
    assert.equal(compareRuns(large, { old: failed, new: partial }).length, 1);
  }

  const refusal = { expect: "error", message: /did not respond/ };
  const text = "a.test did not respond in time.";
  const refused = { ...good, outcome: "exit 1", result: undefined, stderr: text };
  assert.deepEqual(compareRuns(refusal, { old: refused, new: refused }), []);
  assert.equal(compareRuns(refusal, { old: refused, new: { ...good, stderr: text } }).length, 1);
  for (const stderr of [
    "",
    "Generation failed.",
    `${text}\nTypeError: x is not a function`,
    `${text}\n    at main (file:///a.js:1:2)`,
  ]) {
    const unclear = { ...refused, stderr };
    assert.equal(compareRuns(refusal, { old: refused, new: unclear }).length, 1, stderr);
  }
  const killed = { ...refused, outcome: "exit 137" };
  assert.equal(compareRuns(refusal, { old: refused, new: killed }).length, 1);
  for (const { name, expect, message } of CASES) {
    if (expect === "error") assert.ok(message instanceof RegExp, name);
  }
});

test("the hostile test fails a check that a case says must not pass", () => {
  const job = { expect: "report", notPassed: ["public-api", "openapi-spec"] };
  const run = (passed) => ({
    outcome: "exit 0",
    cpu: 1,
    rss: 100,
    wall: 1,
    result: { score: 50, pages: 1, passed },
  });
  assert.deepEqual(compareRuns(job, { old: run([]), new: run(["llms-txt"]) }), []);
  assert.deepEqual(compareRuns(job, { old: run([]), new: run(["openapi-spec"]) }), [
    "passed openapi-spec",
  ]);
  // Also when the old version passed it.
  assert.equal(compareRuns(job, { old: run(["public-api"]), new: run(["public-api"]) }).length, 1);
  assert.equal(isBad(job, run(["public-api"])), true);
  assert.equal(isBad(job, run(["llms-txt"])), false);
  // A `generate` run has no checks.
  const generated = { ...run(), result: { files: 2, kilobytes: 1, pages: 1 } };
  assert.equal(isBad(job, generated), false);
  assert.deepEqual(compareRuns(job, { old: generated, new: generated }), []);
});

test("the hostile test fails a new version without a check that a case says must pass", () => {
  const job = { expect: "report", mustPass: ["public-api", "openapi-spec"] };
  const run = (passed) => ({
    outcome: "exit 0",
    cpu: 1,
    rss: 100,
    wall: 1,
    result: { score: 50, pages: 1, passed },
  });
  const both = run(["public-api", "openapi-spec"]);
  assert.deepEqual(compareRuns(job, { old: run([]), new: both }), []);
  assert.deepEqual(compareRuns(job, { old: both, new: run(["public-api"]) }), [
    "did not pass openapi-spec",
  ]);
  // The old version can lack them, and its other numbers are still compared.
  assert.equal(isBad(job, run([])), false);
  assert.equal(compareRuns(job, { old: run([]), new: { ...both, cpu: 9 } }).length, 1);
  // A `generate` run has no checks.
  const generated = { ...run(), result: { files: 2, kilobytes: 1, pages: 1 } };
  assert.deepEqual(compareRuns(job, { old: generated, new: generated }), []);
});

test("the score comparison names each check that differs, except the measured times", () => {
  const check = (id, score, message = "") => ({ id, score, status: "pass", message });
  const report = (overallScore, ...checks) => ({
    overallScore,
    rubricVersion: "3.2",
    categories: [{ checks }],
  });
  const before = report(50, check("a", 1), check("response-time", 100, "80 ms"));
  assert.deepEqual(
    compareReports(before, report(50, check("a", 1), check("response-time", 100, "90 ms"))),
    [],
  );
  const timeMoved = report(49, check("a", 1), check("response-time", 60));
  assert.deepEqual(compareReports(before, timeMoved), []);
  const otherMessage = report(20, check("a", 1), check("response-time", 100, "90 ms"));
  assert.deepEqual(compareReports(before, otherMessage), ["score"]);
  const lower = { ...timeMoved, categories: [...timeMoved.categories, { score: 10, checks: [] }] };
  assert.deepEqual(compareReports(before, lower), ["category score", "score"]);
  const sameTime = report(49, check("a", 1), check("response-time", 100, "80 ms"));
  assert.deepEqual(compareReports(before, sameTime), ["score"]);
  assert.deepEqual(compareReports(before, report(50, check("a", 0))), ["a"]);
});

test("the hostile test fails files that are larger than a case allows", () => {
  const job = { expect: "report", maxKilobytes: 100 };
  const run = (kilobytes) => ({
    outcome: "exit 0",
    cpu: 1,
    rss: 100,
    wall: 1,
    result: { files: 2, kilobytes, pages: 1 },
  });
  assert.deepEqual(compareRuns(job, { old: run(500), new: run(100) }), []);
  assert.deepEqual(compareRuns(job, { old: run(90), new: run(10) }), []);
  assert.deepEqual(compareRuns(job, { old: run(500), new: run(101) }), [
    "101 KB of files, the limit is 100 KB",
  ]);
});

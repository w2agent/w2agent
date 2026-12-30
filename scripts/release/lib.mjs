// Shared by hostile.mjs and compare-scores.mjs: install a version of the CLI as a user would, and
// run it with a limit on time, CPU time and memory.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const makeTempDir = () => mkdtempSync(path.join(tmpdir(), "w2agent-release-"));

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

function packCheckout(dir) {
  run("pnpm", ["build"], ROOT);
  return ["core", "cli"].map((name) => {
    const target = path.join(dir, "packs", name);
    mkdirSync(target, { recursive: true });
    run("pnpm", ["pack", "--pack-destination", target], path.join(ROOT, "packages", name));
    return path.join(target, readdirSync(target)[0]);
  });
}

/**
 * Downloads our own two packages. They may be newer than the `min-release-age` of the npm
 * configuration; the install after it applies that setting to all other packages.
 */
function downloadPublished(spec, dir) {
  const npm = (...args) => run("npm", [...args, "--min-release-age=0"], dir);
  const cli = JSON.parse(npm("view", `w2agent@${spec}`, "version", "dependencies", "--json"));
  const core = cli.dependencies["@w2agent/core"];
  return [`w2agent@${cli.version}`, `@w2agent/core@${core}`].map((name) =>
    path.join(dir, JSON.parse(npm("pack", name, "--json"))[0].filename),
  );
}

/**
 * Installs `spec` with npm in an empty folder: "local" is this checkout, built and packed; any
 * other value is an npm version or tag such as "latest", "next" or "0.1.1".
 */
export function installCli(spec, workDir) {
  const dir = mkdtempSync(path.join(workDir, "install-"));
  const packages = spec === "local" ? packCheckout(dir) : downloadPublished(spec, dir);
  writeFileSync(path.join(dir, "package.json"), '{"private":true}\n');
  run("npm", ["install", "--no-fund", "--no-audit", ...packages], dir);
  const root = path.join(dir, "node_modules/w2agent");
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  return { label: spec === "local" ? `${version} (local)` : version, bin: `${root}/dist/index.js` };
}

// `ps` gives a value also for a process that is killed at a limit; the preload gives the exact one.
function sample(pid) {
  try {
    const text = execFileSync("ps", ["-o", "rss=,time=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    const [rss, time] = text.trim().split(/\s+/);
    const cpu = time.split(/[-:]/).reduce((total, part) => total * 60 + Number(part), 0);
    return { cpu, rss: Number(rss) / 1024 };
  } catch {
    return undefined;
  }
}

const METER = `import { writeFileSync } from "node:fs";
process.on("exit", () => {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  const usage = { cpu: (userCPUTime + systemCPUTime) / 1e6, rss: maxRSS / 1024 };
  writeFileSync(process.env.W2AGENT_USAGE_FILE, JSON.stringify(usage));
});
`;

/**
 * Runs the CLI in its own process. `limits`: `cpu` and `wall` in seconds, `rss` and `heap` in MB.
 * `outcome` is "exit <code>", "out of memory", or the name of the limit that stopped it.
 */
export function runCli(bin, args, limits, workDir) {
  const dir = mkdtempSync(path.join(workDir, "run-"));
  const meter = path.join(dir, "meter.mjs");
  const usageFile = path.join(dir, "usage.json");
  writeFileSync(meter, METER);
  const nodeArgs = [`--max-old-space-size=${limits.heap}`, "--import", pathToFileURL(meter).href];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [...nodeArgs, bin, ...args], {
      cwd: dir,
      env: { ...process.env, W2AGENT_USAGE_FILE: usageFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stopped;
    let usage = { cpu: 0, rss: 0 };
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const wall = () => (Date.now() - started) / 1000;
    const timer = setInterval(() => {
      const now = sample(child.pid);
      if (now) usage = { cpu: Math.max(usage.cpu, now.cpu), rss: Math.max(usage.rss, now.rss) };
      if (usage.cpu > limits.cpu) stopped = "CPU limit";
      else if (usage.rss > limits.rss) stopped = "memory limit";
      else if (wall() > limits.wall) stopped = "time limit";
      if (stopped) child.kill("SIGKILL");
    }, 500);
    child.on("close", (code, signal) => {
      clearInterval(timer);
      try {
        usage = JSON.parse(readFileSync(usageFile, "utf8"));
      } catch {
        // killed or crashed before the exit handler: keep the samples
      }
      const crashed = /heap out of memory|Allocation failed/.test(stderr);
      if (!stopped && usage.cpu > limits.cpu) stopped = "CPU limit";
      if (!stopped && usage.rss > limits.rss) stopped = "memory limit";
      const outcome = crashed ? "out of memory" : (stopped ?? `exit ${code ?? signal}`);
      resolve({ dir, outcome, stdout, stderr, wall: wall(), ...usage });
    });
  });
}

/** Runs `worker` for each item, at most `limit` at the same time. Keeps the order of the results. */
export async function mapLimit(items, limit, worker) {
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

export function printTable(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  for (const row of rows) {
    console.log(
      row
        .map((cell, i) => String(cell).padEnd(widths[i]))
        .join("  ")
        .trimEnd(),
    );
  }
}

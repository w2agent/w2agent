/** A stack trace or a JavaScript error, not a message for the user. */
const CRASH = /^\s+at \S|\b(Type|Range|Reference|Syntax)Error\b/m;

/** The checks of `job.notPassed` that passed in an audit. */
export function forbiddenPasses(job, run) {
  return (job.notPassed ?? []).filter((id) => run.result?.passed?.includes(id));
}

/**
 * The checks of `job.mustPass` that did not pass in an audit. Only the new version is judged by
 * them: an older one can lack the feature.
 */
export function missingPasses(job, run) {
  const passed = run.result?.passed;
  return passed ? (job.mustPass ?? []).filter((id) => !passed.includes(id)) : [];
}

/** True when `generate` wrote more than the case allows. */
function wroteTooMuch(job, run) {
  return job.maxKilobytes !== undefined && run.result?.kilobytes > job.maxKilobytes;
}

/** True when a run broke a limit, crashed, or did not end the way the case expects. */
export function isBad(job, run) {
  if (job.expect === "error") {
    const output = `${run.stderr ?? ""}\n${run.stdout ?? ""}`;
    return run.outcome !== "exit 1" || CRASH.test(output) || !job.message.test(output);
  }
  if (run.outcome !== "exit 0" || !run.result) return true;
  if (forbiddenPasses(job, run).length > 0 || wroteTooMuch(job, run)) return true;
  return job.minPages !== undefined && !(run.result.pages >= job.minPages);
}

/**
 * The reasons why the new version must not be released: it is bad, or clearly worse than the old
 * one. The margins are wide because the two runs share a busy machine.
 */
export function compareRuns(job, { old, new: candidate }) {
  const forbidden = forbiddenPasses(job, candidate);
  if (forbidden.length > 0) return [`passed ${forbidden.join(", ")}`];
  if (wroteTooMuch(job, candidate)) {
    return [`${candidate.result.kilobytes} KB of files, the limit is ${job.maxKilobytes} KB`];
  }
  if (isBad(job, candidate)) {
    const wanted = job.expect === "error" ? "an error message was expected" : "no usable result";
    const reason = candidate.outcome.startsWith("exit ") ? `, ${wanted}` : "";
    return [`${candidate.outcome}${reason}`];
  }
  const missing = missingPasses(job, candidate);
  if (missing.length > 0) return [`did not pass ${missing.join(", ")}`];
  if (isBad(job, old)) return [];

  const problems = [];
  if (candidate.cpu > old.cpu * 1.5 + 1) {
    problems.push(`CPU time ${old.cpu.toFixed(1)} s to ${candidate.cpu.toFixed(1)} s`);
  }
  if (candidate.rss > old.rss * 1.3 + 150) {
    problems.push(`memory ${Math.round(old.rss)} MB to ${Math.round(candidate.rss)} MB`);
  }
  if (candidate.wall > old.wall * 1.5 + 20) {
    problems.push(`time ${old.wall.toFixed(0)} s to ${candidate.wall.toFixed(0)} s`);
  }
  const before = old.result ?? {};
  const after = candidate.result ?? {};
  // The response time check can move the score a little.
  if (before.rubric === after.rubric && Math.abs(before.score - after.score) > 2) {
    problems.push(`score ${before.score} to ${after.score}`);
  }
  if (after.pages < before.pages) problems.push(`${before.pages} pages to ${after.pages}`);
  if (job.maxKilobytes !== undefined) return problems;
  if (after.files < before.files) problems.push(`${before.files} files to ${after.files}`);
  if (after.kilobytes < before.kilobytes * 0.8) {
    problems.push(`${before.kilobytes} KB to ${after.kilobytes} KB of files`);
  }
  return problems;
}

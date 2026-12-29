import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkDestination, describeDestProblem, type GeneratedFile } from "@w2agent/core";

export const DEFAULT_OUTPUT_DIR = "./w2agent-output";

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Why the entry at `path` must not be replaced. `existsSync` would miss a dangling link. */
function targetProblem(path: string): string | null {
  const stat = lstatOrNull(path);
  if (!stat) return null;
  if (stat.isSymbolicLink()) return "it is a symbolic link";
  if (!stat.isFile()) return "it is not a regular file";
  try {
    accessSync(path, constants.W_OK);
  } catch {
    return "it is write-protected";
  }
  return null;
}

/**
 * A new file takes the place of the entry at `path`. A write to `path` itself would follow a link
 * that appeared there after the check, and would change the other names of a hard link.
 */
export function replaceFile(path: string, content: string): void {
  const old = lstatOrNull(path);
  const temporary = join(dirname(path), `.w2agent-${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: "utf-8", flag: "wx" });
    if (old?.isFile()) chmodSync(temporary, old.mode & 0o777);
    renameSync(temporary, path);
  } catch (err) {
    rmSync(temporary, { force: true });
    (err as Error).message = (err as Error).message.replaceAll(temporary, path);
    throw err;
  }
}

/**
 * Writes generated files into the output folder and returns its absolute path. A repository can
 * hold links in that folder, or the default folder itself as a link: with one that leads outside,
 * nothing is written. Any other output folder is the choice of the user and may be a link.
 */
export function writeOutputFiles(
  output: string,
  files: readonly Pick<GeneratedFile, "filename" | "content">[],
): string {
  const outputDir = resolve(output);
  const isDefault = outputDir === resolve(DEFAULT_OUTPUT_DIR);

  const refuseLinks = (checked: typeof files, state: string) => {
    // The name after the folder is only there because the check is about the parents of a path.
    const root = isDefault ? checkDestination(process.cwd(), join(DEFAULT_OUTPUT_DIR, "_")) : null;
    if (root === "outside" || root === "unresolvable") {
      throw new Error(
        `Refused to write to ${outputDir}: this default folder is a link that leads outside the current directory or to nothing. ${state} Remove the link, or choose another folder with --output.`,
      );
    }
    const problems = checked.flatMap(({ filename }) => {
      const parents = checkDestination(outputDir, filename);
      const problem = parents
        ? parents === "outside"
          ? "a link on the way leads outside the output folder"
          : describeDestProblem(parents)
        : targetProblem(resolve(outputDir, filename));
      return problem ? [`${resolve(outputDir, filename)}: ${problem}`] : [];
    });
    if (problems.length === 0) return;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    throw new Error(
      `Refused to write ${problems[0]}${more}. ${state} Remove it, or choose another folder with --output.`,
    );
  };

  refuseLinks(files, "Nothing was written.");
  for (const file of files) {
    const path = resolve(outputDir, file.filename);
    mkdirSync(dirname(path), { recursive: true });
    refuseLinks([file], "The files before it were written.");
    replaceFile(path, file.content);
  }
  return outputDir;
}

/** `/dev/stdout`, a named pipe and the like: a repository cannot hold one, and a rename breaks it. */
function isStream(path: string): boolean {
  if (/^(?:\/dev\/|\/proc\/|\\\\\.\\)/.test(resolve(path))) return true;
  const stat = lstatOrNull(path);
  return stat !== null && (stat.isFIFO() || stat.isCharacterDevice());
}

/** Writes the one file that the user named. Its folder may be a link, the file itself may not. */
export function writeReportFile(path: string, content: string): void {
  if (isStream(path)) {
    writeFileSync(path, content, "utf-8");
    return;
  }
  const problem = targetProblem(path);
  if (problem) {
    throw new Error(
      `Refused to write ${path}: ${problem}. Remove it, or choose another file with --output.`,
    );
  }
  replaceFile(path, content);
}

import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
 * For a file in a folder that takes no new file, or a file that is a mount point. Only for the file
 * that was checked, and only if it has no other name. Windows has no O_NOFOLLOW, so the error stays
 * there.
 */
function writeInPlace(path: string, old: Stats, content: string, cause: unknown): boolean {
  const { code } = cause as NodeJS.ErrnoException;
  if (!constants.O_NOFOLLOW || !["EACCES", "EPERM", "EBUSY", "EROFS"].includes(code ?? "")) {
    return false;
  }
  let file: number;
  try {
    file = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const now = fstatSync(file);
    if (!now.isFile() || now.nlink !== 1 || now.dev !== old.dev || now.ino !== old.ino)
      return false;
    ftruncateSync(file);
    writeFileSync(file, content, "utf-8");
    return true;
  } finally {
    closeSync(file);
  }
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
    if (old?.isFile() && writeInPlace(path, old, content, err)) return;
    (err as Error).message = (err as Error).message.replaceAll(temporary, path);
    throw err;
  }
}

/**
 * Refuses a folder that is the default output folder or below it, when a link on that path leads out
 * of the project. A repository can hold such a link. The entry on disk is compared, not the text: the
 * same folder has other spellings (upper case, a project folder that is reached through a link).
 */
function refuseDefaultFolderLink(folder: string, state: string): void {
  const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const defaultFolder = resolve(DEFAULT_OUTPUT_DIR);
  const planted = entry(defaultFolder);
  if (!planted) return;
  for (let path = folder; path !== dirname(path); path = dirname(path)) {
    let stat: ReturnType<typeof entry>;
    try {
      stat = entry(path);
    } catch {
      continue;
    }
    // Some network file systems give no number, or a new one each time.
    const isSame = stat?.ino === planted.ino && stat.dev === planted.dev && planted.ino !== 0n;
    if (path !== defaultFolder && !isSame) continue;
    const project = dirname(path);
    // The name after the folder is only there because the check is about the parents of a path.
    const problem = checkDestination(project, join(relative(project, folder), "_"));
    if (problem !== "outside" && problem !== "unresolvable") return;
    throw new Error(
      `Refused to write to ${folder}: a link in this path leads outside the current directory or to nothing. ${state} Remove the link, or choose another folder with --output.`,
    );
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

  const refuseLinks = (checked: typeof files, state: string) => {
    refuseDefaultFolderLink(outputDir, state);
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

/**
 * Writes the one file that the user named. Its folder may be a link, but not the default output folder
 * as a link out of the project. The file itself may not be a link.
 */
export function writeReportFile(path: string, content: string): void {
  if (isStream(path)) {
    writeFileSync(path, content, "utf-8");
    return;
  }
  refuseDefaultFolderLink(dirname(resolve(path)), "Nothing was written.");
  const problem = targetProblem(path);
  if (problem) {
    throw new Error(
      `Refused to write ${path}: ${problem}. Remove it, or choose another file with --output.`,
    );
  }
  replaceFile(path, content);
}

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { isInside } from "./guard.js";

/** Far above any configuration file. */
export const MAX_PROJECT_FILE_BYTES = 1024 * 1024;

/**
 * The text of a file of the project, or null. A link in a project can lead to a device or a pipe,
 * where a read has no end, so only a regular file is read, up to MAX_PROJECT_FILE_BYTES.
 * `linkedOutside` also allows a link that leaves the project: a workspace keeps the installed
 * packages of all its projects in one place.
 */
export function readProjectFile(
  projectDir: string,
  path: string,
  { linkedOutside = false } = {},
): string | null {
  let file: number | undefined;
  try {
    const real = realpathSync(resolve(projectDir, path));
    if (!linkedOutside && !isInside(realpathSync(projectDir), real)) return null;
    // Before the open, because opening some devices has an effect.
    if (!statSync(real).isFile()) return null;
    file = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PROJECT_FILE_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(file, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return bytes.toString("utf-8", 0, length);
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

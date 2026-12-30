/**
 * Longest title, description or other single value of a page. Several files repeat these values for
 * every page and JSON can write one character as six, so 100 pages of 2 MB would not fit in memory.
 */
export const MAX_FIELD_TEXT = 10_000;

export function fieldText<T extends string | undefined>(value: T, max = MAX_FIELD_TEXT): T {
  if (!value) return value;
  const isCut = value.length > max;
  // Cut first: nested forms can ask for one long label hundreds of times.
  const kept = withoutControls(isCut ? value.slice(0, max) : value);
  const text = isCut ? kept.replace(/[\uD800-\uDBFF]$/, "") : kept;
  // V8 keeps the whole text of a page for a piece of it. The bytes make a string of its own.
  return Buffer.from(text, "utf16le").toString("utf16le") as T;
}

/**
 * Text without the C0 controls (except tab and newline), DEL and the C1 controls. They show
 * nothing, and JSON writes most of them as six characters. Those that separate words become a space.
 */
export function withoutControls(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to remove
      .replace(/(?:[\u0000-\u0008\u000e-\u001f\u007f-\u009f]|\r(?=\n))+/g, "")
      .replace(/[\v\f\r]/g, " ")
  );
}

/** Bytes of the text inside a JSON string, the largest form in which the files repeat page text. */
export function jsonLength(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** A URL that is cut would name something else, so one over the limit is left out. */
export function fieldUrl(value: string | undefined): string | undefined {
  return value && value.length > MAX_FIELD_TEXT ? undefined : value;
}

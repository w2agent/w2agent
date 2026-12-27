/**
 * Longest title, description or other single value of a page. Several files repeat these values for
 * every page and JSON can write one character as six, so 100 pages of 2 MB would not fit in memory.
 */
export const MAX_FIELD_TEXT = 10_000;

export function fieldText<T extends string | undefined>(value: T): T {
  return value && value.length > MAX_FIELD_TEXT ? (value.slice(0, MAX_FIELD_TEXT) as T) : value;
}

/** A URL that is cut would name something else, so one over the limit is left out. */
export function fieldUrl(value: string | undefined): string | undefined {
  return value && value.length > MAX_FIELD_TEXT ? undefined : value;
}

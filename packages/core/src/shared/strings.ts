/** `/\/+$/` starts again at every "/", so a URL with a long run of slashes takes minutes. */
export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (text[end - 1] === "/") end--;
  return text.slice(0, end);
}

/** The first `max` characters, without half of a character at the end. */
export function cutText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}

/** Text of a website for a one-line message: a limited length, and no line breaks or other control characters. */
export function excerpt(text: string, max = 200): string {
  const cut = text.length > max ? `${cutText(text, max)}…` : text;
  return cut.replace(/\p{Cc}+/gu, " ");
}

const counters = new WeakMap<Set<string>, Map<string, number>>();

/**
 * The first of `base`, `base-2`, `base-3`, … that is not in `used`, which must only grow. The search
 * goes on where the last one for this base ended: a page can hold thousands of forms with one name.
 */
export function claimName(
  base: string,
  used: Set<string>,
  isTaken: (name: string) => boolean = (name) => used.has(name),
): string {
  let next = counters.get(used);
  if (!next) {
    next = new Map();
    counters.set(used, next);
  }
  let name = base;
  if (isTaken(base)) {
    let counter = next.get(base) ?? 2;
    do name = `${base}-${counter++}`;
    while (isTaken(name));
    next.set(base, counter);
  }
  used.add(name);
  return name;
}

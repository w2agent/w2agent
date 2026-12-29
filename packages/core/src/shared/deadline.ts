import { AsyncLocalStorage } from "node:async_hooks";

/** `setTimeout` fires at once for a longer delay, so a longer wait needs several. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The result of `work`, or of `onLate` when `time` comes first. The work itself is not stopped. */
export async function before<T>(
  time: number | undefined,
  work: Promise<T>,
  onLate: () => T,
): Promise<T> {
  if (time === undefined) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = async () => {
    // A timer can also fire a millisecond early. After `onLate`, `isPast(time)` must be true.
    do {
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.min(Math.max(0, time - Date.now()), MAX_TIMER_MS));
      });
    } while (!isPast(time));
    return onLate();
  };
  try {
    return await Promise.race([work, wait()]);
  } finally {
    clearTimeout(timer);
  }
}

export function isPast(time: number | undefined): boolean {
  return time !== undefined && Date.now() >= time;
}

/** When a crawl stops to read pages: no page can be read after the whole run has ended. */
export function pagesEnd(limits: { pageDeadline?: number; deadline?: number }): number | undefined {
  const { pageDeadline, deadline } = limits;
  if (pageDeadline === undefined || deadline === undefined) return pageDeadline ?? deadline;
  return Math.min(pageDeadline, deadline);
}

const runDeadline = new AsyncLocalStorage<number>();

/**
 * Runs `work` so that its requests ask the site nothing after `deadline`: abandoned work must not go
 * on for minutes. `guardedFetch` reads the time from here. It is not a part of `isAllowedTarget`,
 * because a run without that option has guards of its own, which a wrapper would switch off.
 */
export function silentAfter<T>(deadline: number | undefined, work: () => Promise<T>): Promise<T> {
  return deadline === undefined ? work() : runDeadline.run(deadline, work);
}

/** The deadline of the run that this code is a part of. */
export function currentDeadline(): number | undefined {
  return runDeadline.getStore();
}

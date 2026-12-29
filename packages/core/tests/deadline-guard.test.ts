import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditOptions } from "../src/audit/types.js";
import { silentAfter } from "../src/shared/deadline.js";
import { fetchText, guardedFetch, TargetNotAllowedError } from "../src/shared/fetcher.js";

type Hook = NonNullable<AuditOptions["isAllowedTarget"]>;

const SITE = "https://a.test/";
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const request = (deadline: number | undefined, hook?: Hook, init: RequestInit = {}) =>
  silentAfter(deadline, () => guardedFetch(SITE, init, hook));

describe.each([
  ["without a deadline", () => undefined],
  ["with a deadline", () => Date.now() + 60_000],
])("the target hook %s", (_name, deadline) => {
  it.each<[string, () => unknown]>([
    ["returns undefined", () => undefined],
    ["resolves to undefined", async () => undefined],
    ["returns null", () => null],
    ["resolves to null", async () => null],
    ["returns a truthy value that is not true", () => 1],
    ["returns false", () => false],
    [
      "throws",
      () => {
        throw new Error("hook");
      },
    ],
    ["rejects", () => Promise.reject(new Error("hook"))],
  ])("refuses the request when it %s", async (_case, hook) => {
    await expect(request(deadline(), hook as Hook)).rejects.toThrow(TargetNotAllowedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows the request when it returns true, or when there is none", async () => {
    await request(deadline(), async () => true);
    await request(deadline());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("a request after the deadline", () => {
  const TIMEOUT = 10_000;

  it("ends with the abort signal of its caller", async () => {
    const controller = new AbortController();
    const reason = new DOMException("stop", "AbortError");
    const late = request(Date.now(), () => true, { signal: controller.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(reason);
    expect(await late).toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, Hook | undefined]>([
    ["with a target hook", () => true],
    ["without one", undefined],
  ])("ends soon, without retries and without a timer left, %s", async (_name, isAllowedTarget) => {
    const start = Date.now();
    let ms = -1;
    const late = silentAfter(start, () =>
      fetchText(SITE, { timeout: TIMEOUT, userAgent: "t", isAllowedTarget }),
    ).then((text) => {
      ms = Date.now() - start;
      return text;
    });
    await vi.runAllTimersAsync();
    expect(await late).toBeNull();
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(2_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is not sent when the hook was still at work at the deadline", async () => {
    const isAllowedTarget = () => new Promise<boolean>((resolve) => setTimeout(resolve, 200, true));
    const late = silentAfter(Date.now() + 100, () =>
      fetchText(SITE, { timeout: TIMEOUT, userAgent: "t", isAllowedTarget }),
    );
    await vi.runAllTimersAsync();
    expect(await late).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, Hook | undefined]>([
    ["with a target hook", () => true],
    ["without one", undefined],
  ])("does not follow a redirect that comes after it, %s", async (_name, hook) => {
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return new Response(null, { status: 302, headers: { location: "/next" } });
    });
    const late = request(Date.now() + 100, hook).catch((e) => e);
    await vi.runAllTimersAsync();
    expect(await late).toBeInstanceOf(TargetNotAllowedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not limit another run at the same time", async () => {
    const late = request(Date.now()).catch((e) => e);
    await expect(request(Date.now() + 60_000)).resolves.toBeInstanceOf(Response);
    await expect(request(undefined)).resolves.toBeInstanceOf(Response);
    await vi.runAllTimersAsync();
    expect(await late).toBeInstanceOf(TargetNotAllowedError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

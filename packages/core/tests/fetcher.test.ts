import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { htmlToMarkdown } from "../src/generate/html-to-markdown.js";
import {
  fetchPage,
  fetchText,
  MAX_HTML_BYTES,
  MAX_TEXT_BYTES,
  MIN_BODY_TIMEOUT_MS,
  readBodyCappedDetailed,
} from "../src/shared/fetcher.js";

const opts = { timeout: 5000, userAgent: "test" };

function mockResponse(status: number, body = "", headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function midBodyReset(): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new TypeError("terminated: ECONNRESET"));
      sent = true;
      controller.enqueue(new TextEncoder().encode('{"name":'));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

// `truncated` decides whether content-negotiation compares a body by prefix (a cut read)
// or exactly, so a body that fits the cap exactly must not be reported as cut.
describe("readBodyCappedDetailed", () => {
  const chunked = (...sizes: number[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(97));
          controller.close();
        },
      }),
    );

  it.each([
    [[64]],
    [[40, 24]],
    [[64, 0]],
  ])("a body of exactly the cap (chunks %j) is complete, not truncated", async (sizes) => {
    expect(await readBodyCappedDetailed(chunked(...sizes), 64)).toEqual({
      text: "a".repeat(64),
      truncated: false,
    });
  });

  it.each([
    [[65]],
    [[64, 1]],
    [[40, 24, 1]],
  ])("a body that loses bytes past the cap (chunks %j) is truncated", async (sizes) => {
    expect(await readBodyCappedDetailed(chunked(...sizes), 64)).toEqual({
      text: "a".repeat(64),
      truncated: true,
    });
  });
});

describe("fetchPage", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["https://www.example.com/", "https://www.example.com/"],
    ["https://example.com/", undefined],
    ["", undefined],
  ])("gives the final address %j only after a redirect", async (responseUrl, finalUrl) => {
    const response = mockResponse(200, "<html>ok</html>");
    Object.defineProperty(response, "url", { value: responseUrl });
    vi.mocked(fetch).mockResolvedValue(response);
    expect((await fetchPage("https://example.com", opts)).finalUrl).toBe(finalUrl);
  });

  it("does not take a fragment in the address for a redirect", async () => {
    const response = mockResponse(200, "<html>ok</html>");
    Object.defineProperty(response, "url", { value: "https://example.com/" });
    vi.mocked(fetch).mockResolvedValue(response);
    const page = await fetchPage("https://example.com/#top", opts);
    expect(page).not.toHaveProperty("finalUrl");
  });

  it("returns page on 200 with no retry", async () => {
    vi.mocked(fetch).mockResolvedValue(mockResponse(200, "<html>ok</html>"));
    const result = await fetchPage("https://example.com", opts);
    expect(result.status).toBe(200);
    expect(result.html).toBe("<html>ok</html>");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns page immediately on 404 with no retry", async () => {
    vi.mocked(fetch).mockResolvedValue(mockResponse(404));
    const result = await fetchPage("https://example.com", opts);
    expect(result.status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 and succeeds on 2nd attempt", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(mockResponse(429))
      .mockResolvedValueOnce(mockResponse(200, "<html>ok</html>"));
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries on 503 and succeeds on 3rd attempt", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(mockResponse(503))
      .mockResolvedValueOnce(mockResponse(503))
      .mockResolvedValueOnce(mockResponse(200, "<html>ok</html>"));
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("retries on AbortError (timeout) and succeeds on retry", async () => {
    const abortErr = new DOMException("aborted", "AbortError");
    vi.mocked(fetch)
      .mockRejectedValueOnce(abortErr)
      .mockResolvedValueOnce(mockResponse(200, "<html>ok</html>"));
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry on TypeError (DNS/connection failure) — fails fast", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.status).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns status 0 after exhausting all 4 attempts on 429", async () => {
    vi.mocked(fetch).mockResolvedValue(mockResponse(429));
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.status).toBe(0);
    expect(result.html).toBe("");
    expect(fetch).toHaveBeenCalledTimes(4); // attempt 0, 1, 2, 3
  });

  it("uses Retry-After header delay instead of default backoff on 429", async () => {
    // Retry-After: 3 → 3000ms delay, vs default 500ms for attempt 0
    vi.mocked(fetch)
      .mockResolvedValueOnce(mockResponse(429, "", { "retry-after": "3" }))
      .mockResolvedValueOnce(mockResponse(200, "<html>ok</html>"));

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    await promise;

    // Filter out the abort timer (opts.timeout = 5000ms) and other noise.
    // The sleep call should be 3000ms (Retry-After: 3).
    const sleepCalls = setTimeoutSpy.mock.calls.filter(([, ms]) => ms === 3000);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("truncates HTML response body to MAX_HTML_BYTES when response is oversized", async () => {
    const oversized = "x".repeat(MAX_HTML_BYTES + 100_000);
    vi.mocked(fetch).mockResolvedValue(mockResponse(200, oversized));
    const result = await fetchPage("https://example.com", opts);
    expect(result.status).toBe(200);
    expect(result.html.length).toBeLessThanOrEqual(MAX_HTML_BYTES);
    expect(result.html.length).toBeGreaterThan(0);
  });

  it("returns a status-0 page when the connection resets mid-body, instead of rejecting", async () => {
    vi.mocked(fetch).mockResolvedValue(midBodyReset());
    const result = await fetchPage("https://example.com/page", opts);
    expect(result).toMatchObject({ status: 0, html: "" });
  });

  it("ignores Retry-After header values over 30s (uses normal backoff)", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(mockResponse(429, "", { "retry-after": "60" })) // 60s > 30s cap
      .mockResolvedValueOnce(mockResponse(200, "<html>ok</html>"));

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const promise = fetchPage("https://example.com", opts);
    await vi.runAllTimersAsync();
    await promise;

    // Should use default backoff (500ms for attempt 0), not 60000ms
    const tooBigCalls = setTimeoutSpy.mock.calls.filter(([, ms]) => ms === 60000);
    expect(tooBigCalls).toHaveLength(0);
    const defaultBackoffCalls = setTimeoutSpy.mock.calls.filter(([, ms]) => ms === 500);
    expect(defaultBackoffCalls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("fetchText", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns text and status on success", async () => {
    vi.mocked(fetch).mockResolvedValue(mockResponse(200, "User-agent: *"));
    const result = await fetchText("https://example.com/robots.txt", opts);
    expect(result).not.toBeNull();
    expect(result?.status).toBe(200);
    expect(result?.text).toBe("User-agent: *");
  });

  it("retries on 429 and returns text on success", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(mockResponse(429))
      .mockResolvedValueOnce(mockResponse(200, "content"));
    const promise = fetchText("https://example.com/robots.txt", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result?.text).toBe("content");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns null after exhausting retries on 503", async () => {
    vi.mocked(fetch).mockResolvedValue(mockResponse(503));
    const promise = fetchText("https://example.com/sitemap.xml", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("reports the last observed status through retriesExhausted, and leaves it unset on a network error", async () => {
    for (const status of [503, 429]) {
      vi.mocked(fetch).mockReset().mockResolvedValue(mockResponse(status));
      const seen = { status: 0 };
      const promise = fetchText("https://example.com/robots.txt", opts, { retriesExhausted: seen });
      await vi.runAllTimersAsync();
      expect(await promise).toBeNull();
      expect(seen.status).toBe(status);
      expect(fetch).toHaveBeenCalledTimes(4);
    }
    vi.mocked(fetch).mockReset().mockRejectedValue(new TypeError("ECONNREFUSED"));
    const seen = { status: 0 };
    expect(
      await fetchText("https://example.com/robots.txt", opts, { retriesExhausted: seen }),
    ).toBeNull();
    expect(seen.status).toBe(0);
  });

  it("truncates text response body to MAX_TEXT_BYTES when response is oversized", async () => {
    const oversized = "x".repeat(MAX_TEXT_BYTES + 50_000);
    vi.mocked(fetch).mockResolvedValue(mockResponse(200, oversized));
    const result = await fetchText("https://example.com/sitemap.xml", opts);
    expect(result).not.toBeNull();
    expect(result?.text.length).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(result?.text.length).toBeGreaterThan(0);
  });

  it("returns null when the connection resets mid-body, instead of rejecting", async () => {
    vi.mocked(fetch).mockResolvedValue(midBodyReset());
    await expect(fetchText("https://example.com/.well-known/mcp.json", opts)).resolves.toBeNull();
  });

  it("returns null immediately on network error — no retry", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("ECONNRESET"));
    const promise = fetchText("https://example.com/robots.txt", opts);
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a body that never ends", () => {
  const trickle = () => {
    let timer: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new Uint8Array([32])), 1000);
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return new Response(body, { status: 200 });
  };
  const url = "https://example.com/";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => trickle()),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fetchPage reports a failed page", async () => {
    const page = fetchPage(url, opts);
    await vi.advanceTimersByTimeAsync(MIN_BODY_TIMEOUT_MS + 1);
    expect(await page).toMatchObject({ status: 0, fetchFailure: { cause: "body-read-failed" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fetchText returns null", async () => {
    const text = fetchText(url, opts);
    await vi.advanceTimersByTimeAsync(MIN_BODY_TIMEOUT_MS + 1);
    expect(await text).toBeNull();
  });
});

describe("a page larger than the crawler reads", () => {
  afterEach(() => vi.unstubAllGlobals());

  const fetched = (filler: number) => {
    const html = `<form action=/login><input name=user>${" ".repeat(filler)}<input type=password name=p></form>`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html)));
    return fetchPage("https://example.com/", opts);
  };

  it("is marked, and its cut login form is not offered", async () => {
    const page = await fetched(MAX_HTML_BYTES);
    expect(page.htmlTruncated).toBe(true);
    expect(htmlToMarkdown(page.html, page.url, page).forms).toBeUndefined();
  });

  it("other pages get no mark", async () => {
    expect(await fetched(10)).not.toHaveProperty("htmlTruncated");
  });
});

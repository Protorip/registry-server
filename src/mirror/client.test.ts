import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test } from "vitest";
import {
  createMirrorFetch,
  createRetryInterceptor,
  mapWithConcurrency,
  parseRetryAfterMs,
} from "./client.js";

describe("parseRetryAfterMs", () => {
  test("parses numeric seconds and HTTP-dates", () => {
    expect(parseRetryAfterMs("3")).toBe(3000);
    expect(parseRetryAfterMs("0.5")).toBe(500);
    expect(
      parseRetryAfterMs(
        "Wed, 21 Oct 2015 07:28:10 GMT",
        Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
      ),
    ).toBe(10_000);
    expect(
      parseRetryAfterMs(
        "Wed, 21 Oct 2015 07:27:00 GMT",
        Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
      ),
    ).toBe(0);
    expect(parseRetryAfterMs("invalid")).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });
});

describe("createRetryInterceptor and createMirrorFetch", () => {
  test("retries ResourceExhausted honoring Retry-After and falling back to jittered exponential backoff", async () => {
    const delays: number[] = [];
    const interceptor = createRetryInterceptor({
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      random: () => 0.5, // factor 0.5 + 0.5*0.5 = 0.75
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    let calls = 0;
    const wrapped = interceptor(async () => {
      calls++;
      if (calls === 1) {
        throw new ConnectError("slow down", Code.ResourceExhausted, { "retry-after": "2" });
      }
      if (calls === 2) {
        throw new ConnectError("slow down again", Code.ResourceExhausted);
      }
      if (calls === 3) {
        throw new ConnectError("still busy", Code.ResourceExhausted);
      }
      return { stream: false, message: "ok" } as never;
    });

    const result = await wrapped({} as never);
    expect(result).toStrictEqual({ stream: false, message: "ok" });
    expect(calls).toBe(4);
    expect(delays).toStrictEqual([2000, 150, 300]);
  });

  test("does not retry non-rate-limit errors and throws after maxRetries", async () => {
    const interceptor = createRetryInterceptor({
      maxRetries: 2,
      baseDelayMs: 10,
      sleep: async () => {},
    });

    let calls = 0;
    await expect(
      interceptor(async () => {
        calls++;
        throw new ConnectError("missing", Code.NotFound);
      })({} as never),
    ).rejects.toThrow(/missing/);
    expect(calls).toBe(1);

    let exhaustedCalls = 0;
    await expect(
      interceptor(async () => {
        exhaustedCalls++;
        throw new ConnectError("too many", Code.ResourceExhausted);
      })({} as never),
    ).rejects.toThrow(/too many/);
    expect(exhaustedCalls).toBe(3);
  });

  test("createMirrorFetch normalizes plain-text HTTP 429 into resource_exhausted preserving Retry-After", async () => {
    const wrappedFetch = createMirrorFetch(async () => {
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "4", "Content-Type": "text/plain" },
      });
    });

    const response = await wrappedFetch("http://localhost/test");
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("4");
    expect(response.headers.get("x-mirror-http-429")).toBe("1");
    expect(await response.json()).toStrictEqual({
      code: "resource_exhausted",
      message: "Too Many Requests",
    });
  });
});

describe("mapWithConcurrency", () => {
  test("bounds concurrent executions and preserves input order", async () => {
    let active = 0;
    let peak = 0;
    const output = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(output).toStrictEqual([10, 20, 30, 40, 50, 60]);
  });
});

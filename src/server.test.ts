import { expect, test, vi } from "vitest";
import { logDbEvent } from "./server.js";

test("logs rate limiting with retry details at warning level", () => {
  const logger = vi.fn();
  logDbEvent(logger, "gcs", { type: "rateLimit", attempt: 2, delayMs: 800, retryAfterMs: 750 });
  expect(logger).toHaveBeenCalledExactlyOnceWith("warn", {
    event: "db_gcs_rate_limit",
    attempt: 2,
    delayMs: 800,
    retryAfterMs: 750,
  });
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "e2e/*.test.ts", "e2e-live/*.test.ts"],
    testTimeout: 30_000,
  },
});

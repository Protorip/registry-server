import { expect, test, vi } from "vitest";
import { dispatchCli, healthcheck } from "./cli.js";

test.each([
  [[], "serve", []],
  [["serve"], "serve", []],
  [["tokens", "--name", "operator"], "tokens", ["--name", "operator"]],
  [["migrate", "--db", "test.db"], "migrate", ["--db", "test.db"]],
  [["mirror", "--help"], "mirror", ["--help"]],
  [["healthcheck"], "healthcheck", []],
] as const)("routes %j", async (args, command, forwarded) => {
  const handlers = {
    serve: vi.fn(), tokens: vi.fn(), migrate: vi.fn(), mirror: vi.fn(), healthcheck: vi.fn(),
  };
  await dispatchCli([...args], handlers);
  expect(handlers[command]).toHaveBeenCalledExactlyOnceWith([...forwarded]);
});

test.each(["--help", "-h"])("prints usage for %s", async (arg) => {
  const output = vi.fn();
  const handlers = {
    serve: vi.fn(), tokens: vi.fn(), migrate: vi.fn(), mirror: vi.fn(), healthcheck: vi.fn(),
  };
  await dispatchCli([arg], handlers, output);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("healthcheck"));
  expect(handlers.serve).not.toHaveBeenCalled();
});

test.each([
  [["unknown"]],
  [["serve", "extra"]],
  [["healthcheck", "extra"]],
  [["--help", "extra"]],
])("rejects %j", async (args) => {
  const handlers = {
    serve: vi.fn(), tokens: vi.fn(), migrate: vi.fn(), mirror: vi.fn(), healthcheck: vi.fn(),
  };
  await expect(dispatchCli(args, handlers)).rejects.toThrow();
});

test.each([[200, "ok", 0], [503, "ok", 1], [200, "error", 1]] as const)("healthcheck %s %s", async (status, body, code) => {
  const request = vi.fn(async () => Response.json({ status: body }, { status }));
  expect(await healthcheck(" 1234 ", request)).toBe(code);
  expect(request).toHaveBeenCalledWith("http://127.0.0.1:1234/healthz");
});

test("healthcheck fails on a network error", async () => {
  expect(await healthcheck(undefined, async () => { throw new Error("offline"); })).toBe(1);
});

import { expect, test, vi } from "vitest";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { allowAll, staticTokens, hashToken } from "./auth.js";
import { ConfigurationError } from "./config.js";
import { UnauthenticatedError } from "./errors.js";

test("static auth requires the psr prefix even for a configured hash", async () => {
  const tokens = ["psr_current-token", "unprefixed-token"].map((secret, index) => ({
    name: `token-${index}`,
    hash: `sha256:${hashToken(secret).toString("hex")}`,
  }));
  const auth = staticTokens({ tokens });
  expect((await authorize(auth, "psr_current-token"))?.actor).toBe("token-0");
  await expect(authorize(auth, "unprefixed-token")).rejects.toThrow(UnauthenticatedError);
});

test("static auth preserves safe startup configuration errors", () => {
  const cases: Array<[Parameters<typeof staticTokens>[0], string]> =
    [
      [{ tokens: [] }, "AUTH_MODE=static requires tokens"],
      [
        {
          tokens: [
            { name: "one", plain: "psr_test-secret" },
            { name: "two", plain: "psr_test-secret" },
          ],
        },
        "Duplicate token credentials",
      ],
    ];
  for (const [config, message] of cases) {
    expect(() => staticTokens(config)).toThrow(
      expect.objectContaining({ constructor: ConfigurationError, message }),
    );
  }
});

test("the token file reloads on SIGHUP and mtime changes and retains the last valid tokens", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-token-reload-"));
  const tokensFile = join(root, "tokens.json");
  const writeTokens = (...names: string[]) =>
    writeFile(
      tokensFile,
      JSON.stringify(names.map((name) => ({ name, plain: `psr_test-${name}` }))),
    );
  await writeTokens("initial");

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const events: Array<string | number> = [];
  const auth = staticTokens({ tokensFile, logger: (_, { event }) => events.push(event) });
  t.onTestFinished(async () => {
    await auth.close?.();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });
  const authenticate = async (name: string) => (await authorize(auth, `psr_test-${name}`))?.actor;
  expect(await authenticate("initial")).toBe("initial");

  await writeTokens("initial", "signal");
  await expect(authenticate("signal")).rejects.toThrow(UnauthenticatedError);
  process.emit("SIGHUP");
  expect(await authenticate("signal")).toBe("signal");

  await writeTokens("initial", "signal", "poll");
  await utimes(tokensFile, 1000, 1000);
  await expect(authenticate("poll")).rejects.toThrow(UnauthenticatedError);
  vi.advanceTimersByTime(1000);
  expect(await authenticate("poll")).toBe("poll");

  await writeFile(tokensFile, "[invalid JSON");
  await utimes(tokensFile, 2000, 2000);
  vi.advanceTimersByTime(1000);
  expect(events.at(-1)).toBe("tokens_reload_failed");
  for (const name of ["initial", "signal", "poll"]) expect(await authenticate(name)).toBe(name);

  const app = new Hono();
  app.get("/", async (c) => {
    const read = {
      action: "identity.read",
      rpc: { service: "buf.registry.owner.v1.UserService", method: "GetCurrentUser" },
    } as const;
    expect(await auth.authorize(c, read)).toEqual({ actor: "initial" });
    await writeTokens("replacement");
    process.emit("SIGHUP");
    expect(await auth.authorize(c, read)).toEqual({ actor: "initial" });
    expect(await allowAll().authorize(c, {
      action: "module.delete", scope: "example", module: "widgets", visibility: "private",
      rpc: { service: "buf.registry.module.v1.ModuleService", method: "DeleteModules" },
    })).toEqual({ actor: "anonymous" });
    expect(await allowAll("operator").authorize(c, read)).toEqual({ actor: "operator" });
    return c.body(null, 204);
  });
  expect((await app.request("/", { headers: { Authorization: "Bearer psr_test-initial" } })).status).toBe(204);
  await expect(authenticate("initial")).rejects.toThrow(UnauthenticatedError);
  const listenerCount = process.listenerCount("SIGHUP");
  await auth.close?.();
  expect(process.listenerCount("SIGHUP")).toBe(listenerCount - 1);
  await writeTokens("after-close");
  await utimes(tokensFile, 3000, 3000);
  process.emit("SIGHUP");
  vi.advanceTimersByTime(1000);
  await expect(authenticate("after-close")).rejects.toThrow(UnauthenticatedError);
  expect(await authenticate("replacement")).toBe("replacement");
});

function authorize(auth: ReturnType<typeof staticTokens>, token: string) {
  const result = Promise.withResolvers<Awaited<ReturnType<typeof auth.authorize>>>();
  const app = new Hono();
  app.get("/", async (c) => {
    try {
      result.resolve(await auth.authorize(c, {
        action: "identity.read",
        rpc: { service: "buf.registry.owner.v1.UserService", method: "GetCurrentUser" },
      }));
    } catch (error) {
      result.reject(error);
    }
    return c.body(null, 204);
  });
  void app.request("/", { headers: { Authorization: `Bearer ${token}` } });
  return result.promise;
}

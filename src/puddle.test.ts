import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Code } from "@connectrpc/connect";
import {
  AmbiguousWriteError,
  ConditionalWriteUnsupportedError,
  ConflictError,
  DatabaseTooLargeError,
  DatabaseClosedError,
  RateLimitError,
  TransientStoreError,
  type ObjectStore,
  type PuddleEvent,
} from "@puddledb/puddle";
import { drizzle as drizzlePuddle } from "@puddledb/puddle/drizzle";
import { createBucket } from "@puddledb/puddle/node";
import { expect, test, vi } from "vitest";
import { allowAll, createRegistryApp, fromPuddleClient, migrate } from "./index.js";
import { puddle, sqlite } from "./node.js";
import { mapError } from "./rpc/errors.js";

function createMemoryStore(options: { enforceCas?: boolean } = {}) {
  const { enforceCas = true } = options;
  let simulateOutage = false;
  let outageStarted = false;
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  let version = 0;

  const puts: string[] = [];
  const store: ObjectStore = {
    async head(key) {
      if (outageStarted) throw new Error("Simulated network outage during head");
      const entry = objects.get(key);
      if (!entry) return null;
      return { etag: entry.etag, size: entry.body.byteLength };
    },
    async get(key, opts) {
      const entry = objects.get(key);
      if (!entry) return null;
      if (opts?.maxBytes !== undefined && entry.body.byteLength > opts.maxBytes) {
        throw new DatabaseTooLargeError(entry.body.byteLength, opts.maxBytes);
      }
      return { body: new Uint8Array(entry.body), etag: entry.etag };
    },
    async put(key, body, condition) {
      puts.push(key);
      const current = objects.get(key);
      if (enforceCas) {
        if ("ifNoneMatch" in condition && condition.ifNoneMatch === "*" && current) {
          throw new ConflictError("Precondition failed", { attempts: 1, lastEtag: current.etag });
        }
        if ("ifMatch" in condition && current?.etag !== condition.ifMatch) {
          throw new ConflictError("Precondition failed", {
            attempts: 1,
            lastEtag: current?.etag ?? null,
          });
        }
      }
      const etag = `v${++version}`;
      objects.set(key, { body: new Uint8Array(body), etag });
      if (simulateOutage) {
        outageStarted = true;
        throw new TransientStoreError("Simulated transport drop after commit");
      }
      return { etag };
    },
    async delete(key) {
      objects.delete(key);
    },
  };

  return {
    store,
    puts,
    setSimulateOutage(value: boolean) {
      simulateOutage = value;
    },
  };
}

async function rpc(
  registry: ReturnType<typeof createRegistryApp>,
  path: string,
  body: Record<string, unknown>,
) {
  const response = await registry.app.fetch(
    new Request(`http://localhost/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

for (const disk of [false, true] as const) {
  test(`Puddle-backed registry persists modules and commits (disk=${String(disk)})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "registry-puddle-"));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { store } = createMemoryStore();
    const database = await puddle({
      store,
      key: "_meta/registry.db",
      disk,
      verifyConditionalWrites: true,
    });
    const registry = createRegistryApp({
      database,
      storage: { type: "fs", rootDir: join(root, "blobs") },
      authorize: allowAll(),
      allowPublicModules: true,
    });
    t.onTestFinished(() => registry.close());

    expect((await registry.app.fetch(new Request("http://localhost/healthz"))).status).toBe(200);

    const created = await rpc(registry, "buf.registry.module.v1.ModuleService/CreateModules", {
      values: [{ ownerRef: { name: "acme" }, name: "widgets" }],
    });
    expect(created.status).toBe(200);

    const uploaded = await rpc(registry, "buf.registry.module.v1.UploadService/Upload", {
      contents: [
        {
          moduleRef: { name: { owner: "acme", module: "widgets" } },
          files: [
            {
              path: "widget.proto",
              content: Buffer.from('syntax = "proto3"; package acme.v1; message Widget {}').toString(
                "base64",
              ),
            },
          ],
        },
      ],
    });
    expect(uploaded.status).toBe(200);

    // Reopen from the same object store to prove persistence across restarts.
    const reopened = await puddle({ store, key: "_meta/registry.db", disk });
    const registry2 = createRegistryApp({
      database: reopened,
      storage: { type: "fs", rootDir: join(root, "blobs") },
      authorize: allowAll(),
      allowPublicModules: true,
    });
    t.onTestFinished(() => registry2.close());

    const fetched = await rpc(registry2, "buf.registry.module.v1.ModuleService/GetModules", {
      moduleRefs: [{ name: { owner: "acme", module: "widgets" } }],
    });
    expect(fetched.status).toBe(200);
    expect((fetched.json.modules as Array<{ name: string }>)[0]?.name).toBe("widgets");
  });
}

test("concurrent writes across two Puddle registry instances replay cleanly on conflict", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-puddle-conflict-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { store } = createMemoryStore();
  const db1 = await puddle({ store, key: "_meta/registry.db", maxStalenessMs: 0 });
  const db2 = await puddle({ store, key: "_meta/registry.db", maxStalenessMs: 0 });
  const r1 = createRegistryApp({
    database: db1,
    storage: { type: "fs", rootDir: join(root, "blobs") },
    authorize: allowAll(),
      allowPublicModules: true,
  });
  const r2 = createRegistryApp({
    database: db2,
    storage: { type: "fs", rootDir: join(root, "blobs") },
    authorize: allowAll(),
      allowPublicModules: true,
  });
  t.onTestFinished(async () => {
    await r1.close();
    await r2.close();
  });

  const [a, b] = await Promise.all([
    rpc(r1, "buf.registry.module.v1.ModuleService/CreateModules", {
      values: [{ ownerRef: { name: "acme" }, name: "alpha" }],
    }),
    rpc(r2, "buf.registry.module.v1.ModuleService/CreateModules", {
      values: [{ ownerRef: { name: "acme" }, name: "beta" }],
    }),
  ]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);

  const check = await rpc(r1, "buf.registry.module.v1.ModuleService/GetModules", {
    moduleRefs: [
      { name: { owner: "acme", module: "alpha" } },
      { name: { owner: "acme", module: "beta" } },
    ],
  });
  expect(check.status).toBe(200);
  expect((check.json.modules as Array<{ name: string }>).map((m) => m.name)).toStrictEqual([
    "alpha",
    "beta",
  ]);
});

test("AmbiguousWriteError during Upload preserves blobs and returns Unavailable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-puddle-ambiguous-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const blobsDir = join(root, "blobs");
  const mem = createMemoryStore();
  const database = await puddle({ store: mem.store, key: "_meta/registry.db" });
  const registry = createRegistryApp({
    database,
    storage: { type: "fs", rootDir: blobsDir },
    authorize: allowAll(),
      allowPublicModules: true,
  });
  t.onTestFinished(() => registry.close());

  const created = await rpc(registry, "buf.registry.module.v1.ModuleService/CreateModules", {
    values: [{ ownerRef: { name: "acme" }, name: "widgets" }],
  });
  expect(created.status).toBe(200);

  mem.setSimulateOutage(true);
  const failed = await rpc(registry, "buf.registry.module.v1.UploadService/Upload", {
    contents: [
      {
        moduleRef: { name: { owner: "acme", module: "widgets" } },
        files: [
          {
            path: "widget.proto",
            content: Buffer.from('syntax = "proto3"; package acme.v1; message Widget {}').toString(
              "base64",
            ),
          },
        ],
      },
    ],
  });
  expect(failed.status).toBe(503);
  expect(failed.json.code).toBe("unavailable");

  // Because the remote commit may have landed, uploaded blobs must remain intact.
  const commitsDir = join(blobsDir, "acme", "widgets");
  const commitIds = await readdir(commitsDir);
  expect(commitIds.length).toBe(1);
});

test("verifyConditionalWrites rejects stores without CAS, and sizeWarning/Infinity options work", async (t) => {
  const nonCas = createMemoryStore({ enforceCas: false });
  await expect(
    puddle({ store: nonCas.store, key: "_meta/registry.db", verifyConditionalWrites: true }),
  ).rejects.toThrow(ConditionalWriteUnsupportedError);

  const { store } = createMemoryStore();
  const events: PuddleEvent[] = [];
  const db = await puddle({
    store,
    key: "_meta/registry.db",
    maxDatabaseBytes: 256 * 1024,
    sizeWarningPercent: 1,
    logSizeWarnings: false,
    onEvent: (event) => events.push(event),
  });
  t.onTestFinished(() => db.close());
  expect(events.some((event) => event.type === "sizeWarning")).toBe(true);

  const unlimited = await puddle({
    store,
    key: "_meta/unlimited.db",
    maxDatabaseBytes: Infinity,
  });
  t.onTestFinished(() => unlimited.close());
});

test("mapError translates PuddleError subclasses to Connect status codes", () => {
  expect(mapError(new ConflictError("conflict", { attempts: 5, lastEtag: null })).code).toBe(
    Code.Aborted,
  );
  expect(mapError(new AmbiguousWriteError("ambiguous", { cause: new Error("net") })).code).toBe(
    Code.Unavailable,
  );
  expect(mapError(new RateLimitError()).code).toBe(Code.ResourceExhausted);
  expect(mapError(new TransientStoreError()).code).toBe(Code.Unavailable);
  expect(mapError(new DatabaseClosedError()).code).toBe(Code.Unavailable);
  expect(mapError(new DatabaseTooLargeError(100, 50)).code).toBe(Code.ResourceExhausted);
});

test("cold reopen and explicit migration perform no PUTs on a current schema", async (t) => {
  const { store, puts } = createMemoryStore();
  const options = { store, disk: false, verifyConditionalWrites: false };
  const first = await puddle(options);
  await first.close();
  expect(puts).toContain("_meta/registry.db");
  puts.length = 0;
  const reopened = await puddle(options);
  t.onTestFinished(() => reopened.close());
  expect(puts).toEqual([]);
  await migrate(drizzlePuddle(reopened.client));
  expect(puts).toEqual([]);
});

test("embedded migration opt-out keeps the snapshot untouched until explicitly migrated", async (t) => {
  const { store, puts } = createMemoryStore();
  const database = await puddle({ store, disk: false, migrate: false });
  t.onTestFinished(() => database.close());
  expect(puts).toEqual([]);
  await migrate(database.db);
  expect(puts).toEqual(["_meta/registry.db"]);
});

test("wraps an existing lazy bucket client and applies registry migrations", async (t) => {
  const { store, puts } = createMemoryStore();
  const bucket = createBucket({
    store,
    disk: false,
    initConnection: (conn) => conn.exec("PRAGMA foreign_keys = ON;"),
  });
  t.onTestFinished(() => bucket.close());
  const client = bucket.client("custom.db");
  const skipped = await fromPuddleClient(client, { migrate: false });
  expect(skipped.client).toBe(client);
  expect(puts).toEqual([]);
  const database = await fromPuddleClient(client);
  expect(puts).toEqual(["custom.db"]);
  expect(await database.db.all("SELECT * FROM __protorip_registry_migrations")).not.toHaveLength(0);
  await database.close();
});

test("upstream hits and unchanged label refreshes perform no Puddle snapshot PUTs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-puddle-cache-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = createRegistryApp({
    database: sqlite(":memory:"),
    storage: { type: "fs", rootDir: join(root, "source") },
    authorize: allowAll(),
  });
  t.onTestFinished(() => source.close());
  const name = { owner: "acme", module: "widgets" };
  expect((await rpc(source, "buf.registry.module.v1.ModuleService/CreateModules", {
    values: [{ ownerRef: { name: "acme" }, name: "widgets" }],
  })).status).toBe(200);
  expect((await rpc(source, "buf.registry.module.v1.UploadService/Upload", {
    contents: [{
      moduleRef: { name },
      files: [{
        path: "widget.proto",
        content: Buffer.from('syntax = "proto3"; message Widget {}').toString("base64"),
      }],
    }],
  })).status).toBe(200);
  const { store, puts } = createMemoryStore();
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    source.app.fetch(new Request(input, init)),
  );
  const destination = createRegistryApp({
    database: await puddle({ store, disk: false }),
    storage: { type: "fs", rootDir: join(root, "destination") },
    authorize: allowAll(),
    upstream: { allow: ["acme"], fetch, labelTtlMs: 60_000 },
  });
  t.onTestFinished(() => destination.close());
  const path = "buf.registry.module.v1.CommitService/GetCommits";
  const request = { resourceRefs: [{ name }] };
  const initial = await rpc(destination, path, request);
  expect(initial.status).toBe(200);
  const first = puts.length;
  const calls = fetch.mock.calls.length;
  expect(await rpc(destination, path, request)).toEqual(initial);
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(puts).toHaveLength(first);

  const timer = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  t.onTestFinished(() => timer.mockRestore());
  expect(await rpc(destination, path, request)).toEqual(initial);
  expect(fetch.mock.calls.length).toBeGreaterThan(calls);
  expect(puts).toHaveLength(first);
});

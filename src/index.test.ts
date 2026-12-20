import { DatabaseSync } from "node:sqlite";
import { expect, test, vi, type TestContext } from "vitest";
import { drizzleNode, sqlite } from "./node.js";
import {
  allowAll,
  createRegistryApp,
  createRegistryMiddleware,
  migrate,
  PermissionDeniedError,
  staticTokens,
  UnauthenticatedError,
} from "./index.js";

type RpcResult = {
  code?: string;
  commits: Array<{ id: string }>;
  labels: Array<{ name: string }>;
  modules: Array<{ id: string; visibility: string }>;
};

test("the core serves requests and closes its database adapter once", async () => {
  const client = new DatabaseSync(":memory:");
  try {
    client.exec("PRAGMA foreign_keys = ON");
    const db = drizzleNode(client);
    await migrate(db);
    let closeCalls = 0;
    const registry = createRegistryApp({
      database: {
        db,
        async close() {
          await Promise.resolve();
          closeCalls++;
        },
      },
      authorize: allowAll(),
      allowPublicModules: true,
      storage: { type: "fs", rootDir: "." },
    });
    try {
      const response = await registry.app.fetch(
        new Request("http://localhost/buf.registry.module.v1.ModuleService/CreateModules", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            values: [
              {
                ownerRef: { name: "example" },
                name: "widgets",
                visibility: "MODULE_VISIBILITY_PRIVATE",
              },
            ],
          }),
        }),
      );
      expect(response.status, await response.text()).toBe(200);
    } finally {
      await Promise.all([registry.close(), registry.close()]);
    }
    expect(closeCalls).toBe(1);
    expect(client.prepare("SELECT name FROM modules").get()?.name).toBe("widgets");
  } finally {
    client.close();
  }
});

test("resource-scoped lists and filtered downloads honor the full request", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "registry-scoped-rpcs-"));
  const registry = createRegistryApp({
    database: sqlite(":memory:"),
    authorize: allowAll(),
    allowPublicModules: true,
    storage: { type: "fs", rootDir: root },
  });
  async function rpc(service: string, method: string, body: object, status = 200) {
    const response = await registry.app.fetch(
      new Request(`http://localhost/buf.registry.module.v1.${service}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const result = (await response.json()) as RpcResult;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  }
  const moduleRef = { name: { owner: "example", module: "widgets" } };
  try {
    await rpc("ModuleService", "CreateModules", {
      values: [
        { ownerRef: { name: "example" }, name: "widgets", visibility: "MODULE_VISIBILITY_PRIVATE" },
      ],
    });
    const upload = (label: string, text: string) =>
      rpc("UploadService", "Upload", {
        contents: [
          {
            moduleRef,
            scopedLabelRefs: [{ name: label }],
            files: [
              { path: "widget.proto", content: Buffer.from(text).toString("base64") },
              { path: "LICENSE", content: Buffer.from("example license").toString("base64") },
            ],
          },
        ],
      });
    const first = await upload("release", 'syntax = "proto3"; message Widget {}');
    await upload("main", 'syntax = "proto3"; message Widget { string name = 1; }');
    const resourceRef = { id: first.commits[0].id };
    const commits = await rpc("CommitService", "ListCommits", { resourceRef });
    expect(commits.commits.map((commit) => commit.id)).toStrictEqual([resourceRef.id]);
    const labels = await rpc("LabelService", "ListLabels", { resourceRef });
    expect(labels.labels.map((label) => label.name)).toStrictEqual(["release"]);
    const error = await rpc(
      "DownloadService",
      "Download",
      {
        values: [{ resourceRef, fileTypes: ["FILE_TYPE_PROTO"], paths: ["LICENSE"] }],
      },
      404,
    );
    expect(error.code).toBe("not_found");
  } finally {
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("health checks bypass static authentication and report shutdown", async () => {
  const client = new DatabaseSync(":memory:");
  const registry = createRegistryApp({
    database: { db: drizzleNode(client), close() {} },
    authorize: staticTokens({ tokens: [{ name: "operator", plain: "psr_test-secret" }] }),
    storage: { type: "fs", rootDir: "." },
  });
  const health = (method = "GET") =>
    registry.app.fetch(new Request("http://localhost/healthz", { method }));
  try {
    const get = await health();
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("application/json");
    expect(await get.json()).toStrictEqual({ status: "ok" });
    const head = await health("HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const closing = registry.close();
    expect((await health()).status).toBe(503);
    expect((await health("HEAD")).status).toBe(503);
    const missing = await registry.app.fetch(new Request("http://localhost/missing"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
    await closing;
  } finally {
    await registry.close();
    client.close();
  }
});

test("health checks return 503 if the asynchronous database probe rejects", async () => {
  const client = new DatabaseSync(":memory:");
  const db = drizzleNode(client);
  vi.spyOn(db, "run").mockRejectedValue(new Error("Database unavailable"));
  const registry = createRegistryApp({
    database: { db, close: () => client.close() },
    authorize: allowAll(),
    allowPublicModules: true,
    storage: { type: "fs", rootDir: "." },
  });
  try {
    for (const method of ["GET", "HEAD"]) {
      const response = await registry.app.fetch(new Request("http://localhost/healthz", { method }));
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
    }
  } finally {
    await registry.close();
  }
});

test("health checks skip database queries when checkDatabaseHealth is false and report shutdown", async () => {
  const client = new DatabaseSync(":memory:");
  const db = drizzleNode(client);
  const run = vi.spyOn(db, "run");
  const registry = createRegistryApp({
    database: { db, close: () => client.close() },
    authorize: allowAll(),
    allowPublicModules: true,
    checkDatabaseHealth: false,
    storage: { type: "fs", rootDir: "." },
  });
  const health = () => registry.app.fetch(new Request("http://localhost/healthz"));
  try {
    const ok = await health();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toStrictEqual({ status: "ok" });
    expect(run).not.toHaveBeenCalled();
    const closing = registry.close();
    expect((await health()).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
    await closing;
    expect((await health()).status).toBe(503);
  } finally {
    await registry.close();
  }
});

async function s3Registry(t: TestContext) {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: S3rver } = await import("s3rver");
  const root = await mkdtemp(join(tmpdir(), "registry-races-"));
  const emulator = new S3rver({
    address: "127.0.0.1",
    port: 0,
    silent: true,
    directory: root,
    configureBuckets: [{ name: "registry" }],
  });
  let pause: { method: string; entered: () => void; released: Promise<void> } | undefined;
  emulator.middleware.unshift(async (ctx, next) => {
    if (pause?.method === ctx.method && !ctx.query["list-type"]) {
      const { entered, released } = pause;
      pause = undefined;
      entered();
      await released;
    }
    await next();
  });
  const { port } = await emulator.run();
  const registry = createRegistryApp({
    database: sqlite(":memory:"),
    authorize: allowAll(),
    allowPublicModules: true,
    storage: {
      type: "s3",
      bucket: "registry",
      endpoint: `http://127.0.0.1:${port}`,
      region: "us-east-1",
      accessKeyId: "S3RVER",
      secretAccessKey: "S3RVER",
      forcePathStyle: true,
    },
    logger() {},
  });
  t.onTestFinished(async () => {
    await registry.close();
    await emulator.close();
    await rm(root, { recursive: true, force: true });
  });
  async function rpc(service: string, method: string, body: object, status?: number) {
    const response = await registry.app.fetch(
      new Request(`http://localhost/buf.registry.module.v1.${service}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const result = (await response.json()) as RpcResult;
    if (status !== undefined) expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  }
  const moduleRef = { name: { owner: "example", module: "widgets" } };
  await rpc("ModuleService", "CreateModules", {
    values: [
      { ownerRef: { name: "example" }, name: "widgets", visibility: "MODULE_VISIBILITY_PRIVATE" },
    ],
  });
  return {
    rpc,
    moduleRef,
    async storedKeys() {
      const { objects } = await emulator.store.listObjects("registry", {});
      return objects.map(({ key }) => key).sort();
    },
    deleteStoredFile(key: string) {
      return emulator.store.deleteObject("registry", key);
    },
    upload(message = "Widget") {
      return rpc("UploadService", "Upload", {
        contents: [
          {
            moduleRef,
            files: [
              {
                path: "widget.proto",
                content: Buffer.from(`syntax = "proto3"; message ${message} {}`).toString("base64"),
              },
            ],
          },
        ],
      });
    },
    pauseNext(method: string) {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      pause = { method, entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
  };
}

async function beforeRelease<T>(operation: Promise<T>) {
  const { setTimeout } = await import("node:timers/promises");
  const timer = new AbortController();
  try {
    return await Promise.race([
      operation,
      setTimeout(5000, undefined, { signal: timer.signal }).then(() => {
        throw new Error("RPC did not finish while another RPC was waiting on storage");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

test("uploads overlap and a duplicate digest can be retried against the winning commit", async (t) => {
  const registry = await s3Registry(t);
  const gate = registry.pauseNext("PUT");
  const first = registry.upload();
  let winner, other;
  try {
    await beforeRelease(gate.entered);
    [winner, other] = await beforeRelease(
      Promise.all([registry.upload(), registry.upload("Other")]),
    );
  } finally {
    gate.release();
  }
  expect((await first).code).toBe("aborted");
  const winnerId = winner.commits[0].id;
  const otherId = other.commits[0].id;
  expect(winnerId).not.toBe(otherId);
  expect((await registry.upload()).commits[0].id).toBe(winnerId);
  expect(await registry.storedKeys()).toStrictEqual(
    [winnerId, otherId].map((id) => `example/widgets/${id}/files/widget.proto`).sort(),
  );
});

test("a download returns not_found when deletion removes a blob after listing", async (t) => {
  const registry = await s3Registry(t);
  const { commits } = await registry.upload();
  const gate = registry.pauseNext("GET");
  const download = registry.rpc("DownloadService", "Download", {
    values: [{ resourceRef: { id: commits[0].id } }],
  });
  try {
    await beforeRelease(gate.entered);
    const deletion = await beforeRelease(
      registry.rpc("ModuleService", "DeleteModules", { moduleRefs: [registry.moduleRef] }),
    );
    expect(deletion).toStrictEqual({});
  } finally {
    gate.release();
  }
  expect(await download).toStrictEqual({ code: "not_found", message: "Commit not found" });
});

test("a download fails when an existing commit has no stored files", async (t) => {
  const registry = await s3Registry(t);
  const { commits } = await registry.upload();
  const resourceRef = { id: commits[0].id };
  const files = await registry.storedKeys();
  expect(files.length).toBe(1);
  await registry.deleteStoredFile(files[0]);
  expect(await registry.storedKeys()).toStrictEqual([]);

  const error = await registry.rpc(
    "DownloadService",
    "Download",
    { values: [{ resourceRef }] },
    500,
  );
  expect(error.code).toBe("internal");
});

test("public reads honor module visibility and hide private owners from anonymous callers", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const rootDir = await mkdtemp(join(tmpdir(), "registry-public-"));
  t.onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const registry = createRegistryApp({
    database: sqlite(":memory:"),
    storage: { type: "fs", rootDir },
    allowPublicModules: true,
    authorize: staticTokens({
      allowPublicReads: true,
      tokens: [
        { name: "admin", plain: "psr_test-admin" },
        { name: "writer", plain: "psr_test-writer", role: "write", scopes: ["private-owner"] },
      ],
    }),
    logger() {},
  });
  t.onTestFinished(() => registry.close());

  async function rpc(method: string, body: object, token?: string, code?: string) {
    const response = await registry.app.fetch(
      new Request(`http://localhost/buf.registry.${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
    const result = (await response.json()) as RpcResult;
    if (code) expect(result.code, JSON.stringify(result)).toBe(code);
    else expect(response.status, JSON.stringify(result)).toBe(200);
    return result;
  }

  const create = "module.v1.ModuleService/CreateModules";
  const list = "module.v1.ModuleService/ListModules";
  const owners = "owner.v1.OwnerService/GetOwners";
  const upload = "module.v1.UploadService/Upload";
  const { modules } = await rpc(
    create,
    {
      values: [
        { ownerRef: { name: "public-owner" }, name: "dependency", visibility: 1 },
        { ownerRef: { name: "private-owner" }, name: "consumer" },
      ],
    },
    "psr_test-admin",
  );
  await rpc("owner.v1.UserService/GetCurrentUser", {}, undefined, "unauthenticated");
  const [dependency, consumer] = modules;
  expect(consumer.visibility).toBe("MODULE_VISIBILITY_PRIVATE");
  expect((await rpc(list, {})).modules.map(({ id }) => id)).toStrictEqual([dependency.id]);
  expect(
    (await rpc(list, { ownerRefs: [{ name: "public-owner" }] }, "psr_test-writer")).modules.map(
      ({ id }) => id,
    ),
  ).toStrictEqual([dependency.id]);
  for (const name of ["missing-owner", "private-owner"]) {
    await rpc(owners, { ownerRefs: [{ name }] }, undefined, "unauthenticated");
  }
  await rpc(owners, { ownerRefs: [{ name: "missing-owner" }] }, "psr_test-admin", "not_found");

  const file = (path: string, text: string) => ({
    path,
    content: Buffer.from(text).toString("base64"),
  });
  const { commits } = await rpc(
    upload,
    {
      contents: [
        {
          moduleRef: { id: dependency.id },
          files: [file("dependency.proto", 'syntax = "proto3"; message Dependency {}')],
        },
      ],
    },
    "psr_test-admin",
  );
  await rpc(
    upload,
    {
      depCommitIds: [commits[0].id],
      contents: [
        {
          moduleRef: { id: consumer.id },
          files: [
            file(
              "consumer.proto",
              'syntax = "proto3"; import "dependency.proto"; message Consumer { Dependency value = 1; }',
            ),
          ],
        },
      ],
    },
    "psr_test-writer",
  );
});

test("CreateModules enforces the configured owner allowlist", async (t) => {
  const registry = createRegistryApp({
    database: sqlite(":memory:"),
    authorize: allowAll(),
    allowPublicModules: true,
    storage: { type: "fs", rootDir: "." },
    allowedScopes: ["example"],
  });
  t.onTestFinished(() => registry.close());
  const createModule = (owner: string) =>
    registry.app.fetch(
      new Request("http://localhost/buf.registry.module.v1.ModuleService/CreateModules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          values: [
            { ownerRef: { name: owner }, name: "widgets", visibility: "MODULE_VISIBILITY_PRIVATE" },
          ],
        }),
      }),
    );
  const denied = await createModule("other");
  expect(denied.status).toBe(403);
  expect((await denied.json()).code).toBe("permission_denied");
  const allowed = await createModule("example");
  expect(allowed.status, await allowed.text()).toBe(200);
});

test("registry middleware isolates shutdown and passes typed host context to authorization", async (t) => {
  const { Hono } = await import("hono");
  const app = new Hono<{ Variables: { user: string } }>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const database = sqlite(":memory:");
  const closed = vi.fn();
  const registry = createRegistryMiddleware<{ Variables: { user: string } }>({
    database,
    storage: { type: "fs", rootDir: "." },
    authorize: {
      async authorize(c, req) {
        expect(req).toEqual({
          action: "identity.read",
          rpc: { service: "buf.alpha.registry.v1alpha1.AuthnService", method: "GetCurrentUser" },
        });
        entered.resolve();
        await release.promise;
        return { actor: c.get("user") };
      },
      close: closed,
    },
  });
  t.onTestFinished(async () => {
    release.resolve();
    await registry.close();
  });
  app.use(async (c, next) => {
    c.set("user", "host-user");
    await next();
  });
  app.use(registry.middleware);
  app.get("/healthz", (c) => c.text("host health"));
  app.get("/elsewhere", (c) => c.text("host route"));
  const whoami = async () =>
    app.request("/buf.alpha.registry.v1alpha1.AuthnService/GetCurrentUser", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

  expect(await registry.checkHealth()).toBe(true);
  const request = whoami();
  await Promise.race([
    entered.promise,
    request.then((res) => {
      throw new Error(`RPC returned status ${res.status} before calling the authorizer`);
    }),
  ]);
  const closing = registry.close();
  expect(await registry.checkHealth()).toBe(false);
  expect(await (await app.request("/healthz")).text()).toBe("host health");
  expect(await (await app.request("/elsewhere")).text()).toBe("host route");
  expect((await whoami()).status).toBe(503);
  expect(closed).not.toHaveBeenCalled();
  release.resolve();
  expect(await (await request).json()).toMatchObject({ user: { username: "host-user" } });
  await closing;
  expect(closed).toHaveBeenCalledTimes(1);
});

test("async authorization can distinguish registry actions and their resolved targets", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const rootDir = await mkdtemp(join(tmpdir(), "registry-auth-"));
  const database = sqlite(":memory:");
  const writeTransaction = vi.spyOn(database.db, "transaction");
  const registry = createRegistryApp({
    database,
    storage: { type: "fs", rootDir },
    logger() {},
    async authorize(c, req) {
      await Promise.resolve();
      const identity = c.req.header("x-test-identity");
      if (!identity) throw new UnauthenticatedError("Sign in");
      if (req.action === "identity.read" && identity === "guest") return;
      if ("module" in req && identity !== "owner" &&
          (req.scope !== "example" || req.module !== "widgets")) {
        throw new PermissionDeniedError("Module access denied");
      }
      switch (req.action) {
        case "module.create":
          expect(req.defaultLabelName).toBe("main");
          break;
        case "module.delete":
          throw new PermissionDeniedError("Deletion is disabled");
        case "module.update":
          if (req.changes.visibility === "public" && identity === "member") {
            throw new PermissionDeniedError("Keep this module private");
          }
          if (identity === "member") expect(req.changes).toEqual({ description: "updated" });
          break;
        case "module.upload":
          expect(writeTransaction).not.toHaveBeenCalled();
          expect(req.rpc).toEqual({ service: "buf.registry.module.v1.UploadService", method: "Upload" });
          if (identity === "restricted" && req.labels.some((name) => name === "main" || name === "release")) {
            throw new PermissionDeniedError("Upload targets a protected label");
          }
          return { actor: "audit-writer" };
        case "label.update":
          expect(writeTransaction).not.toHaveBeenCalled();
          expect(req.commitId).toMatch(/^[a-f0-9]{32}$/);
          if (identity === "restricted" && req.label === "release") {
            throw new PermissionDeniedError("Update targets a protected label");
          }
          return { actor: "audit-writer" };
        case "label.archive":
        case "label.unarchive":
          if (identity === "restricted" && req.label === "release") {
            throw new PermissionDeniedError(`${req.action} targets a protected label`);
          }
          break;
      }
      return { actor: identity };
    },
  });
  t.onTestFinished(async () => {
    await registry.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  async function rpc(method: string, body: object, identity?: string) {
    return registry.app.request(`/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(identity && { "x-test-identity": identity }) },
      body: JSON.stringify(body),
    });
  }
  const modules = "buf.registry.module.v1.ModuleService";
  const create = (name: string, identity: string, visibility = 2) =>
    rpc(`${modules}/CreateModules`, { values: [{ ownerRef: { name: "example" }, name, visibility }] }, identity);
  expect((await create("widgets", "member")).status).toBe(200);
  expect((await create("other", "owner")).status).toBe(200);
  expect(await (await create("public-widget", "owner", 1)).json()).toMatchObject({ code: "permission_denied" });
  const moduleRef = { name: { owner: "example", module: "widgets" } };
  const update = (changes: object, identity = "member") =>
    rpc(`${modules}/UpdateModules`, { values: [{ moduleRef, ...changes }] }, identity);
  expect(await (await update({ visibility: 1 })).json()).toMatchObject({
    code: "permission_denied",
    message: "Keep this module private",
  });
  expect(await (await update({ visibility: 1 }, "owner")).json()).toMatchObject({
    code: "permission_denied",
    message: "Public modules are disabled",
  });
  expect((await update({ description: "updated" })).status).toBe(200);
  const deletion = await rpc(`${modules}/DeleteModules`, { moduleRefs: [moduleRef] }, "member");
  expect(await deletion.json()).toMatchObject({ code: "permission_denied", message: "Deletion is disabled" });
  expect(await (await rpc(`${modules}/ListModules`, {})).json()).toMatchObject({ code: "unauthenticated" });
  expect((await (await rpc(`${modules}/ListModules`, {}, "member")).json()).modules)
    .toMatchObject([{ name: "widgets" }]);
  expect((await rpc(`${modules}/ListModules`, {}, "guest")).status).toBe(200);
  const whoami = "buf.registry.owner.v1.UserService/GetCurrentUser";
  expect(await (await rpc(whoami, {}, "guest")).json()).toMatchObject({ code: "unauthenticated" });
  expect(await (await rpc(whoami, {}, "member")).json()).toMatchObject({ user: { name: "member" } });

  writeTransaction.mockClear();
  const upload = (identity: string, scopedLabelRefs: object[] = []) =>
    rpc("buf.registry.module.v1.UploadService/Upload", {
      contents: [{
        moduleRef,
        scopedLabelRefs,
        files: [{
          path: "widget.proto",
          content: Buffer.from('syntax = "proto3"; message Widget {}').toString("base64"),
        }],
      }],
    }, identity);
  const response = await upload("member");
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  const commitId = result.commits[0].id;
  expect(writeTransaction).toHaveBeenCalledTimes(1);
  writeTransaction.mockClear();
  const labelService = "buf.registry.module.v1.LabelService";
  const assign = (labelRef: object, identity: string) =>
    rpc(`${labelService}/CreateOrUpdateLabels`, { values: [{ commitId, labelRef }] }, identity);
  const label = await assign({ name: { ...moduleRef.name, label: "release" } }, "member");
  const assigned = await label.json();
  expect(label.status, JSON.stringify(assigned)).toBe(200);
  expect(writeTransaction).toHaveBeenCalledTimes(1);
  writeTransaction.mockClear();
  const release = { id: assigned.labels[0].id };

  for (const refs of [[], [{ name: "release" }], [release]]) {
    const blocked = await upload("restricted", refs);
    expect(await blocked.json()).toMatchObject({
      code: "permission_denied",
      message: "Upload targets a protected label",
    });
  }
  const blockedAssignment = await assign(release, "restricted");
  expect(await blockedAssignment.json()).toMatchObject({
    code: "permission_denied",
    message: "Update targets a protected label",
  });
  for (const [method, action] of [["ArchiveLabels", "label.archive"], ["UnarchiveLabels", "label.unarchive"]]) {
    const blocked = await rpc(`${labelService}/${method}`, { labelRefs: [release] }, "restricted");
    expect(await blocked.json()).toMatchObject({
      code: "permission_denied",
      message: `${action} targets a protected label`,
    });
  }
  expect(writeTransaction).not.toHaveBeenCalled();
  expect(await database.db.all("SELECT created_by_user_id FROM commits")).toEqual([{ created_by_user_id: "audit-writer" }]);
  expect(await database.db.all("SELECT name, updated_by_user_id FROM labels ORDER BY name")).toEqual([
    { name: "main", updated_by_user_id: "audit-writer" },
    { name: "release", updated_by_user_id: "audit-writer" },
  ]);
});

test("invalid registry configuration disposes the authorizer and database", async () => {
  const authorizerClosed = Promise.withResolvers<void>();
  const databaseClosed = Promise.withResolvers<void>();
  const { db, close } = sqlite(":memory:");
  expect(() => createRegistryApp({
    database: { db, close() { close(); databaseClosed.resolve(); } },
    storage: { type: "fs", rootDir: "." },
    authorize: { ...allowAll(), close: authorizerClosed.resolve },
    limits: { maxFileBytes: 0 },
  })).toThrow("Limits must be positive integers");
  await Promise.all([authorizerClosed.promise, databaseClosed.promise]);
});

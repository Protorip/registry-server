import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { DownloadResponseSchema } from "./gen/buf/registry/module/v1/download_service_pb.js";
import { GetGraphResponseSchema } from "./gen/buf/registry/module/v1/graph_service_pb.js";
import { expect, test, vi, type TestContext } from "vitest";
import { allowAll, ConfigurationError, createRegistryApp, staticTokens, type RegistryConfig } from "./index.js";
import { sqlite } from "./node.js";

const moduleRef = { name: { owner: "source", module: "root" } };
const resourceRef = (ref?: string) => ({ name: { ...moduleRef.name, ref } });
const get = "module.v1.CommitService/GetCommits";
const admin = "psr_upstream-test-admin";
const limited = "psr_upstream-test-limited";

async function fixture(
  t: TestContext,
  options: Partial<NonNullable<RegistryConfig["upstream"]>> = {},
  sourcePublic = false,
) {
  const root = await mkdtemp(join(tmpdir(), "registry-upstream-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const start = (
    name: string,
    extra: Partial<RegistryConfig> = {},
  ) => {
    const registry = createRegistryApp({
      database: sqlite(join(root, name + ".db")),
      storage: { type: "fs", rootDir: join(root, name) },
      authorize: allowAll(),
      logger() {},
      ...extra,
    });
    t.onTestFinished(() => registry.close());
    return registry;
  };
  const source = start("source", { allowPublicModules: sourcePublic });
  const events: Record<string, string | number>[] = [];
  let transform = (_url: string, response: Response) => Promise.resolve(response);
  async function rpc(registry: typeof source, method: string, body: unknown, token?: string) {
    const response = await registry.app.request("/buf.registry." + method, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  for (const [owner, name] of [["source", "root"], ["hidden", "dep"]]) {
    expect((await rpc(source, "module.v1.ModuleService/CreateModules", {
      values: [{ ownerRef: { name: owner }, name, visibility: sourcePublic ? 1 : 2 }],
    })).status).toBe(200);
  }
  async function publish(owner: string, module: string, deps: string[], version: number) {
    const result = await rpc(source, "module.v1.UploadService/Upload", {
      depCommitIds: deps,
      contents: [{
        moduleRef: { name: { owner, module } },
        files: [{
          path: module + ".proto",
          content: Buffer.from('syntax = "proto3"; message Version' + version + ' {}').toString("base64"),
        }],
      }],
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body.commits[0].id as string;
  }
  const dep = await publish("hidden", "dep", [], 1);
  const id = await publish("source", "root", [dep], 1);
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return transform(request.url, await source.app.fetch(request));
  });
  function openCache(
    overrides: Partial<NonNullable<RegistryConfig["upstream"]>> = {},
    { allowPublicModules = true, name = "cache" } = {},
  ) {
    return start(name, {
      allowPublicModules,
      authorize: staticTokens({
        allowPublicReads: allowPublicModules,
        tokens: [{ name: "admin", plain: admin }, { name: "limited", plain: limited, scopes: ["local"] }],
      }),
      logger: (_, event) => events.push(event),
      upstream: { allow: ["source/root"], fetch, ...options, ...overrides },
    });
  }
  const cache = openCache();
  const observer = new DatabaseSync(join(root, "cache.db"), { readOnly: true });
  t.onTestFinished(() => observer.close());
  return {
    fetch, id, dep, publish, observer, events, openCache, rpc, start, root,
    setTransform: (callback: typeof transform) => { transform = callback; },
    read: (method: string, body: unknown, token?: string) => rpc(cache, method, body, token),
  };
}

test("an authorized named miss caches the upstream commit and its pinned dependency", async (t) => {
  const { openCache, rpc, fetch, id, dep } = await fixture(t, { token: admin });
  const cache = openCache({}, { allowPublicModules: false, name: "private-only" });
  const read = (method: string, body: unknown, token?: string) => rpc(cache, method, body, token);
  const request = { resourceRefs: [resourceRef()] };
  expect((await read(get, request)).body.code).toBe("unauthenticated");
  expect((await read(get, request, limited)).body.code).toBe("permission_denied");
  expect((await read(get, { resourceRefs: [{ id }] }, admin)).body.code).toBe("not_found");
  expect(fetch).not.toHaveBeenCalled();
  const first = await Promise.all([read(get, request, admin), read(get, request, admin)]);
  expect(first.map(({ body }) => body.commits?.[0]?.id)).toEqual([id, id]);
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/GetGraph"))).toHaveLength(1);
  expect((await read(get, { resourceRefs: [{ id: dep }] }, admin)).body.commits[0].id).toBe(dep);
  const calls = fetch.mock.calls.length;
  expect((await read(get, { resourceRefs: [{ name: { owner: "hidden", module: "dep" } }] }, admin)).body.code).toBe("not_found");
  expect(fetch).toHaveBeenCalledTimes(calls);
});

test("proxied visibility follows upstream module metadata gated by allowPublicModules", async (t) => {
  const req = { resourceRefs: [resourceRef()] };
  const ownerReq = { ownerRefs: [{ name: "source" }] };

  const publicUpstream = await fixture(t, { allow: ["source"], token: admin }, true);
  const publicCache = publicUpstream.openCache({}, { name: "public-cache" });
  expect((await publicUpstream.rpc(publicCache, get, req)).body.commits[0].id).toBe(publicUpstream.id);
  expect((await publicUpstream.rpc(publicCache, get, req, limited)).body.commits[0].id).toBe(publicUpstream.id);
  expect((await publicUpstream.rpc(publicCache, "owner.v1.OwnerService/GetOwners", ownerReq)).body.owners[0].organization.name)
    .toBe("source");

  const privateOnly = publicUpstream.openCache({}, { allowPublicModules: false, name: "private-only" });
  const callsBeforePrivateOnly = publicUpstream.fetch.mock.calls.length;
  expect((await publicUpstream.rpc(privateOnly, get, req)).body.code).toBe("unauthenticated");
  expect((await publicUpstream.rpc(privateOnly, get, req, limited)).body.code).toBe("permission_denied");
  expect(publicUpstream.fetch).toHaveBeenCalledTimes(callsBeforePrivateOnly);
  expect((await publicUpstream.rpc(privateOnly, get, req, admin)).body.commits[0].id).toBe(publicUpstream.id);

  const privateUpstream = await fixture(t, { allow: ["source"] }, false);
  const mixedCache = privateUpstream.openCache({}, { name: "mixed-cache" });
  expect((await privateUpstream.rpc(mixedCache, get, req)).body.code).toBe("unauthenticated");
  expect((await privateUpstream.rpc(mixedCache, get, req, limited)).body.code).toBe("permission_denied");
  expect((await privateUpstream.rpc(mixedCache, get, { resourceRefs: [{ name: { owner: "source", module: "missing" } }] })).body.code)
    .toBe("unauthenticated");
  expect((await privateUpstream.rpc(mixedCache, get, { resourceRefs: [{ name: { owner: "source", module: "missing" } }] }, admin)).body.code)
    .toBe("not_found");
  expect(privateUpstream.fetch.mock.calls.filter(([url]) => String(url).endsWith("/GetGraph"))).toHaveLength(0);
  expect((await privateUpstream.rpc(mixedCache, get, req, admin)).body.commits[0].id).toBe(privateUpstream.id);
});

test("mutable labels refresh, retain pinned commits, and serve stale on upstream failure", async (t) => {
  const { read, fetch, id, dep, publish, observer, setTransform, events } =
    await fixture(t, { labelTtlMs: 5_000 });
  let now = Date.now();
  const timer = vi.spyOn(Date, "now").mockImplementation(() => now);
  t.onTestFinished(() => timer.mockRestore());
  const req = { resourceRefs: [resourceRef()] };
  const resolve = async () => (await read(get, req, admin)).body.commits[0].id;
  const dataVersion = () => observer.prepare("PRAGMA data_version").get()?.data_version;

  expect(await resolve()).toBe(id);
  const firstVersion = dataVersion();
  const calls = fetch.mock.calls.length;
  expect(await resolve()).toBe(id);
  expect((await read(get, { resourceRefs: [resourceRef(id)] }, admin)).body.commits[0].id).toBe(id);
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(dataVersion()).toBe(firstVersion);

  now += 5_000;
  expect(await resolve()).toBe(id);
  expect(fetch.mock.calls.length).toBeGreaterThan(calls);
  expect(dataVersion()).toBe(firstVersion);
  const refreshCalls = fetch.mock.calls.length;
  expect(await resolve()).toBe(id);
  expect(fetch).toHaveBeenCalledTimes(refreshCalls);

  const second = await publish("source", "root", [dep], 2);
  now += 5_000;
  expect(await resolve()).toBe(second);
  expect((await read(get, { resourceRefs: [{ id }] }, admin)).body.commits[0].id).toBe(id);
  const secondVersion = dataVersion();

  setTransform(async () => new Response(null, { status: 503 }));
  now += 5_000;
  expect(await resolve()).toBe(second);
  expect(dataVersion()).toBe(secondVersion);
  expect(events).toContainEqual({ event: "upstream_label_stale", scope: "source", module: "root" });
});

test("all cache write targets are read-only by name or ID, including after an origin change", async (t) => {
  const { read, openCache, rpc, id, fetch } = await fixture(t);
  const moduleMethod = "module.v1.ModuleService/";
  const labelMethod = "module.v1.LabelService/";
  const labelRef = { name: { ...moduleRef.name, label: "main" } };
  const create = { values: [{ ownerRef: { name: "source" }, name: "root" }] };
  expect((await read(moduleMethod + "CreateModules", create)).body.code).toBe("unauthenticated");
  expect((await read(moduleMethod + "CreateModules", create, admin)).body.code).toBe("permission_denied");
  expect(fetch).not.toHaveBeenCalled();
  for (const module of ["root", "missing"]) {
    const body = { moduleRefs: [{ name: { owner: "source", module } }] };
    expect((await read(moduleMethod + "DeleteModules", body)).body.code).toBe("unauthenticated");
  }
  const response = await read(moduleMethod + "GetModules", { moduleRefs: [moduleRef] }, admin);
  const cachedModule = { id: response.body.modules[0].id };
  const label = (await read(labelMethod + "GetLabels", { labelRefs: [labelRef] }, admin)).body.labels[0];
  const cases: [string, object][] = [
    [moduleMethod + "UpdateModules", { values: [{ moduleRef: cachedModule, description: "changed" }] }],
    [moduleMethod + "DeleteModules", { moduleRefs: [cachedModule] }],
    ["module.v1.UploadService/Upload", { contents: [{
      moduleRef: cachedModule, files: [{ path: "ignored.proto", content: "YQ==" }],
    }] }],
    [labelMethod + "CreateOrUpdateLabels", { values: [{ labelRef, commitId: id }] }],
    [labelMethod + "ArchiveLabels", { labelRefs: [{ id: label.id }] }],
    [labelMethod + "UnarchiveLabels", { labelRefs: [labelRef] }],
  ];
  for (const [method, body] of cases) {
    expect((await read(method, body)).body.code, method).toBe("unauthenticated");
    expect((await read(method, body, admin)).body.code, method).toBe("permission_denied");
  }
  const switched = openCache({ url: "https://other.example" });
  const calls = fetch.mock.calls.length;
  expect((await rpc(switched, moduleMethod + "DeleteModules", { moduleRefs: [cachedModule] }, admin)).body.code)
    .toBe("permission_denied");
  expect((await rpc(switched, get, { resourceRefs: [{ id }] }, admin)).body.commits[0].id).toBe(id);
  expect((await rpc(switched, get, { resourceRefs: [resourceRef()] }, admin)).body.code).toBe("not_found");
  expect(fetch).toHaveBeenCalledTimes(calls);
});

for (const kind of ["digest", "cross-registry", "size", "depth"] as const) {
  test(`invalid upstream ${kind} leaves the complete graph unmaterialized`, async (t) => {
    const { read, observer, setTransform } = await fixture(t, kind === "depth" ? { maxGraphDepth: 1 } : {});
    setTransform(async (url, response) => {
      if (kind === "cross-registry" && url.endsWith("/GetGraph")) {
        const graph = fromBinary(GetGraphResponseSchema, new Uint8Array(await response.arrayBuffer()));
        graph.graph!.registryCommitIds.push({
          $typeName: "buf.registry.module.v1.Graph.RegistryCommitID", registry: "other.example", commitId: "x",
        });
        return new Response(Buffer.from(toBinary(GetGraphResponseSchema, graph)), { headers: response.headers });
      }
      if ((kind === "digest" || kind === "size") && url.endsWith("/Download")) {
        const download = fromBinary(DownloadResponseSchema, new Uint8Array(await response.arrayBuffer()));
        download.contents[0].files[0].content = new Uint8Array(kind === "size" ? 1024 * 1024 + 1 : 1);
        return new Response(Buffer.from(toBinary(DownloadResponseSchema, download)), { headers: response.headers });
      }
      return response;
    });
    const reply = await read(get, { resourceRefs: [resourceRef()] }, admin);
    expect(reply.body.code).toBe(kind === "size" ? "invalid_argument" : "failed_precondition");
    expect(observer.prepare("SELECT count(*) AS count FROM modules").get()?.count).toBe(0);
    expect(observer.prepare("SELECT count(*) AS count FROM commits").get()?.count).toBe(0);
  });
}

test("invalid origins and overlapping rules fail at startup while http and private origins succeed", () => {
  const start = (upstream: RegistryConfig["upstream"]) => createRegistryApp({
    upstream, allowedScopes: ["local"], authorize: allowAll(),
    database: sqlite(":memory:"), storage: { type: "fs", rootDir: "." },
  });
  for (const url of [
    "ftp://public.example", "https://user:pass@public.example", "https://public.example/prefix",
    "https://public.example?a=1", "https://public.example#frag", "not-a-url",
  ]) expect(() => start({ allow: ["source"], url })).toThrow(ConfigurationError);
  for (const url of ["http://127.0.0.1:8080", "https://10.0.0.1", "http://registry.internal"]) {
    const app = start({ allow: ["source"], url });
    void app.close();
  }
  for (const upstream of [
    { allow: [] }, { allow: ["local"] }, { allow: ["local/module"] },
  ]) expect(() => start(upstream)).toThrow(ConfigurationError);
});

test("rejects upstream redirects and enforces a deadline even if the injected fetch ignores abort", async (t) => {
  const { read, fetch, setTransform } = await fixture(t, { timeoutMs: 200 });
  const req = { resourceRefs: [resourceRef()] };
  setTransform(async () => Response.redirect("https://other.example", 302));
  expect((await read(get, req, admin)).body.code).toBe("failed_precondition");
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
  setTransform(() => new Promise(() => {}));
  expect((await read(get, req, admin)).body.code).toBe("unavailable");
});

test("local ownership wins and listing RPCs never fetch missing upstream refs", async (t) => {
  const { start, read, rpc, fetch } = await fixture(t, { allow: ["*"] });
  const local = start("cache");
  const create = "module.v1.ModuleService/CreateModules";
  const { body } = await rpc(local, create, { values: [{ ownerRef: { name: "source" }, name: "root" }] });
  expect((await read("module.v1.ModuleService/GetModules", { moduleRefs: [moduleRef] }, admin)).body.modules[0].id)
    .toBe(body.modules[0].id);
  expect((await read(get, { resourceRefs: [resourceRef()] }, admin)).body.code).toBe("not_found");
  expect((await read("module.v1.ModuleService/GetModules", {
    moduleRefs: [{ name: { owner: "source", module: "missing" } }],
  }, admin)).body.code).toBe("not_found");
  expect((await read("module.v1.ModuleService/ListModules", { ownerRefs: [{ name: "hidden" }] }, admin)).body.code)
    .toBe("not_found");
  expect((await read("module.v1.CommitService/ListCommits", { resourceRef: resourceRef("missing") }, admin)).body.code)
    .toBe("not_found");
  expect(fetch).not.toHaveBeenCalled();
});

test("GetOwners and GetResources materialize named refs while unknown bare IDs stay local", async (t) => {
  const { read, id, fetch } = await fixture(t);
  const owners = "owner.v1.OwnerService/GetOwners";
  const resources = "module.v1.ResourceService/GetResources";
  const missing = { id: "12345678123456781234567812345678" };
  expect((await read(owners, { ownerRefs: [missing] })).body.code).toBe("not_found");
  expect((await read("module.v1.ModuleService/GetModules", { moduleRefs: [missing] })).body.code).toBe("not_found");
  expect((await read("module.v1.DownloadService/Download", { values: [{ resourceRef: missing }] })).body.code)
    .toBe("not_found");
  expect((await read(owners, { ownerRefs: [{ name: "hidden" }] })).body.code).toBe("not_found");
  expect(fetch).not.toHaveBeenCalled();
  expect((await read(owners, { ownerRefs: [{ name: "source" }] }, admin)).body.owners[0].organization.name)
    .toBe("source");
  expect((await read(resources, { resourceRefs: [resourceRef("main")] }, admin)).body.resources[0].label.commitId)
    .toBe(id);
  expect((await read("module.v1.DownloadService/Download", {
    values: [{ resourceRef: resourceRef(id) }],
  }, admin)).body.contents[0].commit.id).toBe(id);
});

test("two upstream IDs with an identical digest remain distinct when a label moves", async (t) => {
  const { read, id, observer, root } = await fixture(t, { labelTtlMs: 5_000 });
  const req = { resourceRefs: [resourceRef()] };
  expect((await read(get, req, admin)).body.commits[0].id).toBe(id);
  const duplicate = "ffffffff00000000ffffffff00000000";
  await cp(join(root, "source", "source", "root", id), join(root, "source", "source", "root", duplicate), {
    recursive: true,
  });
  const db = new DatabaseSync(join(root, "source.db"));
  try {
    db.prepare("INSERT INTO commits SELECT ?, module_id, digest_type, digest_value, source_control_url, created_by_user_id, create_time FROM commits WHERE id = ?")
      .run(duplicate, id);
    db.prepare("INSERT INTO commit_dependencies SELECT ?, dep_commit_id, dep_registry, dep_owner, dep_module, dep_digest FROM commit_dependencies WHERE commit_id = ?")
      .run(duplicate, id);
    db.prepare("UPDATE labels SET commit_id = ? WHERE commit_id = ?").run(duplicate, id);
  } finally {
    db.close();
  }
  const timer = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
  t.onTestFinished(() => timer.mockRestore());
  expect((await read(get, req, admin)).body.commits[0].id).toBe(duplicate);
  expect((await read(get, { resourceRefs: [{ id }] }, admin)).body.commits[0].id).toBe(id);
  const rows = observer.prepare("SELECT DISTINCT digest_value FROM commits WHERE id IN (?, ?)").all(duplicate, id);
  expect(rows).toHaveLength(1);
});

test("listing authenticates private cached targets before rejecting disallowed names", async (t) => {
  const hidden = { owner: "hidden", module: "dep" };
  const { openCache, rpc, fetch } = await fixture(t, { token: admin });
  const destination = openCache();
  expect((await rpc(destination, get, { resourceRefs: [resourceRef()] }, admin)).status).toBe(200);
  const cases: [string, object][] = [
    ["module.v1.CommitService/ListCommits", { resourceRef: { name: hidden } }],
    ["module.v1.LabelService/ListLabels", { resourceRef: { name: hidden } }],
    ["module.v1.LabelService/ListLabelHistory", { labelRef: { name: { ...hidden, label: "main" } } }],
    ["module.v1.ModuleService/ListModules", { ownerRefs: [{ name: "hidden" }] }],
  ];
  const calls = fetch.mock.calls.length;
  for (const [method, body] of cases) {
    expect((await rpc(destination, method, body)).body.code, method).toBe("unauthenticated");
    expect((await rpc(destination, method, body, admin)).body.code, method).toBe("not_found");
  }
  expect(fetch).toHaveBeenCalledTimes(calls);
});

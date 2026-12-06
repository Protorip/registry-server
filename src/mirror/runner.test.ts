import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { describe, expect, test, type TestContext } from "vitest";
import type { RegistryConfig } from "../config.js";
import { GetGraphResponseSchema } from "../gen/buf/registry/module/v1/graph_service_pb.js";
import { ModuleVisibility } from "../gen/buf/registry/module/v1/module_pb.js";
import { ModuleService } from "../gen/buf/registry/module/v1/module_service_pb.js";
import { UploadService } from "../gen/buf/registry/module/v1/upload_service_pb.js";
import { createRegistryHandler } from "../index.js";
import { sqlite } from "../node.js";
import { createAuthInterceptor, type FetchFn } from "./client.js";
import { parseBufYaml, parseSourceRef, parseTargetRef } from "./refs.js";
import { mirrorModules } from "./runner.js";

interface TestRegistry {
  origin: string;
  host: string;
  handler: ReturnType<typeof createRegistryHandler>;
  rpcCalls: string[];
  adminClient: {
    modules: ReturnType<typeof createClient<typeof ModuleService>>;
    upload: ReturnType<typeof createClient<typeof UploadService>>;
  };
}

async function createTestRegistry(
  t: TestContext,
  host: string,
  auth: RegistryConfig["auth"] = { mode: "none" },
  adminToken?: string,
): Promise<TestRegistry> {
  const root = await mkdtemp(join(tmpdir(), "mirror-reg-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const handler = createRegistryHandler({
    database: sqlite(":memory:"),
    storage: { type: "fs", rootDir: root },
    auth,
    logger() {},
  });
  t.onTestFinished(() => handler.close());

  const origin = `http://${host}`;
  const rpcCalls: string[] = [];
  const localFetch: FetchFn = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    rpcCalls.push(new URL(req.url).pathname);
    return handler.fetch(req);
  };
  const transport = createConnectTransport({
    baseUrl: origin,
    useBinaryFormat: true,
    fetch: localFetch as typeof globalThis.fetch,
    interceptors: [createAuthInterceptor(adminToken)],
  });

  return {
    origin,
    host,
    handler,
    rpcCalls,
    adminClient: {
      modules: createClient(ModuleService, transport),
      upload: createClient(UploadService, transport),
    },
  };
}

function createRouterFetch(
  registries: TestRegistry[],
  options: {
    inject429OnceForPath?: string;
    overrideGraphRegistryCommitIds?: { registry: string; commitId: string }[];
  } = {},
): FetchFn {
  const byOrigin = new Map(registries.map((r) => [r.origin, r]));
  let injected429 = false;
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const reg = byOrigin.get(url.origin);
    if (!reg) {
      throw new Error(`Unexpected fetch origin: ${url.origin}`);
    }
    if (
      options.inject429OnceForPath &&
      url.pathname === options.inject429OnceForPath &&
      !injected429
    ) {
      injected429 = true;
      return new Response("Rate limit exceeded", {
        status: 429,
        headers: { "Retry-After": "0", "Content-Type": "text/plain" },
      });
    }
    reg.rpcCalls.push(url.pathname);
    if (
      options.overrideGraphRegistryCommitIds &&
      url.pathname === "/buf.registry.module.v1.GraphService/GetGraph"
    ) {
      const payload = toBinary(
        GetGraphResponseSchema,
        create(GetGraphResponseSchema, {
          graph: {
            commits: [],
            edges: [],
            registryCommitIds: options.overrideGraphRegistryCommitIds,
          },
        }),
      );
      return new Response(Buffer.from(payload), {
        status: 200,
        headers: { "Content-Type": "application/proto" },
      });
    }
    return reg.handler.fetch(req);
  };
}

const enc = (text: string) => new TextEncoder().encode(text);

async function seedModule(
  reg: TestRegistry,
  owner: string,
  module: string,
  files: Array<{ path: string; content: string }>,
  opts: {
    visibility?: ModuleVisibility;
    depCommitIds?: string[];
    label?: string;
    description?: string;
    url?: string;
  } = {},
) {
  await reg.adminClient.modules.createModules({
    values: [
      {
        ownerRef: { value: { case: "name", value: owner } },
        name: module,
        visibility: opts.visibility ?? ModuleVisibility.PUBLIC,
        description: opts.description ?? "",
        url: opts.url ?? "",
      },
    ],
  });
  return uploadRevision(reg, owner, module, files, opts);
}

async function uploadRevision(
  reg: TestRegistry,
  owner: string,
  module: string,
  files: Array<{ path: string; content: string }>,
  opts: { depCommitIds?: string[]; label?: string } = {},
) {
  const res = await reg.adminClient.upload.upload({
    depCommitIds: opts.depCommitIds ?? [],
    contents: [
      {
        moduleRef: { value: { case: "name", value: { owner, module } } },
        files: files.map((f) => ({ path: f.path, content: enc(f.content) })),
        scopedLabelRefs: opts.label ? [{ value: { case: "name", value: opts.label } }] : [],
        sourceControlUrl: "",
      },
    ],
  });
  return res.commits[0];
}

describe("mirrorModules integration", () => {
  test("mirrors a diamond DAG leaves-first and skips Download/Upload on unchanged cron re-run", async (t) => {
    const source = await createTestRegistry(t, "source.local");
    const target = await createTestRegistry(t, "target.local");
    const fetch = createRouterFetch([source, target]);

    const leaf = await seedModule(source, "googleapis", "googleapis", [
      {
        path: "google/type/date.proto",
        content: 'syntax = "proto3"; package google.type; message Date { int32 year = 1; }',
      },
      { path: "LICENSE", content: "Apache-2.0" },
    ]);
    const midA = await seedModule(
      source,
      "acme",
      "common",
      [
        {
          path: "acme/common/v1/common.proto",
          content:
            'syntax = "proto3"; package acme.common.v1; import "google/type/date.proto"; message Meta { google.type.Date d = 1; }',
        },
      ],
      { depCommitIds: [leaf.id] },
    );
    const midB = await seedModule(
      source,
      "acme",
      "money",
      [
        {
          path: "acme/money/v1/money.proto",
          content:
            'syntax = "proto3"; package acme.money.v1; import "google/type/date.proto"; message Money { google.type.Date d = 1; }',
        },
      ],
      { depCommitIds: [leaf.id] },
    );
    const root = await seedModule(
      source,
      "acme",
      "payments",
      [
        {
          path: "acme/payments/v1/payments.proto",
          content:
            'syntax = "proto3"; package acme.payments.v1; import "acme/common/v1/common.proto"; import "acme/money/v1/money.proto"; message Payment { acme.common.v1.Meta m = 1; acme.money.v1.Money x = 2; }',
        },
      ],
      { depCommitIds: [leaf.id, midA.id, midB.id], label: "v2" },
    );

    const first = await mirrorModules({
      source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme/payments:v2`)] },
      target: parseTargetRef(`${target.origin}/internal/payments-v2`),
      visibility: "private",
      fetch,
    });

    expect(first.createdModules).toBe(4);
    expect(first.uploadedCommits).toBe(4);
    expect(first.skippedCommits).toBe(0);
    expect(first.verifiedDigests).toBe(4);

    // Verify remapping: root -> internal/payments-v2, same-owner deps -> internal/*, external dep -> googleapis/googleapis
    const byTarget = new Map(first.modules.map((m) => [`${m.targetOwner}/${m.targetModule}`, m]));
    expect(byTarget.has("internal/payments-v2")).toBe(true);
    expect(byTarget.get("internal/payments-v2")!.label).toBe("v2");
    expect(byTarget.has("internal/common")).toBe(true);
    expect(byTarget.has("internal/money")).toBe(true);
    expect(byTarget.has("googleapis/googleapis")).toBe(true);
    expect(byTarget.get("googleapis/googleapis")!.b5DigestHex).toBe(
      Buffer.from(leaf.digest!.value).toString("hex"),
    );
    expect(byTarget.get("internal/payments-v2")!.b5DigestHex).toBe(
      Buffer.from(root.digest!.value).toString("hex"),
    );

    // Re-run: metadata-only pre-check skips DownloadService.Download and UploadService.Upload
    source.rpcCalls.length = 0;
    target.rpcCalls.length = 0;
    const second = await mirrorModules({
      source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme/payments:v2`)] },
      target: parseTargetRef(`${target.origin}/internal/payments-v2`),
      visibility: "private",
      fetch,
    });

    expect(second.createdModules).toBe(0);
    expect(second.uploadedCommits).toBe(0);
    expect(second.skippedCommits).toBe(4);
    expect(second.verifiedDigests).toBe(4);
    expect(source.rpcCalls).not.toContain("/buf.registry.module.v1.DownloadService/Download");
    expect(target.rpcCalls).not.toContain("/buf.registry.module.v1.UploadService/Upload");
    expect(target.rpcCalls).not.toContain("/buf.registry.module.v1.ModuleService/CreateModules");

    // Update only the root module on source; dependencies remain skipped and reused by depCommitIds
    await uploadRevision(
      source,
      "acme",
      "payments",
      [
        {
          path: "acme/payments/v1/payments.proto",
          content:
            'syntax = "proto3"; package acme.payments.v1; import "acme/common/v1/common.proto"; import "acme/money/v1/money.proto"; message Payment { acme.common.v1.Meta m = 1; acme.money.v1.Money x = 2; string id = 3; }',
        },
      ],
      { depCommitIds: [leaf.id, midA.id, midB.id], label: "v2" },
    );

    const third = await mirrorModules({
      source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme/payments:v2`)] },
      target: parseTargetRef(`${target.origin}/internal/payments-v2`),
      visibility: "private",
      fetch,
    });
    expect(third.createdModules).toBe(0);
    expect(third.uploadedCommits).toBe(1);
    expect(third.skippedCommits).toBe(3);
  });

  test("mirrors a whole scope, skips empty modules in scope, and enforces visibility rules", async (t) => {
    const source = await createTestRegistry(t, "source.local");
    const target = await createTestRegistry(
      t,
      "target.local",
      {
        mode: "static",
        tokens: [{ name: "admin", plain: "psr_target_admin" }],
        allowPublicModules: true,
      },
      "psr_target_admin",
    );
    const fetch = createRouterFetch([source, target]);

    const ext = await seedModule(
      source,
      "ext",
      "types",
      [
        {
          path: "ext/v1/types.proto",
          content: 'syntax = "proto3"; package ext.v1; message Tag {}',
        },
      ],
      { visibility: ModuleVisibility.PUBLIC },
    );
    await seedModule(
      source,
      "acme",
      "svc",
      [
        {
          path: "acme/svc/v1/svc.proto",
          content:
            'syntax = "proto3"; package acme.svc.v1; import "ext/v1/types.proto"; message Req { ext.v1.Tag t = 1; }',
        },
      ],
      { visibility: ModuleVisibility.PRIVATE, depCommitIds: [ext.id] },
    );
    // Empty module with 0 commits in acme scope
    await source.adminClient.modules.createModules({
      values: [
        {
          ownerRef: { value: { case: "name", value: "acme" } },
          name: "empty-placeholder",
          visibility: ModuleVisibility.PRIVATE,
        },
      ],
    });
    // Pre-create target acme/svc as PUBLIC to verify mirror never mutates existing visibility
    await target.adminClient.modules.createModules({
      values: [
        {
          ownerRef: { value: { case: "name", value: "acme" } },
          name: "svc",
          visibility: ModuleVisibility.PUBLIC,
        },
      ],
    });

    const warnings: string[] = [];
    const result = await mirrorModules({
      source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme`)] },
      target: parseTargetRef(target.origin),
      visibility: "preserve",
      toToken: "psr_target_admin",
      fetch,
      onProgress: (msg) => warnings.push(msg),
    });

    expect(warnings.some((w) => w.includes("empty-placeholder"))).toBe(true);
    expect(result.createdModules).toBe(1); // ext/types created; acme/svc already existed
    expect(result.uploadedCommits).toBe(2);

    const targetMods = await target.adminClient.modules.getModules({
      moduleRefs: [
        { value: { case: "name", value: { owner: "acme", module: "svc" } } },
        { value: { case: "name", value: { owner: "ext", module: "types" } } },
      ],
    });
    expect(targetMods.modules[0].visibility).toBe(ModuleVisibility.PUBLIC); // preserved existing!
    expect(targetMods.modules[1].visibility).toBe(ModuleVisibility.PUBLIC); // preserve mode copied PUBLIC!
  });

  test("supports --from-buf-yaml across multiple source registries and reports updated deps", async (t) => {
    const srcA = await createTestRegistry(t, "src-a.local");
    const srcB = await createTestRegistry(t, "src-b.local");
    const target = await createTestRegistry(t, "target.local");
    const fetch = createRouterFetch([srcA, srcB, target]);

    await seedModule(srcA, "googleapis", "googleapis", [
      {
        path: "google/rpc/status.proto",
        content: 'syntax = "proto3"; package google.rpc; message Status { int32 code = 1; }',
      },
    ]);
    const bCommit = await seedModule(srcB, "acme", "auth", [
      {
        path: "acme/auth/v1/auth.proto",
        content: 'syntax = "proto3"; package acme.auth.v1; message Token {}',
      },
    ]);

    const parsed = parseBufYaml(
      `version: v2\ndeps:\n  - ${srcA.origin}/googleapis/googleapis\n  - ${srcB.origin}/acme/auth:${bCommit.id}\n`,
    );

    const result = await mirrorModules({
      source: { kind: "buf-yaml", path: "buf.yaml", refs: parsed.deps },
      target: parseTargetRef(target.origin),
      visibility: "private",
      fetch,
    });

    expect(result.uploadedCommits).toBe(2);
    expect(result.updatedBufYamlDeps).toHaveLength(2);
    expect(result.updatedBufYamlDeps![0].to).toBe("target.local/googleapis/googleapis");
    const authTargetCommit = result.modules.find((m) => m.targetModule === "auth")!.targetCommitId;
    expect(result.updatedBufYamlDeps![1].to).toBe(`target.local/acme/auth:${authTargetCommit}`);
  });

  test("uses .netrc and BUF_TOKEN authentication and retries HTTP 429 with Retry-After", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mirror-auth-"));
    t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const netrcPath = join(dir, ".netrc");
    await writeFile(netrcPath, "machine src.local login reader password psr_src_read\n");

    const source = await createTestRegistry(
      t,
      "src.local",
      {
        mode: "static",
        tokens: [
          { name: "admin", plain: "psr_src_admin", role: "admin" },
          { name: "reader", plain: "psr_src_read", role: "read" },
        ],
        allowPublicModules: false,
      },
      "psr_src_admin",
    );
    const target = await createTestRegistry(
      t,
      "tgt.local",
      {
        mode: "static",
        tokens: [{ name: "admin", plain: "psr_tgt_admin", role: "admin" }],
        allowPublicModules: false,
      },
      "psr_tgt_admin",
    );

    await seedModule(
      source,
      "acme",
      "widgets",
      [{ path: "widget.proto", content: 'syntax = "proto3"; package acme.v1; message Widget {}' }],
      { visibility: ModuleVisibility.PRIVATE },
    );

    const fetch = createRouterFetch([source, target], {
      inject429OnceForPath: "/buf.registry.module.v1.DownloadService/Download",
    });

    const result = await mirrorModules({
      source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme/widgets`)] },
      target: parseTargetRef(target.origin),
      visibility: "private",
      env: {
        NETRC: netrcPath,
        BUF_TOKEN: "psr_tgt_admin@tgt.local",
      },
      fetch,
      retry: { maxRetries: 2, baseDelayMs: 5 },
    });

    expect(result.uploadedCommits).toBe(1);
    expect(result.createdModules).toBe(1);
  });

  test("rejects cross-registry source graphs and target module collisions", async (t) => {
    const source = await createTestRegistry(t, "src.local");
    const target = await createTestRegistry(t, "tgt.local");
    await seedModule(source, "acme", "alpha", [
      { path: "alpha.proto", content: 'syntax = "proto3"; package alpha.v1; message A {}' },
    ]);
    await seedModule(source, "other", "alpha", [
      { path: "beta.proto", content: 'syntax = "proto3"; package beta.v1; message B {}' },
    ]);

    await expect(
      mirrorModules({
        source: { kind: "refs", refs: [parseSourceRef(`${source.origin}/acme/alpha`)] },
        target: parseTargetRef(target.origin),
        visibility: "private",
        fetch: createRouterFetch([source, target], {
          overrideGraphRegistryCommitIds: [{ registry: "buf.build", commitId: "deadbeef" }],
        }),
      }),
    ).rejects.toThrow(/Single-registry source graphs only/);

    await expect(
      mirrorModules({
        source: {
          kind: "refs",
          refs: [
            parseSourceRef(`${source.origin}/acme/alpha`),
            parseSourceRef(`${source.origin}/other/alpha`),
          ],
        },
        target: parseTargetRef(`${target.origin}/internal`),
        visibility: "private",
        fetch: createRouterFetch([source, target]),
      }),
    ).rejects.toThrow(/Target path collision/);
  });
});

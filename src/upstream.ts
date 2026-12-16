import { Code, ConnectError } from "@connectrpc/connect";
import { timestampMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import { and, eq, isNull } from "drizzle-orm";
import type { Authorize } from "./auth.js";
import type { RegistryConfig, RegistryLogger } from "./config.js";
import { newId, type CommitRow, type LabelRow, type ModuleRow, type RegistryDb } from "./db.js";
import { computeB5Digest } from "./digest.js";
import { NotFoundError, PermissionDeniedError } from "./errors.js";
import type { Commit } from "./gen/buf/registry/module/v1/commit_pb.js";
import { DigestType } from "./gen/buf/registry/module/v1/digest_pb.js";
import type { File } from "./gen/buf/registry/module/v1/file_pb.js";
import type { Label } from "./gen/buf/registry/module/v1/label_pb.js";
import { ModuleState, ModuleVisibility, type Module } from "./gen/buf/registry/module/v1/module_pb.js";
import type { Owner } from "./gen/buf/registry/owner/v1/owner_pb.js";
import { chunk, createRegistryClients } from "./mirror/client.js";
import { commitDependencies, commits, labelEvents, labels, modules, scopes } from "./schema.js";
import { filePrefix, type BlobStore } from "./storage.js";
import { createRefs, findModuleLabel, moduleTarget, moduleVisibility, namedModule, type LabelRef, type ModuleRef, type OwnerRef, type ResourceRef, type ScopedLabelRef } from "./services/refs.js";
import { validateFilePaths, validateSizes } from "./upload-validation.js";
import { upstreamFetch, upstreamName, upstreamSettings, upstreamUnavailable } from "./upstream-transport.js";

const idPattern = /^[0-9a-f]{32}$/;
const maxClosureBytes = 128 * 1024 * 1024;
const notFound = () => new NotFoundError("Resource not found");
const invalidGraph = () => new ConnectError("Invalid upstream dependency graph", Code.FailedPrecondition);
const milliseconds = (time: Timestamp | undefined, fallback: number) => time ? timestampMs(time) : fallback;

async function upstreamCall<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ConnectError) {
      if (error.code === Code.NotFound || error.code === Code.PermissionDenied || error.code === Code.Unauthenticated)
        throw notFound();
      if (error.code === Code.Unavailable || error.code === Code.DeadlineExceeded)
        throw upstreamUnavailable();
      throw new ConnectError("Upstream registry rejected the request", error.code);
    }
    throw error;
  }
}

async function found<T>(promise: Promise<T>) {
  try {
    return await promise;
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
}

type ScopeRow = typeof scopes.$inferSelect;
type ModuleName = { owner: string; module: string };
type ResourceName = Extract<ResourceRef, { case: "name" }>["value"];

function ownerRow(owner: Owner | undefined, origin: string): ScopeRow {
  const value = owner?.value.value;
  if (!value || !idPattern.test(value.id) || !upstreamName.test(value.name))
    throw invalidGraph();
  const now = Date.now();
  return {
    id: value.id, slug: value.name, name: value.name,
    create_time: milliseconds(value.createTime, now), update_time: milliseconds(value.updateTime, now),
    upstream_origin: origin,
  };
}

export function createUpstream(
  db: RegistryDb,
  blobs: BlobStore,
  config: Pick<RegistryConfig, "upstream" | "allowedScopes" | "allowPublicModules" | "limits">,
  log: RegistryLogger,
) {
  const settings = upstreamSettings(config);
  const origin = settings?.origin.origin;
  const refs = createRefs(db);
  const clients = settings && createRegistryClients(settings.origin.origin, {
    token: settings.token, fetch: upstreamFetch(settings), retry: { maxRetries: 0 },
  });
  const fresh = new Map<string, { commit: string; time: number }>();
  function markFresh(id: string, commit: string) {
    if (fresh.size >= 10_000) fresh.delete(fresh.keys().next().value!);
    fresh.set(id, { commit, time: Date.now() });
  }
  const pending = new Map<string, Promise<void>>();
  const pendingModules = new Map<string, Promise<Module>>();
  let graphWork = Promise.resolve();

  function effectiveVisibility(mod: Module) {
    return config.allowPublicModules && mod.visibility === ModuleVisibility.PUBLIC
      ? ModuleVisibility.PUBLIC
      : ModuleVisibility.PRIVATE;
  }

  function fetchMetadata(name: ModuleName) {
    const key = `${name.owner}/${name.module}`;
    const existing = pendingModules.get(key);
    if (existing) return existing;
    const next = upstreamModule(name).finally(() => pendingModules.delete(key));
    pendingModules.set(key, next);
    return next;
  }

  function matches(owner: string, module?: string) {
    const allow = settings?.allow;
    return !!allow && (allow.has("*") || allow.has(owner) ||
      (module === undefined
        ? [...allow].some((rule) => rule.startsWith(owner + "/"))
        : allow.has(owner + "/" + module)));
  }

  function singleFlight(key: string, work: () => Promise<void>) {
    const existing = pending.get(key);
    if (existing) return existing;
    const next = work().finally(() => pending.delete(key));
    pending.set(key, next);
    return next;
  }

  function serialize(work: () => Promise<void>) {
    const next = graphWork.then(work);
    graphWork = next.catch(() => {});
    return next;
  }

  type Target = ReturnType<typeof moduleTarget>;
  type AuthorizeWrite = (target: Target, label?: string, mod?: ModuleRow) => ReturnType<Authorize>;

  async function assertWritable(
    ref: ModuleRef | LabelRef | undefined,
    authorize: AuthorizeWrite,
    kind: "module" | "label" = "module",
  ) {
    const label = kind === "label" && ref?.case === "id" ? await found(refs.label(ref)) : undefined;
    const mod = kind === "label" && ref?.case === "id" ? label?.mod
      : ref?.case === undefined ? undefined : await found(refs.module(ref));
    const name = ref?.case === "name" ? ref.value : undefined;
    const target = mod ? moduleTarget(mod)
      : name && { scope: name.owner, module: name.module, visibility: "private" as const };
    if (!target) return;
    const blocked = mod?.upstream_origin || matches(target.scope, target.module);
    if (!blocked && (mod || !settings)) return;
    await authorize(target, label?.label.name, mod);
    if (blocked) throw new PermissionDeniedError("Upstream modules are read-only");
  }

  async function assertCreateWritable(scope: string, module: string) {
    if (matches(scope, module) || (await found(refs.module(namedModule(scope, module))))?.upstream_origin)
      throw new PermissionDeniedError("Upstream modules are read-only");
  }

  async function assertUploadWritable(
    ref: ModuleRef | undefined,
    scopedLabels: (ScopedLabelRef | undefined)[],
    authorize: Authorize,
  ) {
    await assertWritable(ref, async (target, _, mod) => {
      const labels = [];
      for (const ref of scopedLabels) {
        if (ref?.case === "name") labels.push(ref.value);
        if (ref?.case === "id" && mod) {
          const label = await findModuleLabel(db, mod.id, ref.value);
          if (label) labels.push(label.name);
        }
      }
      if (!scopedLabels.length) labels.push(mod?.default_label_name ?? "main");
      return authorize({ action: "module.upload", ...target, labels });
    });
  }

  async function assertCommitWritable(id: string, authorize: AuthorizeWrite) {
    const result = await found(refs.commitById(id));
    if (result?.mod.upstream_origin || (result && matches(result.mod.slug, result.mod.name))) {
      await authorize(moduleTarget(result.mod));
      throw new PermissionDeniedError("Upstream modules are read-only");
    }
  }

  async function isLocalOwner(scope: ScopeRow) {
    if (!scope.upstream_origin) return true;
    return !!(await db.select({ id: modules.id }).from(modules)
      .where(and(eq(modules.scope_id, scope.id), isNull(modules.upstream_origin))).get());
  }

  async function owner(ref: OwnerRef | undefined, authorize: Authorize) {
    if (ref?.case === "id") {
      if (settings && !(await refs.owner(ref))) throw notFound();
      return;
    }
    if (ref?.case !== "name") return;
    const existing = await refs.owner(ref);
    if (existing && await isLocalOwner(existing)) return;
    if (!settings || !clients) {
      if (existing) throw notFound();
      return;
    }
    if (!matches(ref.value)) throw notFound();
    if (existing?.upstream_origin === origin) return;
    if (existing) throw notFound();
    await authorize({ action: "owner.read" });
    await authorize({ action: "owner.read", scope: ref.value, visibility: "private" });
    const key = ref.value;
    await singleFlight("owner:" + key, async () => {
      if (await refs.owner(ref)) return;
      const { owners } = await upstreamCall(clients.owners.getOwners({ ownerRefs: [{ value: ref }] }));
      const row = ownerRow(owners[0], settings.origin.origin);
      if (row.slug !== key) throw invalidGraph();
      await serialize(async () => {
        if (await refs.owner(ref)) return;
        await db.insert(scopes).values(row).onConflictDoNothing().run();
      });
    });
  }

  function moduleRow(mod: Module, scope: ScopeRow): ModuleRow {
    if (!settings || !idPattern.test(mod.id) || !upstreamName.test(mod.name) ||
        mod.ownerId !== scope.id || !mod.defaultLabelName || mod.defaultLabelName.length > 250)
      throw invalidGraph();
    const now = Date.now();
    return {
      id: mod.id, scope_id: scope.id, name: mod.name, slug: scope.slug,
      visibility: effectiveVisibility(mod),
      deprecated: mod.state === ModuleState.DEPRECATED ? 1 : 0,
      default_label_name: mod.defaultLabelName,
      description: mod.description || null, url: mod.url || null,
      create_time: milliseconds(mod.createTime, now), update_time: milliseconds(mod.updateTime, now),
      upstream_origin: scope.upstream_origin,
    };
  }

  async function upstreamModule(name: ModuleName) {
    const { modules } = await upstreamCall(clients!.modules.getModules({
      moduleRefs: [{ value: { case: "name", value: name } }],
    }));
    const mod = modules[0];
    if (!mod || mod.name !== name.module) throw notFound();
    return mod;
  }

  async function upstreamLabel(name: ModuleName, label: string) {
    const { labels } = await upstreamCall(clients!.labels.getLabels({
      labelRefs: [{ value: { case: "name", value: { ...name, label } } }],
    }));
    if (labels[0]?.name !== label) throw notFound();
    return labels[0];
  }

  async function readTarget(ref: ResourceName, mod: Module | undefined, mode: ReadMode, current?: ModuleRow) {
    if (!ref.child?.value) {
      if (!mod || mode === "module") return undefined;
      return { label: await upstreamLabel(ref, mod.defaultLabelName) };
    }
    const { case: kind, value } = ref.child;
    if (kind === "labelName") return { label: await upstreamLabel(ref, value) };
    const { resources } = await upstreamCall(clients!.resources.getResources({
      resourceRefs: [{ value: { case: "name", value: {
        owner: ref.owner, module: ref.module, child: ref.child,
      } } }],
    }));
    const result = resources[0]?.value;
    if (result?.case === "label" && result.value.name === value) return { label: result.value };
    if (result?.case === "commit" && result.value.id === value &&
        result.value.moduleId === (mod?.id ?? current?.id)) return { commit: result.value.id };
    throw notFound();
  }

  type ReadMode = "module" | "resource" | "commit";

  async function resource(ref: ResourceRef | ModuleRef | undefined, authorize: Authorize, mode: ReadMode) {
    if (ref?.case !== "name") return;
    const name: ResourceName = ref.value;
    const mod = await found(refs.module(ref));
    if (mod && !mod.upstream_origin) return;
    const scope = await refs.owner({ case: "name", value: name.owner });
    const namedCommit = name.child?.case === "ref" && idPattern.test(name.child.value);
    if (mod && namedCommit) {
      const cached = await found(refs.commitById(name.child!.value));
      if (cached?.mod.id === mod.id) return;
    }
    if (!settings || !clients) {
      if (mod) throw notFound();
      return;
    }
    if (!matches(name.owner, name.module)) throw notFound();
    if (scope && !scope.upstream_origin) return;
    if (scope && scope.upstream_origin !== origin) throw notFound();
    if (mod && (mode === "module" || (mode === "resource" && !name.child?.value))) return;

    const labelName = name.child?.value || mod?.default_label_name;
    const cached = mod && labelName
      ? (await found(refs.label({ case: "name", value: { ...name, label: labelName } })))?.label
      : undefined;
    function isFresh(label: LabelRow | undefined) {
      if (!label) return false;
      const last = fresh.get(label.id);
      const time = last?.commit === label.commit_id ? last.time : label.upstream_checked_at;
      return time != null && Date.now() - time < settings!.labelTtlMs;
    }
    if (isFresh(cached)) return;
    let prefetched: Module | undefined;
    if (mod) {
      await authorize({ action: "module.read", ...moduleTarget(mod) });
    } else if (!config.allowPublicModules) {
      await authorize({ action: "module.read", scope: name.owner, module: name.module, visibility: "private" });
    } else {
      try {
        prefetched = await fetchMetadata(name);
      } catch (error) {
        if (error instanceof NotFoundError) {
          await authorize({ action: "module.read", scope: name.owner, module: name.module, visibility: "private" });
        }
        throw error;
      }
      await authorize({
        action: "module.read",
        scope: name.owner,
        module: name.module,
        visibility: moduleVisibility(effectiveVisibility(prefetched)),
      });
    }
    const moduleOnly = mode === "module" || (mode === "resource" && !name.child?.value);
    const key = JSON.stringify([
      name.owner, name.module, name.child?.value,
      namedCommit ? "commit-or-label" : moduleOnly ? "module" : "label",
    ]);
    await singleFlight(key, async () => {
      try {
        const current = await found(refs.resource(ref, mode === "commit"));
        if (current && (moduleOnly || (current.row && !current.label) || isFresh(current.label))) return;
        const metadata = prefetched ?? (!mod || (!name.child?.value && mode === "commit")
          ? await fetchMetadata(name)
          : undefined);
        if (metadata && mod && metadata.id !== mod.id) throw invalidGraph();
        const target = moduleOnly
          ? await found(upstreamLabel(name, metadata!.defaultLabelName)).then((label) => label && { label })
          : await readTarget(name, metadata, mode, mod);
        const label = target && "label" in target ? target.label : undefined;
        const id = label?.commitId ?? (target && "commit" in target ? target.commit : undefined);
        const moduleId = metadata?.id ?? mod?.id;
        if (label && (label.moduleId !== moduleId || !idPattern.test(label.id))) throw invalidGraph();
        if (cached && label && cached.commit_id === label.commitId &&
            cached.name === label.name && cached.archive_time === (label.archiveTime ? timestampMs(label.archiveTime) : null)) {
          markFresh(cached.id, cached.commit_id);
          return;
        }
        await serialize(async () => {
          await persist(name, metadata, moduleId!, id, label);
        });
      } catch (error) {
        if (!cached || !(error instanceof ConnectError && error.code === Code.Unavailable)) throw error;
        log("warn", { event: "upstream_label_stale", scope: name.owner, module: name.module });
      }
    });
  }

  async function persist(name: ModuleName, rootModule: Module | undefined, moduleId: string, rootId?: string, label?: Label) {
    const cached = rootId ? await found(refs.commitById(rootId)) : undefined;
    if (cached) {
      const { mod } = cached;
      if (mod.id !== moduleId || mod.slug !== name.owner || mod.name !== name.module ||
          mod.upstream_origin !== origin || (label && label.ownerId !== mod.scope_id))
        throw invalidGraph();
      if (label) {
        await db.transaction(async (tx) => {
          if (rootModule) {
            const nextVisibility = effectiveVisibility(rootModule);
            if (mod.default_label_name !== rootModule.defaultLabelName || mod.visibility !== nextVisibility)
              await tx.update(modules).set({ default_label_name: rootModule.defaultLabelName, visibility: nextVisibility })
                .where(eq(modules.id, mod.id)).run();
          }
          await persistLabel(tx, mod, label);
        }, { behavior: "immediate" });
      }
      return;
    }
    const ordered = rootId ? await graph(rootId, moduleId) : [];
    const upstreamModules = new Map<string, Module>();
    if (rootModule) upstreamModules.set(rootModule.id, rootModule);
    const missingModules = [...new Set(ordered.map(({ commit }) => commit.moduleId))]
      .filter((id) => !upstreamModules.has(id));
    for (const ids of chunk(missingModules, 50)) {
      const result = await upstreamCall(clients!.modules.getModules({
        moduleRefs: ids.map((value) => ({ value: { case: "id", value } })),
      }));
      for (const mod of result.modules) if (ids.includes(mod.id)) upstreamModules.set(mod.id, mod);
    }
    if (!upstreamModules.has(moduleId)) throw invalidGraph();

    const upstreamScopes = new Map<string, ScopeRow>();
    for (const ids of chunk([...new Set([...upstreamModules.values()].map((mod) => mod.ownerId))], 50)) {
      const result = await upstreamCall(clients!.owners.getOwners({
        ownerRefs: ids.map((value) => ({ value: { case: "id", value } })),
      }));
      for (const owner of result.owners) {
        const row = ownerRow(owner, origin!);
        if (ids.includes(row.id)) upstreamScopes.set(row.id, row);
      }
    }
    const upstreamRows = new Map<string, ModuleRow>();
    for (const mod of upstreamModules.values()) {
      const scope = upstreamScopes.get(mod.ownerId);
      if (!scope) throw invalidGraph();
      upstreamRows.set(mod.id, moduleRow(mod, scope));
    }
    const root = upstreamRows.get(moduleId)!;
    if (root.slug !== name.owner || root.name !== name.module || (label && label.ownerId !== root.scope_id))
      throw invalidGraph();
    await checkCoordinates(db, upstreamScopes, upstreamRows);

    const prepared: { row: CommitRow; mod: ModuleRow; files: File[]; edges: Set<string> }[] = [];
    const verified = new Map<string, Uint8Array>();
    const coordinates = new Map<string, ModuleRow>();
    let totalBytes = 0;
    for (const { commit, edges, closure } of ordered) {
      const mod = upstreamRows.get(commit.moduleId);
      if (!mod || commit.digest?.type !== DigestType.B5 || commit.digest.value.length !== 64)
        throw invalidGraph();
      coordinates.set(commit.id, mod);
      const digest = Buffer.from(commit.digest.value).toString("hex");
      const existing = await found(refs.commitById(commit.id));
      if (existing) {
        if (existing.mod.upstream_origin !== origin || existing.mod.id !== mod.id ||
            existing.row.digest_type !== DigestType.B5 || existing.row.digest_value !== digest)
          throw invalidGraph();
        verified.set(commit.id, commit.digest.value);
        continue;
      }
      const result = await upstreamCall(clients!.download.download({
        values: [{ resourceRef: { value: { case: "id", value: commit.id } } }],
      }));
      const content = result.contents[0];
      if (content?.commit?.id !== commit.id || !content.files.length) throw invalidGraph();
      validateSizes(content.files, config.limits);
      validateFilePaths(content.files);
      totalBytes += content.files.reduce((bytes, file) => bytes + file.content.byteLength, 0);
      if (totalBytes > maxClosureBytes)
        throw new ConnectError("Upstream dependency files exceed the byte limit", Code.ResourceExhausted);
      const digestBytes = computeB5Digest(content.files, [...closure].map((id) => verified.get(id)!));
      if (!Buffer.from(digestBytes).equals(commit.digest.value))
        throw new ConnectError("Upstream B5 digest verification failed", Code.FailedPrecondition);
      verified.set(commit.id, digestBytes);
      prepared.push({
        mod, files: content.files, edges,
        row: {
          id: commit.id, module_id: mod.id, digest_type: DigestType.B5, digest_value: digest,
          create_time: milliseconds(commit.createTime, Date.now()),
          created_by_user_id: commit.createdByUserId || null,
          source_control_url: commit.sourceControlUrl || null,
        },
      });
    }

    for (const { mod, row, files } of prepared) {
      const prefix = filePrefix(mod, row.id);
      for (const { path, content } of files) await blobs.put(prefix + path, content);
    }
    await db.transaction(async (tx) => {
      await checkCoordinates(tx, upstreamScopes, upstreamRows);
      for (const scope of upstreamScopes.values()) await tx.insert(scopes).values(scope).onConflictDoNothing().run();
      for (const { slug: _, ...mod } of upstreamRows.values())
        await tx.insert(modules).values(mod).onConflictDoNothing().run();
      if (rootModule) await tx.update(modules).set({
        default_label_name: root.default_label_name,
        visibility: root.visibility,
      }).where(eq(modules.id, root.id)).run();
      for (const { row, edges } of prepared) {
        const existing = await tx.select().from(commits).where(eq(commits.id, row.id)).get();
        if (existing && (existing.module_id !== row.module_id || existing.digest_value !== row.digest_value))
          throw invalidGraph();
        if (existing) continue;
        await tx.insert(commits).values(row).run();
        for (const id of edges) {
          const dependency = coordinates.get(id)!;
          await tx.insert(commitDependencies).values({
            commit_id: row.id, dep_commit_id: id, dep_registry: settings!.origin.host,
            dep_owner: dependency.slug, dep_module: dependency.name,
            dep_digest: Buffer.from(verified.get(id)!).toString("hex"),
          }).run();
        }
      }
      if (label) await persistLabel(tx, root, label);
    }, { behavior: "immediate" });
    if (label) {
      const saved = (await refs.label({ case: "name", value: { ...name, label: label.name } })).label;
      markFresh(saved.id, saved.commit_id);
    }
  }

  async function checkCoordinates(tx: RegistryDb, scopeRows: Map<string, ScopeRow>, modRows: Map<string, ModuleRow>) {
    const local = createRefs(tx);
    for (const scope of scopeRows.values()) {
      const named = await local.owner({ case: "name", value: scope.slug });
      const byId = await local.owner({ case: "id", value: scope.id });
      if ((named && (named.id !== scope.id || named.upstream_origin !== origin)) ||
          (byId && (byId.slug !== scope.slug || byId.upstream_origin !== origin))) throw notFound();
    }
    for (const mod of modRows.values()) {
      const named = await found(local.module(namedModule(mod.slug, mod.name)));
      const byId = await found(local.module({ case: "id", value: mod.id }));
      if ((named && (named.id !== mod.id || named.upstream_origin !== origin)) ||
          (byId && (byId.slug !== mod.slug || byId.name !== mod.name || byId.upstream_origin !== origin)))
        throw notFound();
    }
  }

  async function graph(rootId: string, moduleId: string) {
    if (!idPattern.test(rootId)) throw invalidGraph();
    const { graph } = await upstreamCall(clients!.graph.getGraph({
      resourceRefs: [{ value: { case: "id", value: rootId } }],
    }));
    if (!graph || graph.registryCommitIds.length || graph.commits.length > settings!.maxGraphCommits ||
        graph.edges.length > graph.commits.length ** 2) throw invalidGraph();
    const nodes = new Map(graph.commits.map((commit) => [commit.id, { commit, edges: new Set<string>() }]));
    if (nodes.size !== graph.commits.length || nodes.get(rootId)?.commit.moduleId !== moduleId)
      throw invalidGraph();
    for (const commit of graph.commits) {
      if (!idPattern.test(commit.id) || !idPattern.test(commit.moduleId)) throw invalidGraph();
    }
    for (const edge of graph.edges) {
      const from = edge.fromNode?.commitId;
      const to = edge.toNode?.commitId;
      if (!from || !to || !nodes.has(from) || !nodes.has(to)) throw invalidGraph();
      nodes.get(from)!.edges.add(to);
    }

    const ordered: { commit: Commit; edges: Set<string>; closure: Set<string>; depth: number }[] = [];
    const visited = new Map<string, (typeof ordered)[number]>();
    const visiting = new Set<string>();
    function visit(id: string, depth: number): (typeof ordered)[number] {
      if (depth > settings!.maxGraphDepth || visiting.has(id)) throw invalidGraph();
      const existing = visited.get(id);
      if (existing) {
        if (depth + existing.depth - 1 > settings!.maxGraphDepth) throw invalidGraph();
        return existing;
      }
      visiting.add(id);
      const node = nodes.get(id)!;
      const closure = new Set<string>();
      let height = 1;
      for (const dep of node.edges) {
        const child = visit(dep, depth + 1);
        closure.add(dep);
        for (const transitive of child.closure) closure.add(transitive);
        height = Math.max(height, child.depth + 1);
      }
      const result = { ...node, closure, depth: height };
      visiting.delete(id);
      visited.set(id, result);
      ordered.push(result);
      return result;
    }
    visit(rootId, 1);
    if (visited.size !== nodes.size) throw invalidGraph();
    return ordered;
  }

  async function assertNamedModuleAllowed(ref: ModuleRef | ResourceRef | LabelRef | undefined, authorize: Authorize) {
    if (ref?.case !== "name") return;
    const mod = await found(refs.module(ref));
    if (!mod && settings) {
      await authorize({ action: "module.read", scope: ref.value.owner, module: ref.value.module, visibility: "private" });
    }
    if (mod?.upstream_origin && !matches(ref.value.owner, ref.value.module)) {
      await authorize({ action: "module.read", ...moduleTarget(mod) });
      throw notFound();
    }
  }

  async function assertNamedOwnerAllowed(ref: OwnerRef | undefined, authorize: Authorize) {
    if (ref?.case !== "name") return;
    const scope = await refs.owner(ref);
    if (!scope && settings) await authorize({ action: "owner.read", scope: ref.value, visibility: "private" });
    if (scope && !matches(ref.value) && !(await isLocalOwner(scope))) {
      const publicModule = await db.select({ id: modules.id }).from(modules)
        .where(and(eq(modules.scope_id, scope.id), eq(modules.visibility, ModuleVisibility.PUBLIC))).get();
      await authorize({ action: "owner.read", scope: ref.value, visibility: publicModule ? "public" : "private" });
      throw notFound();
    }
  }

  return {
    resource, owner, assertWritable, assertCreateWritable, assertUploadWritable, assertCommitWritable,
    assertNamedModuleAllowed, assertNamedOwnerAllowed,
  };
}

async function persistLabel(tx: RegistryDb, root: ModuleRow, label: Label) {
  const previous = await tx.select().from(labels)
    .where(and(eq(labels.module_id, root.id), eq(labels.name, label.name))).get();
  const now = Date.now();
  const row: LabelRow = {
    id: previous?.id ?? label.id, module_id: root.id, name: label.name, commit_id: label.commitId,
    archive_time: label.archiveTime ? timestampMs(label.archiveTime) : null,
    create_time: milliseconds(label.createTime, now), update_time: milliseconds(label.updateTime, now),
    updated_by_user_id: label.updatedByUserId || null, upstream_checked_at: now,
  };
  if (previous && (previous.update_time > row.update_time ||
      (previous.commit_id === row.commit_id && previous.archive_time === row.archive_time))) return;
  if (previous) await tx.update(labels).set(row).where(eq(labels.id, previous.id)).run();
  else await tx.insert(labels).values(row).run();
  if (previous?.commit_id !== row.commit_id) await tx.insert(labelEvents).values({
    id: newId(), label_id: row.id, commit_id: row.commit_id, action: "assign",
    user_id: row.updated_by_user_id, create_time: now,
  }).run();
}

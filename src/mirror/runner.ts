import { Code, ConnectError } from "@connectrpc/connect";
import { computeB5Digest } from "../digest.js";
import type { Commit } from "../gen/buf/registry/module/v1/commit_pb.js";
import { DigestType } from "../gen/buf/registry/module/v1/digest_pb.js";
import type { File } from "../gen/buf/registry/module/v1/file_pb.js";
import { ModuleVisibility, type Module } from "../gen/buf/registry/module/v1/module_pb.js";
import type { ResourceRef } from "../gen/buf/registry/module/v1/resource_pb.js";
import {
  chunk,
  createRegistryClients,
  mapWithConcurrency,
  type FetchFn,
  type RegistryClients,
  type RetryOptions,
} from "./client.js";
import { createCredentialResolver } from "./credentials.js";
import {
  resolveTargetCoordinates,
  validateTargetForSources,
  type SourceInput,
  type SourceModuleRef,
  type SourceRef,
  type SourceScopeRef,
  type TargetRef,
} from "./refs.js";

export type VisibilityMode = "private" | "public" | "preserve";

export interface MirrorOptions {
  source: SourceInput;
  target: TargetRef;
  visibility: VisibilityMode;
  fromToken?: string;
  toToken?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
  retry?: RetryOptions;
  concurrency?: number;
  onProgress?: (message: string) => void;
}

export interface MirroredModuleReport {
  sourceOrigin: string;
  sourceOwner: string;
  sourceModule: string;
  sourceCommitId: string;
  targetOwner: string;
  targetModule: string;
  targetCommitId: string;
  b5DigestHex: string;
  label: string;
  createdModule: boolean;
  status: "uploaded" | "skipped";
}

export interface UpdatedBufYamlDep {
  from: string;
  to: string;
}

export interface MirrorResult {
  modules: MirroredModuleReport[];
  createdModules: number;
  uploadedCommits: number;
  skippedCommits: number;
  verifiedDigests: number;
  updatedBufYamlDeps?: UpdatedBufYamlDep[];
}

interface RootModuleRequest {
  origin: string;
  host: string;
  owner: string;
  module: string;
  ref?: string;
  fromScope: boolean;
}

interface MirrorNode {
  key: string;
  origin: string;
  host: string;
  sourceCommit: Commit;
  sourceModule: Module;
  srcOwner: string;
  srcModule: string;
  targetOwner: string;
  targetModule: string;
  isRoot: boolean;
  explicitLabel?: string;
  targetLabel: string;
  directDeps: Set<string>;
  transitiveDeps: Set<string>;
  targetMod?: Module;
  createdModule: boolean;
  status?: "uploaded" | "skipped";
  targetCommitId?: string;
  files?: File[];
}

const DEFAULT_CONCURRENCY = 3;
const GRAPH_BATCH_SIZE = 20;
const METADATA_BATCH_SIZE = 50;
const PRECHECK_BATCH_SIZE = 25;
const CREATE_BATCH_SIZE = 20;
const DOWNLOAD_BATCH_SIZE = 20;
const LIST_PAGE_SIZE = 250;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function isHttpUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

function makeResourceRef(owner: string, module: string, ref?: string): ResourceRef {
  return {
    value: {
      case: "name",
      value: {
        owner,
        module,
        child: ref ? { case: "ref", value: ref } : { case: undefined },
      },
    },
  } as ResourceRef;
}

function makeLabelResourceRef(owner: string, module: string, label: string): ResourceRef {
  return {
    value: {
      case: "name",
      value: {
        owner,
        module,
        child: { case: "labelName", value: label },
      },
    },
  } as ResourceRef;
}

function moduleNameKey(owner: string, module: string): string {
  return `${owner}/${module}`;
}

async function listScopeModules(client: RegistryClients, owner: string): Promise<Module[]> {
  const modules: Module[] = [];
  let pageToken = "";
  do {
    const response = await client.modules.listModules({
      ownerRefs: [{ value: { case: "name", value: owner } }],
      pageSize: LIST_PAGE_SIZE,
      pageToken,
    });
    modules.push(...response.modules);
    pageToken = response.nextPageToken;
  } while (pageToken);
  return modules;
}

function computeTransitiveDeps(nodes: Map<string, MirrorNode>): void {
  const cache = new Map<string, Set<string>>();
  const visiting = new Set<string>();

  function visit(key: string): Set<string> {
    const cached = cache.get(key);
    if (cached) return cached;
    if (visiting.has(key)) {
      throw new Error(`Dependency cycle detected at ${key}`);
    }
    visiting.add(key);
    const node = nodes.get(key)!;
    const deps = new Set<string>();
    for (const depKey of node.directDeps) {
      deps.add(depKey);
      for (const transitive of visit(depKey)) {
        deps.add(transitive);
      }
    }
    visiting.delete(key);
    cache.set(key, deps);
    return deps;
  }

  for (const [key, node] of nodes) {
    node.transitiveDeps = visit(key);
  }
}

/**
 * Group nodes into topological waves (leaves first) so every dependency of wave `k`
 * appears in a wave `< k`.
 */
function buildTopologicalWaves(nodes: Map<string, MirrorNode>): MirrorNode[][] {
  const remaining = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  for (const key of nodes.keys()) {
    dependents.set(key, []);
  }
  for (const [key, node] of nodes) {
    remaining.set(key, new Set(node.directDeps));
    for (const depKey of node.directDeps) {
      dependents.get(depKey)!.push(key);
    }
  }
  const waves: MirrorNode[][] = [];
  let ready = [...remaining.entries()]
    .filter(([, deps]) => deps.size === 0)
    .map(([key]) => key)
    .sort();

  let processed = 0;
  while (ready.length > 0) {
    waves.push(ready.map((key) => nodes.get(key)!));
    processed += ready.length;
    const nextReady: string[] = [];
    for (const key of ready) {
      for (const dependentKey of dependents.get(key)!) {
        const deps = remaining.get(dependentKey)!;
        deps.delete(key);
        if (deps.size === 0) {
          nextReady.push(dependentKey);
        }
      }
    }
    ready = nextReady.sort();
  }
  if (processed !== nodes.size) {
    throw new Error("Dependency cycle detected in source graph");
  }
  return waves;
}

async function fetchExistingTargetModules(
  targetClient: RegistryClients,
  nodes: MirrorNode[],
  concurrency: number,
): Promise<void> {
  const batches = chunk(nodes, PRECHECK_BATCH_SIZE);
  await mapWithConcurrency(batches, concurrency, async (batch) => {
    try {
      const response = await targetClient.modules.getModules({
        moduleRefs: batch.map((n) => ({
          value: { case: "name", value: { owner: n.targetOwner, module: n.targetModule } },
        })),
      });
      batch.forEach((node, idx) => {
        node.targetMod = response.modules[idx];
      });
    } catch (error) {
      if (!(error instanceof ConnectError) || error.code !== Code.NotFound) {
        throw error;
      }
      await mapWithConcurrency(batch, concurrency, async (node) => {
        try {
          const single = await targetClient.modules.getModules({
            moduleRefs: [
              {
                value: {
                  case: "name",
                  value: { owner: node.targetOwner, module: node.targetModule },
                },
              },
            ],
          });
          node.targetMod = single.modules[0];
        } catch (singleError) {
          if (singleError instanceof ConnectError && singleError.code === Code.NotFound) {
            node.targetMod = undefined;
            return;
          }
          throw singleError;
        }
      });
    }
  });
}

async function precheckTargetCommits(
  targetClient: RegistryClients,
  nodes: MirrorNode[],
  concurrency: number,
): Promise<void> {
  const existing = nodes.filter((n) => n.targetMod !== undefined);
  for (const node of existing) {
    node.targetLabel = node.explicitLabel ?? (node.targetMod!.defaultLabelName || "main");
  }
  const batches = chunk(existing, PRECHECK_BATCH_SIZE);
  await mapWithConcurrency(batches, concurrency, async (batch) => {
    const checkCommit = (node: MirrorNode, targetCommit: Commit | undefined) => {
      if (
        targetCommit?.digest?.type === DigestType.B5 &&
        node.sourceCommit.digest?.type === DigestType.B5 &&
        bytesEqual(targetCommit.digest.value, node.sourceCommit.digest.value)
      ) {
        node.status = "skipped";
        node.targetCommitId = targetCommit.id;
      }
    };
    try {
      const response = await targetClient.commits.getCommits({
        resourceRefs: batch.map((n) =>
          makeLabelResourceRef(n.targetOwner, n.targetModule, n.targetLabel),
        ),
      });
      batch.forEach((node, idx) => checkCommit(node, response.commits[idx]));
    } catch (error) {
      if (!(error instanceof ConnectError) || error.code !== Code.NotFound) {
        throw error;
      }
      await mapWithConcurrency(batch, concurrency, async (node) => {
        try {
          const single = await targetClient.commits.getCommits({
            resourceRefs: [
              makeLabelResourceRef(node.targetOwner, node.targetModule, node.targetLabel),
            ],
          });
          checkCommit(node, single.commits[0]);
        } catch (singleError) {
          if (singleError instanceof ConnectError && singleError.code === Code.NotFound) {
            return;
          }
          throw singleError;
        }
      });
    }
  });
}

/**
 * Mirror modules or scopes from one or more source BSR registries to a target BSR registry.
 */
export async function mirrorModules(options: MirrorOptions): Promise<MirrorResult> {
  const concurrency = Math.max(1, Math.min(4, options.concurrency ?? DEFAULT_CONCURRENCY));
  validateTargetForSources(options.source, options.target);

  if (options.source.kind === "buf-yaml" && options.source.refs.length === 0) {
    options.onProgress?.(`No dependencies declared in ${options.source.path}; nothing to mirror.`);
    return {
      modules: [],
      createdModules: 0,
      uploadedCommits: 0,
      skippedCommits: 0,
      verifiedDigests: 0,
      updatedBufYamlDeps: [],
    };
  }

  const allSourceRefs: readonly SourceRef[] = options.source.refs;
  const sourceOrigins = new Map<string, string>();
  for (const ref of allSourceRefs) {
    sourceOrigins.set(ref.origin, ref.host);
  }

  const credentials = await createCredentialResolver({
    sourceHosts: [...sourceOrigins.values()],
    targetHost: options.target.host,
    fromToken: options.fromToken,
    toToken: options.toToken,
    env: options.env,
  });

  const sourceClients = new Map<string, RegistryClients>();
  for (const [origin, host] of sourceOrigins) {
    sourceClients.set(
      origin,
      createRegistryClients(origin, {
        token: credentials.resolveSourceToken(host),
        fetch: options.fetch,
        retry: options.retry,
      }),
    );
  }
  const targetClient = createRegistryClients(options.target.origin, {
    token: credentials.resolveTargetToken(),
    fetch: options.fetch,
    retry: options.retry,
  });

  // Expand scopes via ModuleService.ListModules and collect root module requests per origin.
  const rootOwnersByOrigin = new Map<string, Set<string>>();
  const rootsByOrigin = new Map<string, Map<string, RootModuleRequest>>();
  const ensureOriginMaps = (origin: string) => {
    if (!rootOwnersByOrigin.has(origin)) rootOwnersByOrigin.set(origin, new Set());
    if (!rootsByOrigin.has(origin)) rootsByOrigin.set(origin, new Map());
    return {
      owners: rootOwnersByOrigin.get(origin)!,
      roots: rootsByOrigin.get(origin)!,
    };
  };

  const scopeRefs = allSourceRefs.filter((r): r is SourceScopeRef => r.kind === "scope");
  const explicitModuleRefs = allSourceRefs.filter((r): r is SourceModuleRef => r.kind === "module");

  for (const modRef of explicitModuleRefs) {
    const { owners, roots } = ensureOriginMaps(modRef.origin);
    owners.add(modRef.owner);
    const key = moduleNameKey(modRef.owner, modRef.module);
    const prior = roots.get(key);
    if (prior && prior.ref !== modRef.ref) {
      throw new Error(
        `Conflicting refs requested for ${modRef.host}/${key}: "${prior.ref ?? "<default>"}" and "${modRef.ref ?? "<default>"}"`,
      );
    }
    roots.set(key, {
      origin: modRef.origin,
      host: modRef.host,
      owner: modRef.owner,
      module: modRef.module,
      ref: modRef.ref,
      fromScope: false,
    });
  }

  await mapWithConcurrency(scopeRefs, concurrency, async (scopeRef) => {
    const client = sourceClients.get(scopeRef.origin)!;
    const { owners, roots } = ensureOriginMaps(scopeRef.origin);
    owners.add(scopeRef.owner);
    const listed = await listScopeModules(client, scopeRef.owner);
    if (listed.length === 0) {
      options.onProgress?.(`Scope ${scopeRef.host}/${scopeRef.owner} has 0 modules.`);
      return;
    }
    for (const mod of listed) {
      const key = moduleNameKey(scopeRef.owner, mod.name);
      if (!roots.has(key)) {
        roots.set(key, {
          origin: scopeRef.origin,
          host: scopeRef.host,
          owner: scopeRef.owner,
          module: mod.name,
          fromScope: true,
        });
      }
    }
  });

  const singleTargetRoot =
    options.source.kind === "refs" &&
    options.source.refs.length === 1 &&
    options.source.refs[0].kind === "module"
      ? `${options.source.refs[0].origin}\0${options.source.refs[0].owner}/${options.source.refs[0].module}`
      : undefined;

  // Fetch single-registry transitive dependency graphs and metadata per source origin.
  const nodes = new Map<string, MirrorNode>();

  for (const [origin, rootMap] of rootsByOrigin) {
    const rootList = [...rootMap.values()];
    if (rootList.length === 0) continue;
    const client = sourceClients.get(origin)!;
    const commitsById = new Map<string, Commit>();
    const edges: Array<{ fromCommitId: string; toCommitId: string }> = [];

    const graphBatches = chunk(rootList, GRAPH_BATCH_SIZE);
    await mapWithConcurrency(graphBatches, concurrency, async (batch) => {
      const mergeGraph = (response: Awaited<ReturnType<RegistryClients["graph"]["getGraph"]>>) => {
        const graph = response.graph;
        if (!graph) return;
        if (graph.registryCommitIds.length > 0) {
          const external = graph.registryCommitIds
            .map((rc) => `${rc.registry}:${rc.commitId}`)
            .join(", ");
          throw new Error(
            `Single-registry source graphs only: ${sourceOrigins.get(origin)} returned cross-registry dependencies (${external})`,
          );
        }
        for (const commit of graph.commits) {
          commitsById.set(commit.id, commit);
        }
        for (const edge of graph.edges) {
          if (edge.fromNode?.commitId && edge.toNode?.commitId) {
            edges.push({
              fromCommitId: edge.fromNode.commitId,
              toCommitId: edge.toNode.commitId,
            });
          }
        }
      };

      try {
        const response = await client.graph.getGraph({
          resourceRefs: batch.map((r) => makeResourceRef(r.owner, r.module, r.ref)),
        });
        mergeGraph(response);
      } catch (error) {
        if (
          !(error instanceof ConnectError) ||
          error.code !== Code.NotFound ||
          !batch.some((r) => r.fromScope)
        ) {
          throw error;
        }
        // Scope expansion can include newly created modules with zero commits yet.
        await mapWithConcurrency(batch, concurrency, async (item) => {
          try {
            const response = await client.graph.getGraph({
              resourceRefs: [makeResourceRef(item.owner, item.module, item.ref)],
            });
            mergeGraph(response);
          } catch (itemError) {
            if (
              itemError instanceof ConnectError &&
              itemError.code === Code.NotFound &&
              item.fromScope
            ) {
              const list = await client.commits.listCommits({
                resourceRef: makeResourceRef(item.owner, item.module),
                pageSize: 1,
              });
              if (list.commits.length === 0) {
                options.onProgress?.(
                  `Skipping empty module ${item.host}/${item.owner}/${item.module} (no commits).`,
                );
                return;
              }
            }
            throw itemError;
          }
        });
      }
    });

    if (commitsById.size === 0) continue;

    // Fetch Module and Owner metadata in batches.
    const moduleIds = [...new Set([...commitsById.values()].map((c) => c.moduleId))];
    const moduleById = new Map<string, Module>();
    await mapWithConcurrency(chunk(moduleIds, METADATA_BATCH_SIZE), concurrency, async (ids) => {
      const response = await client.modules.getModules({
        moduleRefs: ids.map((id) => ({ value: { case: "id", value: id } })),
      });
      for (const mod of response.modules) {
        moduleById.set(mod.id, mod);
      }
    });

    const ownerIds = [...new Set([...moduleById.values()].map((m) => m.ownerId))];
    const ownerNameById = new Map<string, string>();
    await mapWithConcurrency(chunk(ownerIds, METADATA_BATCH_SIZE), concurrency, async (ids) => {
      const response = await client.owners.getOwners({
        ownerRefs: ids.map((id) => ({ value: { case: "id", value: id } })),
      });
      for (const owner of response.owners) {
        if (owner.value.case === "user" || owner.value.case === "organization") {
          ownerNameById.set(owner.value.value.id, owner.value.value.name);
        }
      }
    });

    const rootOwnersForOrigin = rootOwnersByOrigin.get(origin)!;
    const host = sourceOrigins.get(origin)!;

    for (const commit of commitsById.values()) {
      const mod = moduleById.get(commit.moduleId);
      if (!mod) {
        throw new Error(`Missing module metadata for module ID ${commit.moduleId}`);
      }
      const srcOwner = ownerNameById.get(mod.ownerId);
      if (!srcOwner) {
        throw new Error(`Missing owner metadata for owner ID ${mod.ownerId}`);
      }
      const srcModule = mod.name;
      const rootMatch = rootMap.get(moduleNameKey(srcOwner, srcModule));
      const isRoot = rootMatch !== undefined;
      const isSingleRootModule = singleTargetRoot === `${origin}\0${srcOwner}/${srcModule}`;
      const explicitLabel =
        rootMatch?.ref && rootMatch.ref !== commit.id ? rootMatch.ref : undefined;

      const coords = resolveTargetCoordinates({
        target: options.target,
        srcOwner,
        srcModule,
        isRoot,
        isSingleRootModule,
        rootOwnersForOrigin,
      });

      const nodeKey = `${origin}\0${commit.id}`;
      nodes.set(nodeKey, {
        key: nodeKey,
        origin,
        host,
        sourceCommit: commit,
        sourceModule: mod,
        srcOwner,
        srcModule,
        targetOwner: coords.owner,
        targetModule: coords.module,
        isRoot,
        explicitLabel,
        targetLabel: explicitLabel ?? (mod.defaultLabelName || "main"),
        directDeps: new Set(),
        transitiveDeps: new Set(),
        createdModule: false,
      });
    }

    for (const edge of edges) {
      const fromKey = `${origin}\0${edge.fromCommitId}`;
      const toKey = `${origin}\0${edge.toCommitId}`;
      if (!nodes.has(fromKey) || !nodes.has(toKey)) {
        throw new Error(
          `Incomplete dependency graph from ${host}: missing commit for edge ${edge.fromCommitId} -> ${edge.toCommitId}`,
        );
      }
      if (fromKey !== toKey) {
        nodes.get(fromKey)!.directDeps.add(toKey);
      }
    }
  }

  if (nodes.size === 0) {
    return {
      modules: [],
      createdModules: 0,
      uploadedCommits: 0,
      skippedCommits: 0,
      verifiedDigests: 0,
      ...(options.source.kind === "buf-yaml" ? { updatedBufYamlDeps: [] } : {}),
    };
  }

  // Check for target path collisions across distinct source commits.
  const targetOwnersModules = new Map<string, MirrorNode>();
  for (const node of nodes.values()) {
    const targetKey = moduleNameKey(node.targetOwner, node.targetModule);
    const existing = targetOwnersModules.get(targetKey);
    if (existing) {
      if (
        existing.origin === node.origin &&
        existing.srcOwner === node.srcOwner &&
        existing.srcModule === node.srcModule
      ) {
        throw new Error(
          `Conflicting commits for ${node.host}/${node.srcOwner}/${node.srcModule} in source graph: ${existing.sourceCommit.id} and ${node.sourceCommit.id}`,
        );
      }
      throw new Error(
        `Target path collision: both ${existing.host}/${existing.srcOwner}/${existing.srcModule} and ${node.host}/${node.srcOwner}/${node.srcModule} map to ${options.target.host}/${targetKey}`,
      );
    }
    targetOwnersModules.set(targetKey, node);
  }

  computeTransitiveDeps(nodes);
  const waves = buildTopologicalWaves(nodes);
  const orderedNodes = waves.flat();

  // Pre-check target modules & label head B5 digests before downloading anything.
  await fetchExistingTargetModules(targetClient, orderedNodes, concurrency);
  await precheckTargetCommits(targetClient, orderedNodes, concurrency);

  // Create any missing target modules without ever mutating existing modules' visibility.
  const missingModules = orderedNodes.filter((n) => n.targetMod === undefined);
  let createdModulesCount = 0;
  for (const batch of chunk(missingModules, CREATE_BATCH_SIZE)) {
    const response = await targetClient.modules.createModules({
      values: batch.map((n) => ({
        ownerRef: { value: { case: "name", value: n.targetOwner } },
        name: n.targetModule,
        visibility:
          options.visibility === "public"
            ? ModuleVisibility.PUBLIC
            : options.visibility === "preserve"
              ? n.sourceModule.visibility === ModuleVisibility.PUBLIC
                ? ModuleVisibility.PUBLIC
                : ModuleVisibility.PRIVATE
              : ModuleVisibility.PRIVATE,
        description: n.sourceModule.description,
        url: isHttpUrl(n.sourceModule.url) ? n.sourceModule.url : "",
        defaultLabelName: n.sourceModule.defaultLabelName || "main",
      })),
    });
    batch.forEach((node, idx) => {
      node.targetMod = response.modules[idx];
      node.createdModule = true;
      node.targetLabel = node.explicitLabel ?? (node.targetMod?.defaultLabelName || "main");
      createdModulesCount++;
    });
  }

  // Download only commits that were not skipped by the B5 digest pre-check.
  const toDownload = orderedNodes.filter((n) => n.status !== "skipped");
  const downloadBatches: Array<{ origin: string; nodes: MirrorNode[] }> = [];
  for (const origin of sourceOrigins.keys()) {
    const originNodes = toDownload.filter((n) => n.origin === origin);
    for (const batch of chunk(originNodes, DOWNLOAD_BATCH_SIZE)) {
      downloadBatches.push({ origin, nodes: batch });
    }
  }

  await mapWithConcurrency(downloadBatches, concurrency, async ({ origin, nodes: batch }) => {
    const client = sourceClients.get(origin)!;
    const response = await client.download.download({
      values: batch.map((n) => ({
        resourceRef: { value: { case: "id", value: n.sourceCommit.id } },
        fileTypes: [],
        paths: [],
        pathsAllowNotExist: false,
      })),
    });
    if (response.contents.length !== batch.length) {
      throw new Error(
        `Unexpected Download response count from ${sourceOrigins.get(origin)}: expected ${batch.length}, got ${response.contents.length}`,
      );
    }
    batch.forEach((node, idx) => {
      const content = response.contents[idx];
      if (content.commit && content.commit.id !== node.sourceCommit.id) {
        throw new Error(
          `Mismatched commit in Download response: expected ${node.sourceCommit.id}, got ${content.commit.id}`,
        );
      }
      node.files = content.files;
    });
  });

  // Verify downloaded B5 digests before uploading.
  for (const node of toDownload) {
    const files = node.files ?? [];
    const depDigests: Uint8Array[] = [];
    for (const depKey of node.transitiveDeps) {
      const dep = nodes.get(depKey)!;
      if (dep.sourceCommit.digest?.type !== DigestType.B5) {
        throw new Error(
          `Cannot verify B5 digest for ${node.srcOwner}/${node.srcModule}: dependency ${dep.srcOwner}/${dep.srcModule} lacks a B5 digest`,
        );
      }
      depDigests.push(dep.sourceCommit.digest.value);
    }
    const computed = computeB5Digest(
      files.map((file) => ({ path: file.path, content: file.content })),
      depDigests,
    );
    if (node.sourceCommit.digest?.type === DigestType.B5) {
      if (!bytesEqual(computed, node.sourceCommit.digest.value)) {
        throw new Error(
          `B5 digest verification failed for downloaded ${node.host}/${node.srcOwner}/${node.srcModule}@${node.sourceCommit.id}`,
        );
      }
    }
  }

  // Upload in topological waves (leaves first) so target depCommitIds are resolved.
  const targetCommitIdByKey = new Map<string, string>();
  for (const node of orderedNodes) {
    if (node.status === "skipped" && node.targetCommitId) {
      targetCommitIdByKey.set(node.key, node.targetCommitId);
    }
  }

  for (const wave of waves) {
    const waveUploads = wave.filter((n) => n.status !== "skipped");
    await mapWithConcurrency(waveUploads, concurrency, async (node) => {
      const depCommitIds = [
        ...new Set([...node.transitiveDeps].map((k) => targetCommitIdByKey.get(k)!)),
      ];
      const response = await targetClient.upload.upload({
        depCommitIds,
        contents: [
          {
            moduleRef: {
              value: {
                case: "name",
                value: { owner: node.targetOwner, module: node.targetModule },
              },
            },
            files: node.files ?? [],
            scopedLabelRefs: [{ value: { case: "name", value: node.targetLabel } }],
            sourceControlUrl: isHttpUrl(node.sourceCommit.sourceControlUrl)
              ? node.sourceCommit.sourceControlUrl
              : "",
          },
        ],
      });
      const uploadedCommit = response.commits[0];
      if (!uploadedCommit) {
        throw new Error(
          `Target registry did not return a commit for ${node.targetOwner}/${node.targetModule}`,
        );
      }
      if (
        uploadedCommit.digest?.type === DigestType.B5 &&
        node.sourceCommit.digest?.type === DigestType.B5 &&
        !bytesEqual(uploadedCommit.digest.value, node.sourceCommit.digest.value)
      ) {
        throw new Error(
          `Target B5 digest mismatch after uploading ${node.targetOwner}/${node.targetModule}`,
        );
      }
      node.targetCommitId = uploadedCommit.id;
      node.status = "uploaded";
      targetCommitIdByKey.set(node.key, uploadedCommit.id);
    });
  }

  const reports: MirroredModuleReport[] = orderedNodes.map((node) => ({
    sourceOrigin: node.origin,
    sourceOwner: node.srcOwner,
    sourceModule: node.srcModule,
    sourceCommitId: node.sourceCommit.id,
    targetOwner: node.targetOwner,
    targetModule: node.targetModule,
    targetCommitId: node.targetCommitId!,
    b5DigestHex:
      node.sourceCommit.digest?.type === DigestType.B5 ? toHex(node.sourceCommit.digest.value) : "",
    label: node.targetLabel,
    createdModule: node.createdModule,
    status: node.status!,
  }));

  let updatedBufYamlDeps: UpdatedBufYamlDep[] | undefined;
  if (options.source.kind === "buf-yaml") {
    const nodeByOriginMod = new Map<string, MirrorNode>();
    for (const node of orderedNodes) {
      nodeByOriginMod.set(`${node.origin}\0${node.srcOwner}/${node.srcModule}`, node);
    }
    updatedBufYamlDeps = options.source.refs.map((dep) => {
      const node = nodeByOriginMod.get(`${dep.origin}\0${dep.owner}/${dep.module}`)!;
      const from = `${dep.host}/${dep.owner}/${dep.module}${dep.ref ? `:${dep.ref}` : ""}`;
      let suffix = "";
      if (dep.ref) {
        suffix = dep.ref === node.sourceCommit.id ? `:${node.targetCommitId}` : `:${dep.ref}`;
      }
      const to = `${options.target.host}/${node.targetOwner}/${node.targetModule}${suffix}`;
      return { from, to };
    });
  }

  return {
    modules: reports,
    createdModules: createdModulesCount,
    uploadedCommits: reports.filter((m) => m.status === "uploaded").length,
    skippedCommits: reports.filter((m) => m.status === "skipped").length,
    verifiedDigests: reports.filter((m) => m.b5DigestHex !== "").length,
    updatedBufYamlDeps,
  };
}

import { parse as parseYaml } from "yaml";

export interface SourceModuleRef {
  kind: "module";
  origin: string;
  host: string;
  owner: string;
  module: string;
  ref?: string;
}

export interface SourceScopeRef {
  kind: "scope";
  origin: string;
  host: string;
  owner: string;
}

export type SourceRef = SourceModuleRef | SourceScopeRef;

export interface TargetRef {
  origin: string;
  host: string;
  owner?: string;
  module?: string;
}

export type SourceInput =
  | { kind: "refs"; refs: SourceRef[] }
  | { kind: "buf-yaml"; path: string; refs: SourceModuleRef[] };

function parseRegistryUrl(
  raw: string,
  kind: "source" | "target",
): { url: URL; segments: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${kind} reference: value must not be empty`);
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (
    schemeMatch &&
    schemeMatch[1].toLowerCase() !== "http" &&
    schemeMatch[1].toLowerCase() !== "https"
  ) {
    throw new Error(
      `Invalid ${kind} reference "${raw}": only http:// and https:// schemes are supported`,
    );
  }
  const normalized = schemeMatch ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`Invalid ${kind} reference "${raw}"`);
  }
  if (!url.host || url.username || url.password || url.search || url.hash) {
    throw new Error(
      `Invalid ${kind} reference "${raw}": unexpected query, fragment, or credentials`,
    );
  }
  const pathname = url.pathname.replace(/^\/+|\/+$/g, "");
  const segments = pathname ? pathname.split("/") : [];
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid ${kind} reference "${raw}": malformed path`);
  }
  return { url, segments };
}

/**
 * Parse a cp-style source registry reference (`<host>/<owner>` or `<host>/<owner>/<module>[:<ref>]`).
 */
export function parseSourceRef(raw: string): SourceRef {
  const { url, segments } = parseRegistryUrl(raw, "source");
  if (segments.length === 1) {
    const [owner] = segments;
    if (owner.includes(":")) {
      throw new Error(
        `Invalid source reference "${raw}": ':ref' is only valid on a module reference, not a scope`,
      );
    }
    return {
      kind: "scope",
      origin: url.origin,
      host: url.host,
      owner,
    };
  }
  if (segments.length === 2) {
    const [owner, modulePart] = segments;
    if (owner.includes(":")) {
      throw new Error(`Invalid source reference "${raw}": owner "${owner}" cannot contain ':'`);
    }
    const colonIdx = modulePart.indexOf(":");
    if (colonIdx === -1) {
      return {
        kind: "module",
        origin: url.origin,
        host: url.host,
        owner,
        module: modulePart,
      };
    }
    const module = modulePart.slice(0, colonIdx);
    const ref = modulePart.slice(colonIdx + 1);
    if (!module || !ref || ref.includes(":")) {
      throw new Error(`Invalid source reference "${raw}": malformed module ':ref' suffix`);
    }
    return {
      kind: "module",
      origin: url.origin,
      host: url.host,
      owner,
      module,
      ref,
    };
  }
  throw new Error(
    `Invalid source reference "${raw}": expected <host>/<owner> or <host>/<owner>/<module>[:<ref>]`,
  );
}

/**
 * Parse a cp-style target registry reference (`<host>`, `<host>/<owner>`, or `<host>/<owner>/<module>`).
 */
export function parseTargetRef(raw: string): TargetRef {
  const { url, segments } = parseRegistryUrl(raw, "target");
  if (segments.some((segment) => segment.includes(":"))) {
    throw new Error(`Invalid target reference "${raw}": target cannot include a ':ref' suffix`);
  }
  if (segments.length === 0) {
    return { origin: url.origin, host: url.host };
  }
  if (segments.length === 1) {
    return { origin: url.origin, host: url.host, owner: segments[0] };
  }
  if (segments.length === 2) {
    return { origin: url.origin, host: url.host, owner: segments[0], module: segments[1] };
  }
  throw new Error(
    `Invalid target reference "${raw}": expected <host>, <host>/<owner>, or <host>/<owner>/<module>`,
  );
}

/**
 * Validate that a target `host/owner/module` path is only used for a single source module.
 */
export function validateTargetForSources(source: SourceInput, target: TargetRef): void {
  if (target.module === undefined) return;
  const isSingleModule =
    source.kind === "refs" && source.refs.length === 1 && source.refs[0].kind === "module";
  if (!isSingleModule) {
    throw new Error(
      `Target module path "${target.host}/${target.owner}/${target.module}" is only allowed when mirroring a single source module (not scopes, multiple refs, or --from-buf-yaml)`,
    );
  }
}

/**
 * Parse v1 or v2 `buf.yaml` content and extract its `deps:` module references.
 */
export function parseBufYaml(
  content: string,
  filePath = "buf.yaml",
): { version: "v1" | "v2"; deps: SourceModuleRef[] } {
  let doc: unknown;
  try {
    doc = parseYaml(content);
  } catch (error) {
    throw new Error(
      `Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`Invalid ${filePath}: expected a YAML mapping`);
  }
  const record = doc as Record<string, unknown>;
  if (record.version !== "v1" && record.version !== "v2") {
    throw new Error(`Unsupported or missing version in ${filePath}: expected version "v1" or "v2"`);
  }
  const rawDeps = record.deps;
  if (rawDeps === undefined || rawDeps === null) {
    return { version: record.version, deps: [] };
  }
  if (!Array.isArray(rawDeps)) {
    throw new Error(`Invalid ${filePath}: "deps" must be a list of module references`);
  }
  const deps = rawDeps.map((entry, idx) => {
    if (typeof entry !== "string") {
      throw new Error(`Invalid ${filePath}: deps[${idx}] must be a string`);
    }
    const parsed = parseSourceRef(entry);
    if (parsed.kind !== "module") {
      throw new Error(
        `Invalid dependency "${entry}" in ${filePath}: expected <host>/<owner>/<module>[:<ref>]`,
      );
    }
    return parsed;
  });
  return { version: record.version, deps };
}

/**
 * Compute target `(owner, module)` coordinates, keeping external transitive dependencies
 * at their original `owner/module` when remapping a root owner/module.
 */
export function resolveTargetCoordinates(params: {
  target: TargetRef;
  srcOwner: string;
  srcModule: string;
  isRoot: boolean;
  isSingleRootModule: boolean;
  rootOwnersForOrigin: ReadonlySet<string>;
}): { owner: string; module: string } {
  const { target, srcOwner, srcModule, isRoot, isSingleRootModule, rootOwnersForOrigin } = params;
  if (target.module !== undefined && isSingleRootModule) {
    return { owner: target.owner!, module: target.module };
  }
  if (target.owner !== undefined) {
    if (isRoot || rootOwnersForOrigin.has(srcOwner)) {
      return { owner: target.owner, module: srcModule };
    }
    return { owner: srcOwner, module: srcModule };
  }
  return { owner: srcOwner, module: srcModule };
}

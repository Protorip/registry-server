import { describe, expect, test } from "vitest";
import {
  parseBufYaml,
  parseSourceRef,
  parseTargetRef,
  resolveTargetCoordinates,
  validateTargetForSources,
} from "./refs.js";

describe("parseSourceRef", () => {
  test("defaults to https:// and parses module, pinned ref, and scope forms", () => {
    expect(parseSourceRef("protos.rip/googleapis/googleapis")).toStrictEqual({
      kind: "module",
      origin: "https://protos.rip",
      host: "protos.rip",
      owner: "googleapis",
      module: "googleapis",
    });
    expect(parseSourceRef("buf.build/acme/payments:v2")).toStrictEqual({
      kind: "module",
      origin: "https://buf.build",
      host: "buf.build",
      owner: "acme",
      module: "payments",
      ref: "v2",
    });
    expect(parseSourceRef("http://127.0.0.1:8080/acme/")).toStrictEqual({
      kind: "scope",
      origin: "http://127.0.0.1:8080",
      host: "127.0.0.1:8080",
      owner: "acme",
    });
    expect(parseSourceRef("127.0.0.1:8080/acme/widgets")).toStrictEqual({
      kind: "module",
      origin: "https://127.0.0.1:8080",
      host: "127.0.0.1:8080",
      owner: "acme",
      module: "widgets",
    });
  });

  test("rejects :ref on scope, unsupported schemes, and malformed paths", () => {
    expect(() => parseSourceRef("buf.build/acme:v2")).toThrow(/not a scope/);
    expect(() => parseSourceRef("ftp://buf.build/acme/widgets")).toThrow(
      /http:\/\/ and https:\/\//,
    );
    expect(() => parseSourceRef("buf.build/acme/widgets:")).toThrow(/malformed/);
    expect(() => parseSourceRef("buf.build")).toThrow(/expected <host>\/<owner>/);
    expect(() => parseSourceRef("buf.build/a/b/c")).toThrow(/expected <host>\/<owner>/);
    expect(() => parseSourceRef("buf.build/acme/widgets?x=1")).toThrow(/query/);
  });
});

describe("parseTargetRef and validateTargetForSources", () => {
  test("parses host, host/owner, and host/owner/module target refs", () => {
    expect(parseTargetRef("http://127.0.0.1:8080")).toStrictEqual({
      origin: "http://127.0.0.1:8080",
      host: "127.0.0.1:8080",
    });
    expect(parseTargetRef("registry.internal/internal")).toStrictEqual({
      origin: "https://registry.internal",
      host: "registry.internal",
      owner: "internal",
    });
    expect(parseTargetRef("registry.internal/internal/payments")).toStrictEqual({
      origin: "https://registry.internal",
      host: "registry.internal",
      owner: "internal",
      module: "payments",
    });
    expect(() => parseTargetRef("registry.internal/internal/payments:v2")).toThrow(/:ref/);
  });

  test("allows target host/owner/module only for a single source module", () => {
    const singleModule = parseSourceRef("buf.build/acme/payments");
    const scope = parseSourceRef("buf.build/acme");
    const targetMod = parseTargetRef("registry.internal/internal/payments-v2");
    const targetScope = parseTargetRef("registry.internal/internal");

    expect(() =>
      validateTargetForSources({ kind: "refs", refs: [singleModule] }, targetMod),
    ).not.toThrow();
    expect(() => validateTargetForSources({ kind: "refs", refs: [scope] }, targetMod)).toThrow(
      /single source module/,
    );
    expect(() =>
      validateTargetForSources({ kind: "refs", refs: [singleModule, scope] }, targetMod),
    ).toThrow(/single source module/);
    expect(() =>
      validateTargetForSources(
        { kind: "buf-yaml", path: "buf.yaml", refs: [singleModule as never] },
        targetMod,
      ),
    ).toThrow(/single source module/);
    expect(() =>
      validateTargetForSources(
        { kind: "buf-yaml", path: "buf.yaml", refs: [singleModule as never] },
        targetScope,
      ),
    ).not.toThrow();
  });
});

describe("parseBufYaml", () => {
  test("parses v1 and v2 buf.yaml deps and rejects invalid configs", () => {
    const v1 = parseBufYaml(
      `version: v1\nname: buf.build/acme/app\ndeps:\n  - buf.build/googleapis/googleapis\n  - protos.rip/acme/common:v1\n`,
    );
    expect(v1.version).toBe("v1");
    expect(
      v1.deps.map((d) => `${d.host}/${d.owner}/${d.module}${d.ref ? `:${d.ref}` : ""}`),
    ).toStrictEqual(["buf.build/googleapis/googleapis", "protos.rip/acme/common:v1"]);

    const v2Empty = parseBufYaml("version: v2\nmodules:\n  - path: proto\n");
    expect(v2Empty).toStrictEqual({ version: "v2", deps: [] });

    expect(() => parseBufYaml("version: v2\ndeps:\n  - buf.build/acme\n")).toThrow(
      /Invalid dependency/,
    );
    expect(() => parseBufYaml("deps:\n  - buf.build/a/b\n")).toThrow(/version/);
  });
});

describe("resolveTargetCoordinates", () => {
  test("preserves external transitive owner/module when remapping root owner or module", () => {
    const targetMod = parseTargetRef("registry.internal/internal/payments-v2");
    const rootOwners = new Set(["acme"]);

    expect(
      resolveTargetCoordinates({
        target: targetMod,
        srcOwner: "acme",
        srcModule: "payments",
        isRoot: true,
        isSingleRootModule: true,
        rootOwnersForOrigin: rootOwners,
      }),
    ).toStrictEqual({ owner: "internal", module: "payments-v2" });

    expect(
      resolveTargetCoordinates({
        target: targetMod,
        srcOwner: "acme",
        srcModule: "common",
        isRoot: false,
        isSingleRootModule: false,
        rootOwnersForOrigin: rootOwners,
      }),
    ).toStrictEqual({ owner: "internal", module: "common" });

    expect(
      resolveTargetCoordinates({
        target: targetMod,
        srcOwner: "googleapis",
        srcModule: "googleapis",
        isRoot: false,
        isSingleRootModule: false,
        rootOwnersForOrigin: rootOwners,
      }),
    ).toStrictEqual({ owner: "googleapis", module: "googleapis" });
  });
});

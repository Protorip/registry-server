import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  createCredentialResolver,
  loadNetrcTokens,
  parseBufTokenEnv,
  parseNetrc,
} from "./credentials.js";

describe("parseBufTokenEnv and parseNetrc", () => {
  test("parses multi-host and bare BUF_TOKEN values", () => {
    const multi = parseBufTokenEnv("tok1@protos.rip, tok2@127.0.0.1:8080");
    expect(multi.hostTokens.get("protos.rip")).toBe("tok1");
    expect(multi.hostTokens.get("127.0.0.1:8080")).toBe("tok2");
    expect(multi.bareToken).toBeUndefined();

    const bare = parseBufTokenEnv("single-secret");
    expect(bare.bareToken).toBe("single-secret");

    expect(() => parseBufTokenEnv("@protos.rip")).toThrow(/Invalid BUF_TOKEN/);
    expect(() => parseBufTokenEnv("a,b")).toThrow(/conflicting bare tokens/);
  });

  test("parses .netrc machines, quotes, macdef blocks, and ignores default", () => {
    const tokens = parseNetrc(`
machine buf.build
  login user
  password "buf-secret"

macdef init
  machine fake.host password should-be-ignored

machine 127.0.0.1:8080 login operator password psr_local

default login anon password should-not-leak
`);
    expect(tokens.get("buf.build")).toBe("buf-secret");
    expect(tokens.get("127.0.0.1:8080")).toBe("psr_local");
    expect(tokens.has("fake.host")).toBe(false);
    expect(tokens.size).toBe(2);
  });

  test("loads netrc from $NETRC, ~/.netrc, and Windows _netrc", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "mirror-netrc-"));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));

    const customPath = join(root, "custom-netrc");
    await writeFile(customPath, "machine protos.rip login u password p1\n");
    await writeFile(join(root, ".netrc"), "machine buf.build login u password p2\n");
    await writeFile(join(root, "_netrc"), "machine win.host login u password p3\n");

    expect((await loadNetrcTokens({ NETRC: customPath, HOME: root })).get("protos.rip")).toBe("p1");
    expect((await loadNetrcTokens({ HOME: root })).get("buf.build")).toBe("p2");

    await rm(join(root, ".netrc"));
    expect((await loadNetrcTokens({ HOME: root }, "win32")).get("win.host")).toBe("p3");
    expect((await loadNetrcTokens({ HOME: root }, "linux")).size).toBe(0);
  });
});

describe("createCredentialResolver", () => {
  test("applies precedence: CLI flags -> BUF_TOKEN -> .netrc -> unauthenticated", async () => {
    const netrcTokens = new Map([
      ["protos.rip", "netrc-src"],
      ["target.local", "netrc-tgt"],
    ]);

    const fromNetrc = await createCredentialResolver({
      sourceHosts: ["protos.rip", "unauth.local"],
      targetHost: "target.local",
      env: {},
      netrcTokens,
    });
    expect(fromNetrc.resolveSourceToken("protos.rip")).toBe("netrc-src");
    expect(fromNetrc.resolveSourceToken("unauth.local")).toBeUndefined();
    expect(fromNetrc.resolveTargetToken()).toBe("netrc-tgt");

    const fromEnv = await createCredentialResolver({
      sourceHosts: ["protos.rip"],
      targetHost: "target.local",
      env: { BUF_TOKEN: "env-src@protos.rip,env-tgt@target.local" },
      netrcTokens,
    });
    expect(fromEnv.resolveSourceToken("protos.rip")).toBe("env-src");
    expect(fromEnv.resolveTargetToken()).toBe("env-tgt");

    const fromFlags = await createCredentialResolver({
      sourceHosts: ["protos.rip"],
      targetHost: "target.local",
      fromToken: "flag-src",
      toToken: "flag-tgt",
      env: { BUF_TOKEN: "env-src@protos.rip,env-tgt@target.local" },
      netrcTokens,
    });
    expect(fromFlags.resolveSourceToken("protos.rip")).toBe("flag-src");
    expect(fromFlags.resolveTargetToken()).toBe("flag-tgt");
  });

  test("rejects ambiguous bare BUF_TOKEN across multiple hosts and allows unambiguous bare BUF_TOKEN", async () => {
    await expect(
      createCredentialResolver({
        sourceHosts: ["protos.rip"],
        targetHost: "127.0.0.1:8080",
        env: { BUF_TOKEN: "bare-secret" },
        netrcTokens: new Map(),
      }),
    ).rejects.toThrow(
      /ambiguous.*BUF_TOKEN="token1@protos\.rip,token2@127\.0\.0\.1:8080".*--from-token \/ --to-token.*\.netrc/,
    );

    const singleHost = await createCredentialResolver({
      sourceHosts: ["127.0.0.1:8080"],
      targetHost: "127.0.0.1:8080",
      env: { BUF_TOKEN: "bare-secret" },
      netrcTokens: new Map(),
    });
    expect(singleHost.resolveSourceToken("127.0.0.1:8080")).toBe("bare-secret");
    expect(singleHost.resolveTargetToken()).toBe("bare-secret");

    const disambiguated = await createCredentialResolver({
      sourceHosts: ["protos.rip"],
      targetHost: "127.0.0.1:8080",
      fromToken: "src-override",
      env: { BUF_TOKEN: "bare-secret" },
      netrcTokens: new Map(),
    });
    expect(disambiguated.resolveSourceToken("protos.rip")).toBe("src-override");
    expect(disambiguated.resolveTargetToken()).toBe("bare-secret");
  });
});

#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseBufYaml, parseSourceRef, parseTargetRef, type SourceInput } from "../mirror/refs.js";
import { mirrorModules, type MirrorResult, type VisibilityMode } from "../mirror/runner.js";

const usage = `Usage:
  node dist/tools/mirror.mjs --from <source-ref> --to <target-ref> [options]
  node dist/tools/mirror.mjs --to <target-ref> [options] <source-ref>...
  node dist/tools/mirror.mjs --from-buf-yaml <path> --to <target-ref> [options]`;

const helpText = `${usage}

Mirror Protobuf modules or scopes from one or more BSR-compatible registries to a target registry.

Options:
  --from <ref>              Source module or scope (<host>/<owner>[/<module>[:<ref>]], repeatable)
  --from-buf-yaml <path>    Read deps: from a v1 or v2 buf.yaml file
  --to <ref>                Target registry, scope, or module (<host>[/<owner>[/<module>]])
  --visibility <mode>       Visibility for newly created modules: private, public, preserve (default: private)
  --from-token <token>      Bearer token override for source registry requests
  --to-token <token>        Bearer token override for target registry requests
  -h, --help                Show this help message

Authentication:
  Credentials resolve per host in this order:
    1. --from-token / --to-token flags
    2. BUF_TOKEN ("token1@host1,token2@host2", or a bare token for a single host)
    3. .netrc ($NETRC, ~/.netrc, or _netrc from \`buf registry login\`)
    4. Unauthenticated (public reads and AUTH_MODE=none targets)`;

export function formatMirrorSummary(targetHost: string, result: MirrorResult): string {
  if (result.modules.length === 0) {
    return "No modules mirrored.";
  }
  const lines = [
    `Mirrored ${result.modules.length} module(s) to ${targetHost}:`,
    `  created modules: ${result.createdModules}`,
    `  uploaded commits: ${result.uploadedCommits}`,
    `  skipped (unchanged): ${result.skippedCommits}`,
    `  verified B5 digests: ${result.verifiedDigests}`,
    "",
  ];
  for (const mod of result.modules) {
    const tag = mod.status === "uploaded" ? "[uploaded]" : "[skipped] ";
    const created = mod.createdModule ? " (created)" : "";
    const digestPreview = mod.b5DigestHex ? `b5:${mod.b5DigestHex.slice(0, 12)}...` : "no-b5";
    lines.push(
      `  ${tag}${created} ${targetHost}/${mod.targetOwner}/${mod.targetModule}:${mod.label} <- ${digestPreview} (commit ${mod.targetCommitId})`,
    );
  }
  if (result.updatedBufYamlDeps && result.updatedBufYamlDeps.length > 0) {
    lines.push("", "Updated buf.yaml deps:", "  deps:");
    for (const dep of result.updatedBufYamlDeps) {
      lines.push(`    - ${dep.to}`);
    }
    lines.push("", "Run `buf dep update` so buf.lock picks up the target registry's commit IDs.");
  }
  return lines.join("\n");
}

export async function runMirrorCli(
  argv: string[],
  io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  },
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      from: { type: "string", multiple: true },
      "from-buf-yaml": { type: "string" },
      to: { type: "string" },
      visibility: { type: "string", default: "private" },
      "from-token": { type: "string" },
      "to-token": { type: "string" },
    },
  });

  if (values.help) {
    io.stdout(helpText);
    return 0;
  }

  if (!values.to) {
    throw new Error("Missing required --to <target-ref> flag");
  }

  const visibility = values.visibility;
  if (visibility !== "private" && visibility !== "public" && visibility !== "preserve") {
    throw new Error(`Invalid --visibility "${visibility}": expected private, public, or preserve`);
  }

  const rawSources = [...(values.from ?? []), ...positionals];
  const bufYamlPath = values["from-buf-yaml"];
  if (bufYamlPath && rawSources.length > 0) {
    throw new Error("Cannot combine --from-buf-yaml with --from or positional source references");
  }
  if (!bufYamlPath && rawSources.length === 0) {
    throw new Error(
      "Expected --from <source-ref>, positional source references, or --from-buf-yaml <path>",
    );
  }

  let source: SourceInput;
  if (bufYamlPath) {
    const content = await readFile(bufYamlPath, "utf8");
    const parsed = parseBufYaml(content, bufYamlPath);
    source = { kind: "buf-yaml", path: bufYamlPath, refs: parsed.deps };
  } else {
    source = { kind: "refs", refs: rawSources.map(parseSourceRef) };
  }

  const target = parseTargetRef(values.to);
  const result = await mirrorModules({
    source,
    target,
    visibility: visibility as VisibilityMode,
    fromToken: values["from-token"],
    toToken: values["to-token"],
    onProgress: (message) => io.stderr(message),
  });

  io.stdout(formatMirrorSummary(target.host, result));
  return 0;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runMirrorCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      console.error(usage);
      process.exitCode = 1;
    },
  );
}

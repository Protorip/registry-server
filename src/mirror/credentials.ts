import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ParsedBufToken {
  hostTokens: Map<string, string>;
  bareToken?: string;
}

/**
 * Parse `BUF_TOKEN` supporting `token@host,token2@host2` and bare tokens.
 */
export function parseBufTokenEnv(raw: string | undefined): ParsedBufToken {
  const hostTokens = new Map<string, string>();
  let bareToken: string | undefined;
  if (!raw?.trim()) {
    return { hostTokens };
  }
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const atIndex = entry.lastIndexOf("@");
    if (atIndex === -1) {
      if (bareToken !== undefined && bareToken !== entry) {
        throw new Error("BUF_TOKEN contains multiple conflicting bare tokens");
      }
      bareToken = entry;
      continue;
    }
    if (atIndex === 0 || atIndex === entry.length - 1) {
      throw new Error(`Invalid BUF_TOKEN entry "${entry}": expected <token>@<host>`);
    }
    const token = entry.slice(0, atIndex);
    const host = entry.slice(atIndex + 1).toLowerCase();
    hostTokens.set(host, token);
  }
  return { hostTokens, bareToken };
}

function tokenizeNetrc(content: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = content.length;
  while (i < len) {
    const ch = content[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let value = "";
      while (i < len && content[i] !== '"') {
        if (content[i] === "\\" && i + 1 < len) {
          i++;
        }
        value += content[i];
        i++;
      }
      i++; // closing quote (or EOF)
      tokens.push(value);
      continue;
    }
    let start = i;
    while (
      i < len &&
      content[i] !== " " &&
      content[i] !== "\t" &&
      content[i] !== "\r" &&
      content[i] !== "\n"
    ) {
      i++;
    }
    const token = content.slice(start, i);
    tokens.push(token);
    // `macdef <name>` consumes lines until an empty line.
    if (token === "macdef" && i < len) {
      // Advance past macro name token first
      while (i < len && (content[i] === " " || content[i] === "\t")) i++;
      while (
        i < len &&
        content[i] !== " " &&
        content[i] !== "\t" &&
        content[i] !== "\r" &&
        content[i] !== "\n"
      ) {
        i++;
      }
      const blankLine = /\r?\n[ \t]*\r?\n/g;
      blankLine.lastIndex = i;
      const match = blankLine.exec(content);
      i = match ? match.index + match[0].length : len;
    }
  }
  return tokens;
}

/**
 * Parse `.netrc` contents and return a map of lowercased `machine` host -> `password`.
 * Ignores `default` entries so credentials never leak to unintended hosts.
 */
export function parseNetrc(content: string): Map<string, string> {
  const tokens = tokenizeNetrc(content);
  const result = new Map<string, string>();
  let currentHost: string | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i];
    if (keyword === "machine") {
      const host = tokens[++i];
      currentHost = host ? host.toLowerCase() : null;
    } else if (keyword === "default") {
      currentHost = null;
    } else if (keyword === "password") {
      const password = tokens[++i];
      if (currentHost !== null && password !== undefined && !result.has(currentHost)) {
        result.set(currentHost, password);
      }
    } else if (keyword === "login" || keyword === "account") {
      i++;
    }
  }
  return result;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Load `.netrc` tokens from `$NETRC`, `~/.netrc`, or `~/_netrc` (on Windows).
 */
export async function loadNetrcTokens(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<Map<string, string>> {
  const explicit = env.NETRC?.trim();
  if (explicit) {
    const content = await readIfExists(explicit);
    return content ? parseNetrc(content) : new Map();
  }
  const home = env.HOME?.trim() || homedir();
  const primary = await readIfExists(join(home, ".netrc"));
  if (primary !== undefined) {
    return parseNetrc(primary);
  }
  if (platform === "win32") {
    const winFallback = await readIfExists(join(home, "_netrc"));
    if (winFallback !== undefined) {
      return parseNetrc(winFallback);
    }
  }
  return new Map();
}

export interface CredentialResolver {
  resolveSourceToken(host: string): string | undefined;
  resolveTargetToken(): string | undefined;
}

/**
 * Resolve per-host credentials with precedence:
 * 1. `--from-token` / `--to-token`
 * 2. `BUF_TOKEN` (`token@host,token2@host2`, or bare token when unambiguous)
 * 3. `.netrc` (`$NETRC`, `~/.netrc`, or `_netrc`)
 * 4. Unauthenticated (`undefined`)
 */
export async function createCredentialResolver(options: {
  sourceHosts: string[];
  targetHost: string;
  fromToken?: string;
  toToken?: string;
  env?: NodeJS.ProcessEnv;
  netrcTokens?: Map<string, string>;
}): Promise<CredentialResolver> {
  const env = options.env ?? process.env;
  const parsedBufToken = parseBufTokenEnv(env.BUF_TOKEN);
  const netrcTokens = options.netrcTokens ?? (await loadNetrcTokens(env));

  const targetHostKey = options.targetHost.toLowerCase();
  const sourceHostKeys = [...new Set(options.sourceHosts.map((host) => host.toLowerCase()))];

  // Validate bare BUF_TOKEN ambiguity across hosts not already overridden by explicit flags or host-scoped entries.
  if (parsedBufToken.bareToken !== undefined) {
    const hostsWithoutOverride = new Set<string>();
    if (!options.fromToken) {
      for (const host of sourceHostKeys) {
        if (!parsedBufToken.hostTokens.has(host)) {
          hostsWithoutOverride.add(host);
        }
      }
    }
    if (!options.toToken && !parsedBufToken.hostTokens.has(targetHostKey)) {
      hostsWithoutOverride.add(targetHostKey);
    }
    if (hostsWithoutOverride.size > 1) {
      const hosts = [...hostsWithoutOverride];
      const example = hosts.map((host, idx) => `token${idx + 1}@${host}`).join(",");
      throw new Error(
        `BUF_TOKEN without '@host' is ambiguous across multiple registries (${hosts.join(", ")}); set BUF_TOKEN="${example}", use --from-token / --to-token, or configure .netrc`,
      );
    }
  }

  return {
    resolveSourceToken(host: string): string | undefined {
      if (options.fromToken) return options.fromToken;
      const key = host.toLowerCase();
      return parsedBufToken.hostTokens.get(key) ?? parsedBufToken.bareToken ?? netrcTokens.get(key);
    },
    resolveTargetToken(): string | undefined {
      if (options.toToken) return options.toToken;
      return (
        parsedBufToken.hostTokens.get(targetHostKey) ??
        parsedBufToken.bareToken ??
        netrcTokens.get(targetHostKey)
      );
    },
  };
}

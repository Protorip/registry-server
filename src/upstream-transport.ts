import { addAbortListener } from "node:events";
import { Code, ConnectError } from "@connectrpc/connect";
import { ConfigurationError, type RegistryConfig, type UpstreamConfig } from "./config.js";

export const upstreamName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

export function upstreamUnavailable() {
  return new ConnectError("Upstream registry is unavailable", Code.Unavailable);
}

export function upstreamSettings(config: Pick<RegistryConfig, "upstream" | "allowedScopes">) {
  const upstream = config.upstream;
  if (!upstream) return;
  const {
    allow, url = "https://protos.rip", labelTtlMs = 300_000,
    timeoutMs = 10_000, maxGraphCommits = 256, maxGraphDepth = 64,
  } = upstream;
  if (!allow?.length || allow.some((rule) =>
    rule !== "*" && (rule.split("/").length > 2 || !rule.split("/").every((name) => upstreamName.test(name))),
  )) throw new ConfigurationError("Upstream requires valid allow rules");
  if (config.allowedScopes?.some((scope) => allow.some((rule) => rule === scope || rule.startsWith(scope + "/"))))
    throw new ConfigurationError("Upstream allow rules overlap an allowed local scope");
  if (!Number.isSafeInteger(labelTtlMs) || labelTtlMs < 0)
    throw new ConfigurationError("Upstream label TTL must be a nonnegative integer");
  for (const value of [timeoutMs, maxGraphCommits, maxGraphDepth]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
      throw new ConfigurationError("Upstream time and graph limits must be positive 32-bit integers");
  }
  let origin: URL;
  try {
    origin = new URL(url);
  } catch {
    throw new ConfigurationError("Invalid upstream URL");
  }
  if (
    (origin.protocol !== "https:" && origin.protocol !== "http:") ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash
  ) throw new ConfigurationError("Upstream URL must be an http:// or https:// origin");

  return {
    ...upstream, origin, allow: new Set(allow), labelTtlMs, timeoutMs, maxGraphCommits, maxGraphDepth,
  };
}

type Settings = NonNullable<ReturnType<typeof upstreamSettings>>;
const maxResponseBytes = 64 * 1024 * 1024;

async function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export function upstreamFetch(settings: Settings): NonNullable<UpstreamConfig["fetch"]> {
  const baseFetch = settings.fetch ?? globalThis.fetch;
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== settings.origin.origin)
      throw new ConnectError("Unexpected upstream origin", Code.FailedPrecondition);
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      const response = await withAbort(baseFetch(input, { ...init, signal, redirect: "error" }), signal);
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new ConnectError("Upstream redirects are forbidden", Code.FailedPrecondition);
      }
      if (response.status >= 500) {
        void response.body?.cancel().catch(() => {});
        throw upstreamUnavailable();
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let bytes = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const { value, done } = await withAbort(reader.read(), signal);
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxResponseBytes)
            throw new ConnectError("Upstream response exceeds the byte limit", Code.ResourceExhausted);
          chunks.push(new Uint8Array(value));
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      return new Response(new Blob(chunks), { status: response.status, headers: response.headers });
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      throw upstreamUnavailable();
    }
  };
}

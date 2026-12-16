import {
  Code,
  ConnectError,
  createClient,
  type Client,
  type Interceptor,
} from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { CommitService } from "../gen/buf/registry/module/v1/commit_service_pb.js";
import { DownloadService } from "../gen/buf/registry/module/v1/download_service_pb.js";
import { GraphService } from "../gen/buf/registry/module/v1/graph_service_pb.js";
import { LabelService } from "../gen/buf/registry/module/v1/label_service_pb.js";
import { ResourceService } from "../gen/buf/registry/module/v1/resource_service_pb.js";
import { ModuleService } from "../gen/buf/registry/module/v1/module_service_pb.js";
import { UploadService } from "../gen/buf/registry/module/v1/upload_service_pb.js";
import { OwnerService } from "../gen/buf/registry/owner/v1/owner_service_pb.js";

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface RegistryClients {
  labels: Client<typeof LabelService>;
  resources: Client<typeof ResourceService>;
  modules: Client<typeof ModuleService>;
  owners: Client<typeof OwnerService>;
  commits: Client<typeof CommitService>;
  graph: Client<typeof GraphService>;
  download: Client<typeof DownloadService>;
  upload: Client<typeof UploadService>;
}

const MAX_RETRY_AFTER_MS = 120_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) {
      return Math.max(0, Math.round(seconds * 1000));
    }
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - nowMs);
  }
  return undefined;
}

/**
 * Wrap `fetch` so non-JSON HTTP 429 responses (for example from a proxy or CDN)
 * surface as Connect `Code.ResourceExhausted` while preserving `Retry-After`.
 */
export function createMirrorFetch(baseFetch: FetchFn = globalThis.fetch): FetchFn {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (response.status !== 429) {
      return response;
    }
    const bodyText = await response.text().catch(() => "");
    let parsed: { code?: unknown; message?: unknown } | undefined;
    try {
      parsed = JSON.parse(bodyText) as { code?: unknown; message?: unknown };
    } catch {
      parsed = undefined;
    }
    const headers = new Headers(response.headers);
    headers.set("x-mirror-http-429", "1");
    if (parsed && parsed.code === "resource_exhausted") {
      return new Response(bodyText, {
        status: 429,
        statusText: response.statusText,
        headers,
      });
    }
    headers.set("content-type", "application/json");
    const message =
      (parsed && typeof parsed.message === "string" && parsed.message) ||
      bodyText.trim() ||
      "Too Many Requests";
    return new Response(JSON.stringify({ code: "resource_exhausted", message }), {
      status: 429,
      statusText: response.statusText,
      headers,
    });
  };
}

export function createAuthInterceptor(token?: string): Interceptor {
  return (next) => async (req) => {
    if (token && !req.header.has("Authorization")) {
      req.header.set("Authorization", `Bearer ${token}`);
    }
    return next(req);
  };
}

/**
 * Retry unary Connect RPC calls on `Code.ResourceExhausted` or HTTP 429,
 * honoring `Retry-After` when present and falling back to jittered exponential backoff.
 */
export function createRetryInterceptor(options: RetryOptions = {}): Interceptor {
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;

  return (next) => async (req) => {
    let attempt = 0;
    while (true) {
      try {
        return await next(req);
      } catch (error) {
        const isRateLimit =
          error instanceof ConnectError &&
          (error.code === Code.ResourceExhausted ||
            error.metadata.get("x-mirror-http-429") === "1");
        if (!isRateLimit || attempt >= maxRetries) {
          throw error;
        }
        const retryAfter = parseRetryAfterMs(error.metadata.get("retry-after"), now());
        let delayMs: number;
        if (retryAfter !== undefined) {
          delayMs = Math.min(MAX_RETRY_AFTER_MS, retryAfter);
        } else {
          const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
          delayMs = Math.round(cap * (0.5 + 0.5 * random()));
        }
        attempt++;
        await sleep(delayMs, req.signal);
      }
    }
  };
}

export function createRegistryClients(
  origin: string,
  options: {
    token?: string;
    fetch?: FetchFn;
    retry?: RetryOptions;
  } = {},
): RegistryClients {
  const transport = createConnectTransport({
    baseUrl: origin,
    useBinaryFormat: true,
    fetch: createMirrorFetch(options.fetch) as typeof globalThis.fetch,
    interceptors: [createAuthInterceptor(options.token), createRetryInterceptor(options.retry)],
  });
  return {
    labels: createClient(LabelService, transport),
    resources: createClient(ResourceService, transport),
    modules: createClient(ModuleService, transport),
    owners: createClient(OwnerService, transport),
    commits: createClient(CommitService, transport),
    graph: createClient(GraphService, transport),
    download: createClient(DownloadService, transport),
    upload: createClient(UploadService, transport),
  };
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error("Chunk size must be positive");
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

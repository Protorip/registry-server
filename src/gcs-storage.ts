import { sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { GcsServiceAccount } from "@puddledb/puddle";
import { ConfigurationError, type GcsStorageConfig } from "./config.js";
import type { BlobStore } from "./storage.js";

const storageEndpoint = "https://storage.googleapis.com";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const metadataEndpoint =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

function httpUrl(value: string, label: string): URL {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new ConfigurationError(`${label} must be an HTTP(S) URL`);
  }
  return url;
}

function parseAccount(value: string | GcsServiceAccount): GcsServiceAccount {
  let account: GcsServiceAccount;
  try {
    account = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    throw new ConfigurationError("GCS service account credentials must be valid JSON");
  }
  if (
    typeof account?.client_email !== "string" || !account.client_email.trim() ||
    typeof account.private_key !== "string" || !account.private_key.trim() ||
    (account.token_uri !== undefined && typeof account.token_uri !== "string")
  ) {
    throw new ConfigurationError("GCS service account credentials require client_email and private_key");
  }
  return account;
}

type FetchRequest = NonNullable<GcsStorageConfig["fetch"]>;

function exchangeAccount(account: GcsServiceAccount, request: FetchRequest, now: number) {
  const url = httpUrl(account.token_uri ?? tokenEndpoint, "GCS OAuth endpoint").href;
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const header = encode({ alg: "RS256", typ: "JWT" });
  const claims = encode({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/devstorage.read_write",
    aud: url,
    iat,
    exp: iat + 3600,
  });
  const data = `${header}.${claims}`;
  const signature = sign("RSA-SHA256", Buffer.from(data), account.private_key).toString("base64url");
  return request(url, {
    method: "POST",
    redirect: "error",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${data}.${signature}`,
    }),
  });
}

function tokenSupplier(config: GcsStorageConfig, request: FetchRequest, useDefaults: boolean) {
  if (config.accessToken !== undefined) return () => config.accessToken;
  if (config.getAccessToken) return config.getAccessToken;
  const account = config.serviceAccount === undefined ? undefined : parseAccount(config.serviceAccount);
  const file =
    config.credentialsFile ??
    (useDefaults ? process.env.GOOGLE_APPLICATION_CREDENTIALS || undefined : undefined);
  const metadata = config.metadataUrl ?? (useDefaults ? metadataEndpoint : undefined);
  if (!account && !file && !metadata) return () => undefined;

  const now = config.now ?? Date.now;
  let cached: { token: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function refresh(): Promise<string> {
    const started = now();
    const credentials = account ?? (file ? parseAccount(await readFile(file, "utf8")) : undefined);
    const response = credentials
      ? await exchangeAccount(credentials, request, started)
      : await request(httpUrl(metadata!, "GCS metadata endpoint"), {
          headers: { "Metadata-Flavor": "Google" },
          redirect: "error",
        });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GCS token request failed with HTTP ${response.status}`);
    }
    const { access_token: token, expires_in: expires } = await response.json() as {
      access_token?: string;
      expires_in?: number;
    };
    if (typeof token !== "string" || !token.trim() ||
        typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0) {
      throw new Error("Invalid GCS token response");
    }
    cached = { token, refreshAt: started + expires * 1000 - 60_000 };
    return token;
  }

  return () => {
    if (cached && now() < cached.refreshAt) return cached.token;
    return (pending ??= refresh().finally(() => {
      pending = undefined;
    }));
  };
}

export function createGcsBlobStore(config: GcsStorageConfig): BlobStore {
  if (!config.bucket.trim()) throw new ConfigurationError("A GCS bucket is required");
  const endpoint = httpUrl(config.endpoint ?? storageEndpoint, "GCS endpoint");
  if (endpoint.search || endpoint.hash) {
    throw new ConfigurationError("GCS endpoint must not contain a query or fragment");
  }
  const base = endpoint.href.replace(/\/+$/, "");
  const prefix = config.prefix?.replace(/\/+$/, "");
  const root = prefix ? prefix + "/" : "";
  const objectsPath = `/storage/v1/b/${encodeURIComponent(config.bucket)}/o`;
  const objectUrl = (key: string) => `${base}${objectsPath}/${encodeURIComponent(root + key)}`;
  const fetchRequest = config.fetch ?? fetch;
  const token = tokenSupplier(config, fetchRequest, base === storageEndpoint);

  async function request(url: string, init?: RequestInit, missingOk = false) {
    const headers = new Headers(init?.headers);
    const accessToken = await token();
    if (accessToken !== undefined) headers.set("Authorization", `Bearer ${accessToken}`);
    const response = await fetchRequest(url, { ...init, headers, redirect: "error" });
    if (response.ok || (missingOk && response.status === 404)) return response;
    await response.body?.cancel();
    const error = new Error(`GCS ${init?.method ?? "GET"} failed with HTTP ${response.status}`);
    if (response.status === 404) error.name = "NoSuchKey";
    throw error;
  }

  async function listPrefix(prefix: string) {
    const keys: string[] = [];
    const query = new URLSearchParams({ prefix: root + prefix, fields: "items(name),nextPageToken" });
    let cursor: string | undefined;
    do {
      if (cursor) query.set("pageToken", cursor);
      const response = await request(`${base}${objectsPath}?${query}`);
      const page = await response.json() as { items?: { name: string }[]; nextPageToken?: string };
      for (const { name } of page.items ?? []) keys.push(name.slice(root.length));
      cursor = page.nextPageToken;
    } while (cursor);
    return keys;
  }

  return {
    async get(key) {
      const response = await request(`${objectUrl(key)}?alt=media`);
      return new Uint8Array(await response.arrayBuffer());
    },
    async put(key, content) {
      const query = new URLSearchParams({ uploadType: "media", name: root + key });
      const response = await request(`${base}/upload${objectsPath}?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(content),
      });
      await response.body?.cancel();
    },
    listPrefix,
    async deletePrefix(prefix) {
      for (const key of await listPrefix(prefix)) {
        const response = await request(objectUrl(key), { method: "DELETE" }, true);
        await response.body?.cancel();
      }
    },
    close() {},
  };
}

import { existsSync } from "node:fs";
import { cachedReads, readOnly, singleWriter } from "@puddledb/puddle";
import { ConfigurationError, type StorageConfig } from "./config.js";
import { defaultDatabaseKey, defaultDatabasePath, type RegistryPuddleOptions } from "./driver.js";

export type DbConsistency = "cached-reads" | "strong" | "single-writer" | "read-only";

export type DatabaseEnvConfig =
  | { type: "file"; path?: string }
  | { type: "s3" | "gcs"; consistency: DbConsistency; options: RegistryPuddleOptions };

function storageBackend(env: NodeJS.ProcessEnv): StorageConfig["type"] {
  const backend = env.STORAGE_BACKEND?.trim();
  if (backend === "fs" || backend === "s3" || backend === "gcs") return backend;
  if (backend) throw new ConfigurationError("STORAGE_BACKEND must be fs, s3, or gcs");
  const s3 = env.S3_BUCKET?.trim();
  const gcs = env.GCS_BUCKET?.trim();
  if (s3 && gcs) {
    throw new ConfigurationError("Set STORAGE_BACKEND when both S3_BUCKET and GCS_BUCKET are configured");
  }
  return s3 ? "s3" : gcs ? "gcs" : "fs";
}

function s3Config(env: NodeJS.ProcessEnv, bucket: string, prefix?: string) {
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new ConfigurationError("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be supplied together");
  }
  const pathStyle = env.S3_FORCE_PATH_STYLE?.trim();
  if (pathStyle && pathStyle !== "true" && pathStyle !== "false") {
    throw new ConfigurationError("S3_FORCE_PATH_STYLE must be true or false");
  }
  return {
    bucket,
    prefix,
    region: env.S3_REGION?.trim() || undefined,
    endpoint: env.S3_ENDPOINT?.trim() || undefined,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: pathStyle ? pathStyle === "true" : undefined,
  };
}

function gcsConfig(env: NodeJS.ProcessEnv, bucket: string, prefix?: string) {
  return {
    bucket,
    prefix,
    endpoint: env.GCS_ENDPOINT?.trim() || undefined,
    accessToken: env.GCS_ACCESS_TOKEN?.trim() || undefined,
    serviceAccount: env.GCS_SERVICE_ACCOUNT_JSON?.trim() || undefined,
    credentialsFile: env.GCS_CREDENTIALS_FILE?.trim() || undefined,
  };
}

export function storageConfigFromEnv(env: NodeJS.ProcessEnv): StorageConfig {
  const type = storageBackend(env);
  if (type === "fs") return { type, rootDir: env.FS_ROOT ?? "./data/blobs" };
  if (type === "s3") {
    const bucket = env.S3_BUCKET?.trim();
    if (!bucket) throw new ConfigurationError("S3_BUCKET is required when STORAGE_BACKEND=s3");
    return { type, ...s3Config(env, bucket, env.S3_PREFIX?.trim() || undefined) };
  }
  const bucket = env.GCS_BUCKET?.trim();
  if (!bucket) throw new ConfigurationError("GCS_BUCKET is required when STORAGE_BACKEND=gcs");
  return { type, ...gcsConfig(env, bucket, env.GCS_PREFIX?.trim() || undefined) };
}

export function databaseConfigFromEnv(env: NodeJS.ProcessEnv): DatabaseEnvConfig {
  const storage = storageBackend(env);
  const explicit = env.DB_BACKEND?.trim();
  const type = explicit || (storage === "fs" ? "file" : storage);
  if (type === "file") return { type, path: env.DB_PATH };
  if (type !== "s3" && type !== "gcs") {
    throw new ConfigurationError("DB_BACKEND must be file, s3, or gcs");
  }

  const path = env.DB_PATH ?? defaultDatabasePath;
  if (!explicit && path !== ":memory:" && existsSync(path)) {
    throw new ConfigurationError(
      `Local SQLite database exists at ${path}. Set DB_BACKEND=file to keep using it, or migrate the file to object storage and set DB_BACKEND=${type}.`,
    );
  }

  const rawConsistency = env.DB_CONSISTENCY?.trim() || "cached-reads";
  if (
    rawConsistency !== "cached-reads" &&
    rawConsistency !== "strong" &&
    rawConsistency !== "single-writer" &&
    rawConsistency !== "read-only"
  ) {
    throw new ConfigurationError(
      "DB_CONSISTENCY must be cached-reads, strong, single-writer, or read-only",
    );
  }
  const consistency: DbConsistency = rawConsistency;
  const provider = type === "s3" ? "S3" : "GCS";
  const blobBucket = env[`${provider}_BUCKET`]?.trim();
  const bucket = env.DB_BUCKET?.trim() || blobBucket;
  if (!bucket) {
    throw new ConfigurationError(`DB_BUCKET or ${provider}_BUCKET is required when DB_BACKEND=${type}`);
  }
  const prefix = bucket === blobBucket ? env[`${provider}_PREFIX`]?.trim() || undefined : undefined;
  const base = {
    key: env.DB_KEY?.trim() || defaultDatabaseKey,
    disk: false,
    logSizeWarnings: false,
  } as const;
  const preset =
    consistency === "cached-reads"
      ? { ...cachedReads({ readMode: "swr" }), verifyConditionalWrites: false }
      : consistency === "strong"
        ? { verifyConditionalWrites: false }
        : consistency === "single-writer"
          ? singleWriter()
          : readOnly({ maxStalenessMs: 15_000, readMode: "swr" });
  if (type === "gcs") {
    return {
      type,
      consistency,
      options: { ...base, ...preset, gcs: gcsConfig(env, bucket, prefix) },
    };
  }

  const s3 = s3Config(env, bucket, prefix);
  if (s3.endpoint) {
    const endpoint = URL.parse(s3.endpoint);
    if (!endpoint) throw new ConfigurationError("S3_ENDPOINT must be a valid URL");
    const host = endpoint.hostname.replace(/\.$/, "");
    if (host === "storage.googleapis.com" || host.endsWith(".storage.googleapis.com")) {
      throw new ConfigurationError(
        "Puddle requires the native GCS API for Google Cloud Storage. Configure GCS_BUCKET and DB_BACKEND=gcs.",
      );
    }
  }
  return { type, consistency, options: { ...base, ...preset, s3 } };
}

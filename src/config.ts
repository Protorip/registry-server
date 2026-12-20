import type { Context } from "hono";
import type { Authorizer, AuthorizerFn } from "./auth.js";
import type { GcsObjectStoreConfig } from "@puddledb/puddle";
import type { RegistryDb } from "./db.js";

export type TokenRole = "read" | "write" | "admin";
export type LogLevel = "debug" | "info" | "warn" | "error";
export type RegistryLogger = (level: LogLevel, event: Record<string, string | number>) => void;

export interface StaticTokenEntry {
  name: string;
  hash?: string;
  plain?: string;
  role?: TokenRole;
  scopes?: string[];
}

export type GcsStorageConfig = Omit<GcsObjectStoreConfig, "fetch"> & {
  type: "gcs";
  fetch?: (...args: Parameters<typeof fetch>) => Promise<Response>;
};

export type StorageConfig =
  | GcsStorageConfig
  | { type: "fs"; rootDir: string }
  | {
      type: "s3";
      bucket: string;
      region?: string;
      endpoint?: string;
      prefix?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle?: boolean;
    };

export interface RegistryDatabase {
  db: RegistryDb;
  close(): void | Promise<void>;
}

export interface UpstreamConfig {
  allow: string[];
  url?: string;
  token?: string;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  labelTtlMs?: number;
  timeoutMs?: number;
  maxGraphCommits?: number;
  maxGraphDepth?: number;
}

export interface RegistryConfig<TContext = Context> {
  database: RegistryDatabase;
  storage: StorageConfig;
  authorize: AuthorizerFn<TContext> | Authorizer<TContext>;
  allowPublicModules?: boolean;
  allowedScopes?: string[];
  checkDatabaseHealth?: boolean;
  upstream?: UpstreamConfig;
  limits?: { maxFileBytes?: number; maxCommitBytes?: number; maxFilesPerCommit?: number };
  logger?: RegistryLogger;
}

export class ConfigurationError extends Error {}

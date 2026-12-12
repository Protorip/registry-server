import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConfigurationError } from "./config.js";
import { databaseConfigFromEnv, storageConfigFromEnv } from "./db-config.js";

test("defaults to filesystem blobs and file SQLite", () => {
  expect(storageConfigFromEnv({})).toEqual({ type: "fs", rootDir: "./data/blobs" });
  expect(databaseConfigFromEnv({ DB_PATH: "/data/custom.db" })).toEqual({
    type: "file",
    path: "/data/custom.db",
  });
});

test.each([
  ["s3", { S3_BUCKET: "blobs", S3_PREFIX: "registry" }],
  ["gcs", { GCS_BUCKET: "blobs", GCS_PREFIX: "registry" }],
] as const)("infers %s for blobs and the database", (type, env) => {
  const isolated = { ...env, DB_PATH: ":memory:" };
  expect(storageConfigFromEnv(isolated)).toMatchObject({ type, bucket: "blobs", prefix: "registry" });
  expect(databaseConfigFromEnv(isolated)).toMatchObject({
    type,
    options: {
      key: "_meta/registry.db",
      [type]: { bucket: "blobs", prefix: "registry" },
      maxStalenessMs: 15_000,
      readMode: "swr",
      disk: false,
      verifyConditionalWrites: false,
      logSizeWarnings: false,
    },
  });
  expect(databaseConfigFromEnv({ ...isolated, DB_BUCKET: "db", DB_KEY: "custom.db" }))
    .toMatchObject({ options: { key: "custom.db", [type]: { bucket: "db", prefix: undefined } } });
});

test("requires explicit storage selection when both buckets are configured", () => {
  const env = { S3_BUCKET: "s3", GCS_BUCKET: "gcs", DB_PATH: ":memory:" };
  expect(() => databaseConfigFromEnv(env)).toThrow(ConfigurationError);
  expect(databaseConfigFromEnv({ ...env, STORAGE_BACKEND: "gcs" }).type).toBe("gcs");
  expect(databaseConfigFromEnv({ ...env, STORAGE_BACKEND: "fs" }).type).toBe("file");
});

test("protects an existing local database when cloud selection is implicit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "registry-env-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "registry.db");
  writeFileSync(path, "");
  const env = { GCS_BUCKET: "blobs", DB_PATH: path };
  expect(() => databaseConfigFromEnv(env)).toThrow(/DB_BACKEND=file.*DB_BACKEND=gcs/);
  expect(databaseConfigFromEnv({ ...env, DB_BACKEND: "file" })).toEqual({ type: "file", path });
  expect(databaseConfigFromEnv({ ...env, DB_BACKEND: "gcs" }).type).toBe("gcs");
});

test("rejects the GCS interoperability endpoint for a Puddle S3 database", () => {
  expect(() => databaseConfigFromEnv({
    DB_BACKEND: "s3",
    S3_BUCKET: "blobs",
    S3_ENDPOINT: "https://storage.googleapis.com/",
  })).toThrow(/GCS_BUCKET.*DB_BACKEND=gcs/);
});

test.each([
  { DB_BACKEND: "postgres" },
  { DB_BACKEND: "s3" },
  { DB_BACKEND: "gcs" },
  { DB_BACKEND: "s3", DB_BUCKET: "db", S3_ACCESS_KEY_ID: "incomplete" },
])("rejects invalid database configuration %#", (env) => {
  expect(() => databaseConfigFromEnv(env)).toThrow(ConfigurationError);
});

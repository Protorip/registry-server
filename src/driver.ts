import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { entityKind, fillPlaceholders, type Query } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteSyncDialect,
  type SelectedFieldsOrdered,
  type SQLiteAsyncDialect,
  type SQLiteExecuteMethod,
} from "drizzle-orm/sqlite-core";
import {
  ConfigurationError as PuddleConfigurationError,
  type PuddleClient,
  type RuntimePuddleOptions,
} from "@puddledb/puddle";
import { drizzle as drizzlePuddle } from "@puddledb/puddle/drizzle";
import { migrate as migratePuddle } from "@puddledb/puddle/drizzle/migrator";
import type { RegistryDatabase } from "./config.js";
import type { RegistryDb } from "./db.js";

export const defaultDatabasePath = "./data/registry.db";
export const defaultDatabaseKey = "_meta/registry.db";

function migrationConfig() {
  const folder = [
    fileURLToPath(new URL("../drizzle", import.meta.url)),
    fileURLToPath(new URL("../../drizzle", import.meta.url)),
    join(dirname(process.execPath), "drizzle"),
  ].find((candidate) => existsSync(candidate));
  if (!folder) throw new Error("Registry migration directory not found");

  return {
    migrationsFolder: folder,
    migrationsTable: "__protorip_registry_migrations",
  };
}

export async function migrate(db: RegistryDb): Promise<void> {
  const config = migrationConfig();
  try {
    return await migratePuddle(db as ReturnType<typeof drizzlePuddle>, config);
  } catch (error) {
    if (
      !(error instanceof PuddleConfigurationError) ||
      error.message !== "migrate requires a Puddle-backed Drizzle database"
    ) throw error;
  }
  const { dialect, session } = db as unknown as {
    dialect: SQLiteAsyncDialect;
    session: Parameters<SQLiteAsyncDialect["migrate"]>[1];
  };
  await dialect.migrate(readMigrationFiles(config), session, config);
}

interface SyncConnection {
  db: RegistryDb;
  close(): void;
  exec(statement: string): void;
  run(statement: string, params: unknown[]): void;
  values(statement: string, params: unknown[]): unknown[][];
}

class SyncMigrationPreparedQuery extends SQLitePreparedQuery<{
  type: "sync";
  run: unknown;
  all: unknown;
  get: unknown;
  values: unknown[][];
  execute: unknown;
}> {
  static readonly [entityKind] = "SyncMigrationPreparedQuery";

  constructor(
    private readonly connection: SyncConnection,
    query: Query,
    executeMethod: SQLiteExecuteMethod,
  ) {
    super("sync", executeMethod, query);
  }

  private params(placeholderValues?: Record<string, unknown>): unknown[] {
    return fillPlaceholders(this.query.params, placeholderValues ?? {});
  }

  run(placeholderValues?: Record<string, unknown>): unknown {
    return this.connection.run(this.query.sql, this.params(placeholderValues));
  }

  all(): unknown {
    throw new Error("Not implemented for sync migrations");
  }

  get(): unknown {
    throw new Error("Not implemented for sync migrations");
  }

  values(placeholderValues?: Record<string, unknown>): unknown[][] {
    return this.connection.values(this.query.sql, this.params(placeholderValues));
  }

  isResponseInArrayMode(): boolean {
    return false;
  }
}

class SyncMigrationSession extends SQLiteSession<
  "sync",
  unknown,
  Record<string, never>,
  Record<string, never>
> {
  static readonly [entityKind] = "SyncMigrationSession";

  constructor(
    private readonly connection: SyncConnection,
    dialect: SQLiteSyncDialect,
  ) {
    super(dialect);
  }

  prepareQuery(
    query: Query,
    _fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
  ): SyncMigrationPreparedQuery {
    return new SyncMigrationPreparedQuery(this.connection, query, executeMethod);
  }

  transaction<T>(): T {
    throw new Error("Not implemented for sync migrations");
  }
}

function migrateSync(connection: SyncConnection): void {
  const config = migrationConfig();
  const migrations = readMigrationFiles(config);
  const dialect = new SQLiteSyncDialect();
  dialect.migrate(migrations, new SyncMigrationSession(connection, dialect), config);
}

export interface PuddleRegistryDatabase extends RegistryDatabase {
  client: PuddleClient;
}

type OptionalRegistryKey<T> = T extends RuntimePuddleOptions
  ? Omit<T, "key"> & { key?: string; migrate?: boolean }
  : never;

export type RegistryPuddleOptions = OptionalRegistryKey<RuntimePuddleOptions>;

/**
 * Wrap a client whose initConnection enables SQLite foreign keys.
 * The returned database closes the supplied client when it closes.
 */
export async function fromPuddleClient(
  client: PuddleClient,
  options: { migrate?: boolean } = {},
): Promise<PuddleRegistryDatabase> {
  const db = drizzlePuddle(client);
  if (options.migrate ?? true) await migratePuddle(db, migrationConfig());
  return { db, client, close: () => client.close() };
}

export async function openPuddleRegistry(
  { key = defaultDatabaseKey, migrate, ...options }: RegistryPuddleOptions,
  openClient: (options: RuntimePuddleOptions) => Promise<PuddleClient>,
): Promise<PuddleRegistryDatabase> {
  const userInit = options.initConnection;
  const client = await openClient({
    ...options,
    key,
    initConnection(conn) {
      conn.exec("PRAGMA foreign_keys = ON;");
      userInit?.(conn);
    },
  });
  try {
    return await fromPuddleClient(client, { migrate });
  } catch (error) {
    await client.close();
    throw error;
  }
}

export function openSqlite(
  pathOrOptions: string | { path?: string },
  connect: (path: string) => SyncConnection,
): RegistryDatabase {
  const path =
    (typeof pathOrOptions === "string" ? pathOrOptions : pathOrOptions.path) ??
    defaultDatabasePath;
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const connection = connect(path);
  try {
    connection.exec(
      "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;",
    );
    migrateSync(connection);
    return { db: connection.db, close: connection.close };
  } catch (error) {
    connection.close();
    throw error;
  }
}

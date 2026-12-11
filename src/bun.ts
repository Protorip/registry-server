import { Database, type Changes, type SQLQueryBindings } from "bun:sqlite";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { open as openBunPuddle } from "@puddledb/puddle/bun";
import { createAsyncSqliteDatabase } from "./async-sqlite.js";
import {
  openPuddleRegistry,
  openSqlite,
  type PuddleRegistryDatabase,
  type RegistryPuddleOptions,
} from "./driver.js";

type BunOutputValue = string | bigint | number | Uint8Array | null;

export function drizzleBun(client: Database): BaseSQLiteDatabase<"async", Changes> {
  return createAsyncSqliteDatabase<Changes, BunOutputValue>({
    exec: (sql) => {
      client.exec(sql);
    },
    isInTransaction: () => client.inTransaction,
    prepare(sql) {
      const stmt = client.prepare<unknown, SQLQueryBindings[]>(sql);
      return {
        run: (params) => stmt.run(...(params as SQLQueryBindings[])),
        all: (params) => stmt.all(...(params as SQLQueryBindings[])),
        get: (params, arrayMode) =>
          arrayMode
            ? stmt.values(...(params as SQLQueryBindings[]))[0]
            : (stmt.get(...(params as SQLQueryBindings[])) ?? undefined),
        values: (params) => stmt.values(...(params as SQLQueryBindings[])),
      };
    },
  });
}

export { fromPuddleClient, type PuddleRegistryDatabase, type RegistryPuddleOptions } from "./driver.js";

export function puddle(options: RegistryPuddleOptions): Promise<PuddleRegistryDatabase> {
  return openPuddleRegistry(options, openBunPuddle);
}

export function sqlite(pathOrOptions: string | { path?: string } = {}) {
  return openSqlite(pathOrOptions, (path) => {
    const client = new Database(path, { strict: true });
    return {
      db: drizzleBun(client),
      exec: (sql) => {
        client.exec(sql);
      },
      run: (sql, params) => {
        client.prepare<unknown, SQLQueryBindings[]>(sql).run(...(params as SQLQueryBindings[]));
      },
      values: (sql, params) =>
        client.prepare<unknown, SQLQueryBindings[]>(sql).values(...(params as SQLQueryBindings[])),
      close: () => client.close(),
    };
  });
}

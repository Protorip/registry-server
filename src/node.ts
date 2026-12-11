import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementResultingChanges,
} from "node:sqlite";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { open as openNodePuddle } from "@puddledb/puddle/node";
import { createAsyncSqliteDatabase } from "./async-sqlite.js";
import {
  openPuddleRegistry,
  openSqlite,
  type PuddleRegistryDatabase,
  type RegistryPuddleOptions,
} from "./driver.js";

export function drizzleNode(
  client: DatabaseSync,
): BaseSQLiteDatabase<"async", StatementResultingChanges> {
  return createAsyncSqliteDatabase<StatementResultingChanges, SQLOutputValue>({
    exec: (sql) => client.exec(sql),
    isInTransaction: () => client.isTransaction,
    prepare(sql) {
      const stmt = client.prepare(sql);
      return {
        run: (params) => stmt.run(...(params as SQLInputValue[])),
        all(params) {
          stmt.setReturnArrays(false);
          return stmt.all(...(params as SQLInputValue[]));
        },
        get(params, arrayMode) {
          stmt.setReturnArrays(arrayMode);
          return stmt.get(...(params as SQLInputValue[]));
        },
        values(params) {
          stmt.setReturnArrays(true);
          return stmt.all(...(params as SQLInputValue[])) as unknown as SQLOutputValue[][];
        },
      };
    },
  });
}

export { fromPuddleClient, type PuddleRegistryDatabase, type RegistryPuddleOptions } from "./driver.js";

export function puddle(options: RegistryPuddleOptions): Promise<PuddleRegistryDatabase> {
  return openPuddleRegistry(options, openNodePuddle);
}

export function sqlite(pathOrOptions: string | { path?: string } = {}) {
  return openSqlite(pathOrOptions, (path) => {
    const client = new DatabaseSync(path);
    return {
      db: drizzleNode(client),
      exec: (sql) => client.exec(sql),
      run: (sql, params) => {
        client.prepare(sql).run(...(params as SQLInputValue[]));
      },
      values: (sql, params) => {
        const stmt = client.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(params as SQLInputValue[])) as unknown as unknown[][];
      },
      close: () => client.close(),
    };
  });
}

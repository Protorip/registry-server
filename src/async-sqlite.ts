import { entityKind, fillPlaceholders, type Query } from "drizzle-orm";
import {
  BaseSQLiteDatabase,
  SQLiteAsyncDialect,
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteTransaction,
  type SelectedFieldsOrdered,
  type SQLiteExecuteMethod,
  type SQLiteTransactionConfig,
} from "drizzle-orm/sqlite-core";
import * as drizzleUtils from "drizzle-orm/utils";

// Drizzle uses this runtime export in its SQLite drivers, but omits it from its declarations.
const { mapResultRow } = drizzleUtils as typeof drizzleUtils & {
  mapResultRow(
    fields: SelectedFieldsOrdered,
    row: unknown[],
    joinsNotNullableMap?: Record<string, boolean>,
  ): unknown;
};

type ResultMapper = (rows: unknown[][]) => unknown;

export interface SyncSqliteStatement<TResult, TOutput = unknown> {
  run(params: unknown[]): TResult;
  all(params: unknown[]): unknown;
  get(params: unknown[], arrayMode: boolean): unknown;
  values(params: unknown[]): TOutput[][];
}

export interface SyncSqliteAdapter<TResult, TOutput = unknown> {
  exec(sql: string): void;
  prepare(sql: string): SyncSqliteStatement<TResult, TOutput>;
  isInTransaction(): boolean;
}

type AsyncTransaction<TResult> = SQLiteTransaction<
  "async",
  TResult,
  Record<string, never>,
  Record<string, never>
>;

class AsyncSQLitePreparedQuery<TResult, TOutput> extends SQLitePreparedQuery<{
  type: "async";
  run: TResult;
  all: unknown;
  get: unknown;
  values: TOutput[][];
  execute: unknown;
}> {
  static readonly [entityKind] = "AsyncSQLitePreparedQuery";
  declare joinsNotNullableMap?: Record<string, boolean>;

  constructor(
    private readonly session: AsyncSQLiteSession<TResult, TOutput>,
    private readonly stmt: SyncSqliteStatement<TResult, TOutput>,
    query: Query,
    executeMethod: SQLiteExecuteMethod,
    private readonly fields: SelectedFieldsOrdered | undefined,
    private readonly arrayMode: boolean,
    private readonly customResultMapper?: ResultMapper,
  ) {
    super("async", executeMethod, query);
  }

  private params(placeholderValues?: Record<string, unknown>): unknown[] {
    return fillPlaceholders(this.query.params, placeholderValues ?? {});
  }

  async run(placeholderValues?: Record<string, unknown>): Promise<TResult> {
    await this.session.waitForTurn();
    return this.stmt.run(this.params(placeholderValues));
  }

  async all(placeholderValues?: Record<string, unknown>): Promise<unknown> {
    const { fields, customResultMapper } = this;
    if (!fields && !customResultMapper) {
      await this.session.waitForTurn();
      return this.stmt.all(this.params(placeholderValues));
    }
    const rows = await this.values(placeholderValues);
    if (customResultMapper) return customResultMapper(rows);
    return rows.map((row) => mapResultRow(fields!, row, this.joinsNotNullableMap));
  }

  async get(placeholderValues?: Record<string, unknown>): Promise<unknown> {
    await this.session.waitForTurn();
    const { fields, customResultMapper } = this;
    const arrayMode = Boolean(fields || customResultMapper);
    const row = this.stmt.get(this.params(placeholderValues), arrayMode);
    if (!row || !arrayMode) return row;
    const values = row as unknown[];
    if (customResultMapper) return customResultMapper([values]);
    return mapResultRow(fields!, values, this.joinsNotNullableMap);
  }

  async values(placeholderValues?: Record<string, unknown>): Promise<TOutput[][]> {
    await this.session.waitForTurn();
    return this.stmt.values(this.params(placeholderValues));
  }

  isResponseInArrayMode(): boolean {
    return this.arrayMode;
  }
}

class AsyncSQLiteSession<TResult, TOutput> extends SQLiteSession<
  "async",
  TResult,
  Record<string, never>,
  Record<string, never>
> {
  static readonly [entityKind] = "AsyncSQLiteSession";
  private txQueue: Promise<unknown> = Promise.resolve();
  private activeTx = false;

  constructor(
    readonly adapter: SyncSqliteAdapter<TResult, TOutput>,
    private readonly asyncDialect: SQLiteAsyncDialect,
    private readonly inTransaction = false,
  ) {
    super(asyncDialect);
  }

  async waitForTurn(): Promise<void> {
    if (this.inTransaction) return;
    while (this.activeTx || this.adapter.isInTransaction()) await this.txQueue;
  }

  prepareQuery(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    isResponseInArrayMode: boolean,
    customResultMapper?: ResultMapper,
  ): AsyncSQLitePreparedQuery<TResult, TOutput> {
    return new AsyncSQLitePreparedQuery(
      this,
      this.adapter.prepare(query.sql),
      query,
      executeMethod,
      fields,
      isResponseInArrayMode,
      customResultMapper,
    );
  }

  transaction<T>(
    fn: (tx: AsyncTransaction<TResult>) => Promise<T>,
    { behavior = "deferred" }: SQLiteTransactionConfig = {},
  ): Promise<T> {
    const run = async (): Promise<T> => {
      this.activeTx = true;
      this.adapter.exec(`BEGIN ${behavior}`);
      const txSession = new AsyncSQLiteSession(this.adapter, this.asyncDialect, true);
      try {
        const result = await fn(new AsyncSQLiteTransaction(this.asyncDialect, txSession));
        this.adapter.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.adapter.isInTransaction()) this.adapter.exec("ROLLBACK");
        throw error;
      } finally {
        this.activeTx = false;
      }
    };
    const next = this.txQueue.then(run, run);
    this.txQueue = next.catch(() => {});
    return next;
  }
}

class AsyncSQLiteTransaction<TResult, TOutput> extends SQLiteTransaction<
  "async",
  TResult,
  Record<string, never>,
  Record<string, never>
> {
  static readonly [entityKind] = "AsyncSQLiteTransaction";

  constructor(
    private readonly asyncDialect: SQLiteAsyncDialect,
    private readonly asyncSession: AsyncSQLiteSession<TResult, TOutput>,
    nestedIndex = 0,
  ) {
    super("async", asyncDialect, asyncSession, undefined, nestedIndex);
  }

  async transaction<T>(fn: (tx: AsyncTransaction<TResult>) => Promise<T>): Promise<T> {
    const { adapter } = this.asyncSession;
    const savepoint = `sp${this.nestedIndex}`;
    adapter.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = await fn(
        new AsyncSQLiteTransaction(this.asyncDialect, this.asyncSession, this.nestedIndex + 1),
      );
      adapter.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      if (adapter.isInTransaction()) {
        adapter.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        adapter.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw error;
    }
  }
}

export function createAsyncSqliteDatabase<TResult, TOutput = unknown>(
  adapter: SyncSqliteAdapter<TResult, TOutput>,
): BaseSQLiteDatabase<"async", TResult> {
  const dialect = new SQLiteAsyncDialect();
  return new BaseSQLiteDatabase(
    "async",
    dialect,
    new AsyncSQLiteSession(adapter, dialect),
    undefined,
  );
}

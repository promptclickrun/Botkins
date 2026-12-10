// A stand-in for the part of `expo-sqlite` the chat cache uses (openDatabaseAsync, deleteDatabaseAsync,
// execAsync, prepareAsync, executeAsync, getAllAsync, getFirstAsync, withTransactionAsync, closeAsync),
// on Node's own SQLite (`node:sqlite`), so the cache's statements, transactions and caps really run
// against a database file. Every call answers on a later turn of the event loop, as the native module
// answers from its own thread. `log` records each statement run, for tests that count writes.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

type Bind = string | number | null | boolean | Uint8Array;
type Params = Bind[] | Record<string, Bind>;

const later = () => new Promise<void>((resolve) => setImmediate(resolve));
const pathOf = (directory: string) => (directory.startsWith("file:") ? fileURLToPath(directory) : directory);

function normalize(params: unknown[]): Params {
  if (params.length === 1 && params[0] !== null && typeof params[0] === "object" && !(params[0] instanceof Uint8Array)) return params[0] as Params;
  return params.map((value) => (typeof value === "boolean" ? Number(value) : value)) as Bind[];
}

type Cursor = { next(): { done?: boolean; value?: unknown }; return?(): unknown };
/**
 * Runs a statement as the native module does: a statement that answers rows is stepped to its first
 * row and stays there (holding a read of the database open, which blocks a WAL checkpoint) until
 * every row was read or it is reset. A statement with no rows runs to its end.
 */
function execute(statement: StatementSync, params: Params) {
  const rows = statement.columns().length > 0;
  const bound = Array.isArray(params) ? params : [params];
  if (rows) return { cursor: statement.iterate(...(bound as never[])) as unknown as Cursor, changes: 0 };
  const result = statement.run(...(bound as never[]));
  return { cursor: null, changes: Number(result.changes) };
}

export type StandInLog = { sql: string; params: Params }[];

export function expoSqliteStandIn() {
  const log: StandInLog = [];
  const openFiles = new Map<string, DatabaseSync>();
  let failNextOpen = false;
  let failStatement: ((sql: string) => boolean) | null = null;
  let watch: ((sql: string, params: unknown[]) => void) | null = null;

  class Statement {
    /** The rows of the last run that were not all read: the statement is still on one. */
    private open: Cursor | null = null;
    constructor(private readonly db: DatabaseSync, private readonly sql: string, private statement: StatementSync | null) {}
    private reset() {
      this.open?.return?.();
      this.open = null;
    }
    async executeAsync<T>(...params: unknown[]) {
      await later();
      if (!this.statement) throw new Error("Statement was finalized");
      const bound = normalize(params);
      log.push({ sql: this.sql, params: bound });
      watch?.(this.sql, bound);
      if (failStatement?.(this.sql)) {
        failStatement = null;
        throw new Error("disk I/O error");
      }
      // Running a statement again resets it first, as the native module does.
      this.reset();
      const { cursor, changes } = execute(this.statement, bound);
      this.open = cursor;
      return {
        changes,
        getAllAsync: async () => {
          const rows: T[] = [];
          if (cursor) for (let step = cursor.next(); !step.done; step = cursor.next()) rows.push(step.value as T);
          if (this.open === cursor) this.open = null;
          return rows;
        },
        // The first row only: the statement stays on it until it is reset.
        getFirstAsync: async () => {
          if (!cursor) return null;
          const step = cursor.next();
          if (step.done) {
            if (this.open === cursor) this.open = null;
            return null;
          }
          return step.value as T;
        },
        resetAsync: async () => {
          if (this.open === cursor) this.reset();
        },
      };
    }
    async finalizeAsync() {
      this.reset();
      this.statement = null;
    }
  }

  class Database {
    constructor(readonly databasePath: string, private db: DatabaseSync) {}
    async execAsync(source: string) {
      await later();
      log.push({ sql: source, params: [] });
      this.db.exec(source);
    }
    async prepareAsync(source: string) {
      await later();
      return new Statement(this.db, source, this.db.prepare(source));
    }
    // The one-off calls prepare, run to the end and finalize, so they leave no statement on a row.
    async runAsync(source: string, ...params: unknown[]) {
      await later();
      const bound = normalize(params);
      log.push({ sql: source, params: bound });
      const { cursor, changes } = execute(this.db.prepare(source), bound);
      cursor?.return?.();
      return { changes };
    }
    async getAllAsync<T>(source: string, ...params: unknown[]) {
      await later();
      const bound = normalize(params);
      log.push({ sql: source, params: bound });
      const { cursor } = execute(this.db.prepare(source), bound);
      const rows: T[] = [];
      if (cursor) for (let step = cursor.next(); !step.done; step = cursor.next()) rows.push(step.value as T);
      return rows;
    }
    async getFirstAsync<T>(source: string, ...params: unknown[]) {
      return (await this.getAllAsync<T>(source, ...params))[0] ?? null;
    }
    async withTransactionAsync(task: () => Promise<void>) {
      await this.execAsync("BEGIN");
      try {
        await task();
        await this.execAsync("COMMIT");
      } catch (error) {
        try {
          await this.execAsync("ROLLBACK");
        } catch {
          // Already rolled back.
        }
        throw error;
      }
    }
    async closeAsync() {
      await later();
      this.db.close();
      openFiles.delete(this.databasePath);
    }
  }

  return {
    log,
    /** The next open throws without the file being damaged, as on a phone that is still locked. */
    failNextOpen: () => void (failNextOpen = true),
    /** The next prepared statement `match` picks throws once, as a full disk makes one. */
    failNextStatement: (match: (sql: string) => boolean) => void (failStatement = match),
    /** Called as each prepared statement runs, so a test can act at an exact point of a write. */
    onStatement: (seen: ((sql: string, params: unknown[]) => void) | null) => void (watch = seen),
    /** Closes every database the cache left open (a test's end, or a restart of the app). */
    closeAll() {
      for (const [path, db] of openFiles) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
        openFiles.delete(path);
      }
    },
    module: {
      async openDatabaseAsync(name: string, _options?: unknown, directory = ".") {
        await later();
        const dir = pathOf(directory);
        mkdirSync(dir, { recursive: true });
        const path = join(dir, name);
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error("unable to open database file");
        }
        const db = new DatabaseSync(path);
        openFiles.set(path, db);
        return new Database(path, db);
      },
      async deleteDatabaseAsync(name: string, directory = ".") {
        await later();
        const path = join(pathOf(directory), name);
        if (openFiles.has(path)) throw new Error("Unable to delete a database that is open");
        for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
      },
    },
  };
}

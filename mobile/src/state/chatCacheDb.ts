// The chat cache's database: chats the person opened, as rows, in SQLite through expo-sqlite's
// asynchronous API (the SQL runs on the module's own thread, not the JS thread). chatCacheLogic.ts
// decides what to write; chatCache.ts ties it to the store.
//
// - `chats`: one row per chat and scope (which computers, see `cacheScopeOf`): its fork and layout,
//   the range of message indexes held, its to-dos, its size, when it was last opened and saved.
// - `messages`: one row per message, keyed by its index in the chat. `runs`: the runs those messages
//   name, with the last index that names each, so a run goes when its messages are cut.
//
// WAL, one transaction per batch of writes, statements prepared once. `secure_delete` overwrites what
// is deleted, and a removal for privacy (a deleted chat, a removed computer) checkpoints the WAL so
// no copy of the old pages is left in it either. SQLite refuses that checkpoint while any statement
// of the connection is still on a row, so a statement read for its first row is reset at once
// (`first`), and a checkpoint that could not finish is owed and tried again after every later call
// (`scrub`). A removal reaches every scope the chat was kept under (`raw_id`: the computer's own id
// for it, which is the same in single and unified view). A database that is damaged, or that a newer
// version made, is deleted and made anew: it is a cache. One that could not be opened for another
// reason (a locked phone, a full disk) is left alone and the cache is off for this run. Every call
// is queued, one at a time, so a transaction never interleaves with another call on the connection.
import { CHAT_CACHE_SCHEMA, type CacheScope, type ChatCacheLimits, type ChatWrite, type DiskChat, viewFromRows } from "./chatCacheLogic";
import type { ChatView } from "./store";
import type { Message, Run } from "@/link/types";

export type SqlValue = string | number | null;
type Result<T> = { getAllAsync(): Promise<T[]>; getFirstAsync(): Promise<T | null>; resetAsync(): Promise<void> };
/** The part of expo-sqlite's statement this file uses. */
export interface SqlStatement {
  executeAsync<T>(params: SqlValue[]): Promise<Result<T>>;
  finalizeAsync(): Promise<void>;
}
/** The part of expo-sqlite's SQLiteDatabase this file uses. */
export interface SqlDatabase {
  execAsync(source: string): Promise<void>;
  prepareAsync(source: string): Promise<SqlStatement>;
  getFirstAsync<T>(source: string, params: SqlValue[]): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
}
/** The part of the expo-sqlite module this file uses. */
export interface SqlDriver {
  openDatabaseAsync(databaseName: string, options?: object, directory?: string): Promise<SqlDatabase>;
  deleteDatabaseAsync(databaseName: string, directory?: string): Promise<void>;
}
/** The module and the folder the database lives in (the boot cache's: in the cache folder, not backed up). */
export type NativeSql = { driver: SqlDriver; directory: string };

export const CHAT_DB_NAME = "chats.db";

/** One step per schema version: MIGRATIONS[n] takes a database at version n to n + 1. */
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS chats (
     scope TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     host TEXT NOT NULL,
     raw_id TEXT NOT NULL,
     servers TEXT NOT NULL,
     fork TEXT NOT NULL,
     layout INTEGER,
     lo INTEGER NOT NULL,
     hi INTEGER NOT NULL,
     total INTEGER NOT NULL,
     todos TEXT,
     bytes INTEGER NOT NULL DEFAULT 0,
     opened_at INTEGER NOT NULL,
     saved_at INTEGER NOT NULL,
     PRIMARY KEY (scope, chat_id)
   ) WITHOUT ROWID;
   CREATE INDEX IF NOT EXISTS chats_opened ON chats (opened_at);
   CREATE INDEX IF NOT EXISTS chats_host ON chats (host, raw_id);
   CREATE TABLE IF NOT EXISTS messages (
     scope TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     body TEXT NOT NULL,
     size INTEGER NOT NULL,
     PRIMARY KEY (scope, chat_id, idx),
     FOREIGN KEY (scope, chat_id) REFERENCES chats (scope, chat_id) ON DELETE CASCADE
   );
   CREATE TABLE IF NOT EXISTS runs (
     scope TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     run_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     body TEXT NOT NULL,
     size INTEGER NOT NULL,
     PRIMARY KEY (scope, chat_id, run_id),
     FOREIGN KEY (scope, chat_id) REFERENCES chats (scope, chat_id) ON DELETE CASCADE
   );
   CREATE INDEX IF NOT EXISTS runs_at ON runs (scope, chat_id, at);`,
];
if (MIGRATIONS.length !== CHAT_CACHE_SCHEMA) throw new Error("chat cache: one migration per schema version");

const STATEMENTS = {
  upsertChat: `INSERT INTO chats (scope, chat_id, host, raw_id, servers, fork, layout, lo, hi, total, todos, bytes, opened_at, saved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT (scope, chat_id) DO UPDATE SET host = excluded.host, raw_id = excluded.raw_id, fork = excluded.fork, layout = excluded.layout,
       lo = excluded.lo, hi = excluded.hi, total = excluded.total, todos = excluded.todos,
       opened_at = MAX(chats.opened_at, excluded.opened_at), saved_at = excluded.saved_at`,
  putMessage: `INSERT INTO messages (scope, chat_id, idx, body, size) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (scope, chat_id, idx) DO UPDATE SET body = excluded.body, size = excluded.size`,
  putRun: `INSERT INTO runs (scope, chat_id, run_id, at, body, size) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (scope, chat_id, run_id) DO UPDATE SET at = excluded.at, body = excluded.body, size = excluded.size`,
  clearMessages: `DELETE FROM messages WHERE scope = ? AND chat_id = ?`,
  clearRuns: `DELETE FROM runs WHERE scope = ? AND chat_id = ?`,
  // The newest index past the chat's caps, counting a run's text with the last message that names it.
  cutPoint: `SELECT idx FROM (
       SELECT m.idx AS idx,
         ROW_NUMBER() OVER (ORDER BY m.idx DESC) AS n,
         SUM(m.size + COALESCE((SELECT SUM(r.size) FROM runs r WHERE r.scope = m.scope AND r.chat_id = m.chat_id AND r.at = m.idx), 0))
           OVER (ORDER BY m.idx DESC ROWS UNBOUNDED PRECEDING) AS running
       FROM messages m WHERE m.scope = ? AND m.chat_id = ?
     ) WHERE n > ? OR running > ? ORDER BY idx DESC LIMIT 1`,
  cutMessages: `DELETE FROM messages WHERE scope = ? AND chat_id = ? AND idx <= ?`,
  cutRuns: `DELETE FROM runs WHERE scope = ? AND chat_id = ? AND at <= ?`,
  settle: `UPDATE chats SET lo = ?3,
       bytes = (SELECT COALESCE(SUM(size), 0) FROM messages WHERE scope = ?1 AND chat_id = ?2)
             + (SELECT COALESCE(SUM(size), 0) FROM runs WHERE scope = ?1 AND chat_id = ?2)
     WHERE scope = ?1 AND chat_id = ?2`,
  dropChat: `DELETE FROM chats WHERE scope = ? AND chat_id = ?`,
  // The same chat of the same computer, under whatever scope it was kept (single view, unified view).
  dropEverywhere: `DELETE FROM chats WHERE host = ? AND raw_id = ?`,
  scopes: `SELECT DISTINCT scope, host, servers FROM chats`,
  dropScope: `DELETE FROM chats WHERE scope = ?`,
  meta: `SELECT fork, layout, lo, hi, total, todos, saved_at FROM chats WHERE scope = ? AND chat_id = ?`,
  messagesIn: `SELECT idx, body FROM messages WHERE scope = ? AND chat_id = ? AND idx >= ? AND idx < ? ORDER BY idx`,
  runsIn: `SELECT run_id, body FROM runs WHERE scope = ? AND chat_id = ? AND at >= ? AND at < ?`,
  touch: `UPDATE chats SET opened_at = MAX(opened_at, ?) WHERE scope = ? AND chat_id = ?`,
  index: `SELECT chat_id, host FROM chats WHERE scope = ?`,
  // Past the cache's caps: beyond the newest-opened `cacheChats`, past `cacheBytes` in that order, or not opened since.
  overCaps: `SELECT scope, chat_id FROM (
       SELECT scope, chat_id, opened_at,
         ROW_NUMBER() OVER (ORDER BY opened_at DESC, saved_at DESC) AS n,
         SUM(bytes) OVER (ORDER BY opened_at DESC, saved_at DESC ROWS UNBOUNDED PRECEDING) AS running
       FROM chats
     ) WHERE n > ? OR running > ? OR opened_at < ?`,
  forgetServer: `DELETE FROM chats WHERE host = ? OR instr(servers, ?) > 0`,
} as const;
type Prepared = Record<keyof typeof STATEMENTS, SqlStatement>;

type MetaRow = { fork: string; layout: number | null; lo: number; hi: number; total: number; todos: string | null; saved_at: number };
export type StoredChat = { disk: DiskChat; view: ChatView };
export type WriteItem = { chatId: string; host: string; rawId: string; plan: ChatWrite; openedAt: number };
/** A chat to remove: its id in this scope, and the computer's own id for it. */
export type Gone = { chatId: string; host: string; rawId: string };
export type WriteResult = {
  /** A chat over its own caps: messages before this index were cut. */
  floors: Map<string, number>;
  /** A chat none of whose messages fit its caps: it is not on the device. */
  dropped: string[];
  /** Chats removed for the whole cache's caps, least recently opened first. */
  evicted: { scope: string; chatId: string }[];
};

const serversOf = (scope: CacheScope) => "," + scope.servers.join(",") + ",";
const diskOf = (row: MetaRow): DiskChat & { todos: string | null } => ({ fork: row.fork, layout: row.layout, lo: row.lo, hi: row.hi, total: row.total, savedAt: row.saved_at, todos: row.todos });

async function all<T>(statement: SqlStatement, params: SqlValue[]): Promise<T[]> {
  return (await statement.executeAsync<T>(params)).getAllAsync();
}
// A statement read for one row stays on that row, and holds a read of the database open, until it
// is reset: SQLite then refuses the checkpoint that scrubs deleted text (`scrub`). Reset at once.
async function first<T>(statement: SqlStatement, params: SqlValue[]): Promise<T | null> {
  const result = await statement.executeAsync<T>(params);
  try {
    return await result.getFirstAsync();
  } finally {
    await result.resetAsync().catch(() => {});
  }
}
async function run(statement: SqlStatement, params: SqlValue[]): Promise<void> {
  await statement.executeAsync(params);
}

/** A database a newer version of the app made: this version can't read it. */
class NewerSchema extends Error {}
/** SQLite's words for a file that is no database, or a damaged one (SQLITE_NOTADB, SQLITE_CORRUPT). */
const DAMAGED = /not a database|malformed|corrupt|NOTADB/i;

/** Brings a database to this version's schema. False for one a newer version made. Throws when it can't be read. */
async function migrate(db: SqlDatabase): Promise<boolean> {
  await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
  const version = (await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version", []))?.user_version ?? 0;
  if (version > CHAT_CACHE_SCHEMA) return false;
  if (version < CHAT_CACHE_SCHEMA) {
    await db.withTransactionAsync(async () => {
      for (const step of MIGRATIONS.slice(version)) await db.execAsync(step);
      await db.execAsync(`PRAGMA user_version = ${CHAT_CACHE_SCHEMA}`);
    });
  }
  // A file that isn't a database fails here at the latest.
  await db.getFirstAsync("SELECT count(*) AS n FROM chats", []);
  return true;
}

/**
 * Opens the chat cache, or null when this build has no SQLite or the database can't be made: the
 * app then works as before, from the computer. A database that can't be read, or that a newer
 * version made, is deleted and made anew. Never throws.
 */
export async function openChatDb(native: NativeSql | null, name = CHAT_DB_NAME): Promise<ChatDb | null> {
  if (!native) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let db: SqlDatabase | null = null;
    try {
      db = await native.driver.openDatabaseAsync(name, undefined, native.directory);
      if (!(await migrate(db))) throw new NewerSchema();
      const prepared = {} as Prepared;
      for (const [key, source] of Object.entries(STATEMENTS)) prepared[key as keyof Prepared] = await db.prepareAsync(source);
      return new ChatDb(db, prepared);
    } catch (error) {
      await db?.closeAsync().catch(() => {});
      // Only a database that is damaged or too new is deleted. Anything else (the phone is locked
      // and the file can't be read yet, the disk is full) may pass: the chats kept so far stay.
      if (!(error instanceof NewerSchema) && !DAMAGED.test(String((error as Error)?.message ?? error))) return null;
      await native.driver.deleteDatabaseAsync(name, native.directory).catch(() => {});
    }
  }
  return null;
}

export class ChatDb {
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** A removal's checkpoint could not finish: deleted text may still be in the WAL until one does. */
  private scrubOwed = false;

  constructor(private readonly db: SqlDatabase, private readonly s: Prepared) {}

  /** One call at a time, in the order asked. A failed call fails alone. An owed scrub is tried after each. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.closed) throw new Error("The chat cache is closed");
      try {
        return await work();
      } finally {
        if (this.scrubOwed && !this.closed) await this.scrub();
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** True while deleted text may still be in the database's write-ahead log (a checkpoint is owed). */
  owesScrub(): boolean {
    return this.scrubOwed;
  }

  /** Resolves once every call asked so far has finished. */
  idle(): Promise<void> {
    return this.queue.then(() => {});
  }

  /** Writes a batch of chats in one transaction, applies each chat's caps, then the whole cache's. */
  write(scope: CacheScope, items: readonly WriteItem[], limits: ChatCacheLimits, now: number): Promise<WriteResult> {
    return this.serial(async () => {
      const result: WriteResult = { floors: new Map(), dropped: [], evicted: [] };
      const { s } = this;
      await this.db.withTransactionAsync(async () => {
        for (const { chatId, host, rawId, plan, openedAt } of items) {
          const key = [scope.key, chatId];
          if (plan.reset) {
            await run(s.clearMessages, key);
            await run(s.clearRuns, key);
          }
          const head = plan.head;
          await run(s.upsertChat, [scope.key, chatId, host, rawId, serversOf(scope), head.fork, head.layout, head.lo, head.hi, head.total, head.todos, openedAt, head.savedAt]);
          for (const row of plan.messages) await run(s.putMessage, [scope.key, chatId, row.idx, row.body, row.body.length]);
          for (const row of plan.runs) await run(s.putRun, [scope.key, chatId, row.id, row.at, row.body, row.body.length]);
          let lo = head.lo;
          const cut = await first<{ idx: number }>(s.cutPoint, [...key, limits.chatMessages, limits.chatBytes]);
          if (cut) {
            await run(s.cutMessages, [...key, cut.idx]);
            await run(s.cutRuns, [...key, cut.idx]);
            lo = Math.max(lo, cut.idx + 1);
            result.floors.set(chatId, cut.idx + 1);
          }
          if (lo >= head.hi) {
            await run(s.dropChat, key);
            result.dropped.push(chatId);
          } else await run(s.settle, [...key, lo]);
        }
        const over = await all<{ scope: string; chat_id: string }>(s.overCaps, [limits.cacheChats, limits.cacheBytes, now - limits.maxAgeMs]);
        for (const row of over) {
          await run(s.dropChat, [row.scope, row.chat_id]);
          result.evicted.push({ scope: row.scope, chatId: row.chat_id });
        }
      });
      return result;
    });
  }

  /** What the device holds of a chat apart from its rows, or null. */
  meta(scope: CacheScope, chatId: string): Promise<DiskChat | null> {
    return this.serial(async () => {
      const row = await first<MetaRow>(this.s.meta, [scope.key, chatId]);
      return row ? diskOf(row) : null;
    });
  }

  /** The chat's newest `count` messages and the runs they name, or null when the device has none. */
  read(scope: CacheScope, chatId: string, count: number): Promise<StoredChat | null> {
    return this.serial(async () => {
      const row = await first<MetaRow>(this.s.meta, [scope.key, chatId]);
      if (!row) return null;
      const disk = diskOf(row);
      const start = Math.max(disk.lo, disk.hi - count);
      const rows = await all<{ idx: number; body: string }>(this.s.messagesIn, [scope.key, chatId, start, disk.hi]);
      const runs = await all<{ run_id: string; body: string }>(this.s.runsIn, [scope.key, chatId, start, disk.hi]);
      const view = viewFromRows(disk, rows, runs);
      return view ? { disk, view } : null;
    });
  }

  /** Up to `count` messages just before index `before`, as one unbroken run ending there, with their runs. */
  readEarlier(scope: CacheScope, chatId: string, before: number, count: number): Promise<{ disk: DiskChat; from: number; messages: Message[]; runs: Run[] } | null> {
    return this.serial(async () => {
      const row = await first<MetaRow>(this.s.meta, [scope.key, chatId]);
      if (!row) return null;
      const disk = diskOf(row);
      const start = Math.max(disk.lo, before - count);
      if (start >= before) return null;
      const rows = await all<{ idx: number; body: string }>(this.s.messagesIn, [scope.key, chatId, start, before]);
      let at = rows.length;
      while (at > 0 && rows[at - 1]!.idx === before - (rows.length - at) - 1) at--;
      const kept = rows.slice(at);
      if (!kept.length) return null;
      const from = kept[0]!.idx;
      const runs = await all<{ run_id: string; body: string }>(this.s.runsIn, [scope.key, chatId, from, before]);
      return { disk, from, messages: kept.map((one) => JSON.parse(one.body) as Message), runs: runs.map((one) => JSON.parse(one.body) as Run) };
    });
  }

  /** The person opened the chat: it is the last to go for the cache's caps. */
  touch(scope: CacheScope, chatId: string, at: number): Promise<void> {
    return this.serial(() => run(this.s.touch, [at, scope.key, chatId]));
  }

  /** Every chat the device holds for a scope, and the computer each belongs to. */
  index(scope: CacheScope): Promise<Map<string, string>> {
    return this.serial(async () => new Map((await all<{ chat_id: string; host: string }>(this.s.index, [scope.key])).map((row) => [row.chat_id, row.host])));
  }

  /**
   * Removes chats the phone may no longer show, leaving no copy of their text in the file: in this
   * scope, and under every other scope the same chat of the same computer was kept (the person looked
   * at it in single view before, and in unified view now).
   */
  removeChats(scope: CacheScope, chats: readonly Gone[]): Promise<void> {
    if (!chats.length) return this.idle();
    return this.serial(async () => {
      await this.db.withTransactionAsync(async () => {
        for (const { chatId, host, rawId } of chats) {
          await run(this.s.dropChat, [scope.key, chatId]);
          await run(this.s.dropEverywhere, [host, rawId]);
        }
      });
      await this.scrub();
    });
  }

  /** Removes everything of one computer, in every scope that names it (it was unpaired or removed this phone). */
  forgetServer(serverId: string): Promise<void> {
    return this.serial(async () => {
      await run(this.s.forgetServer, [serverId, "," + serverId + ","]);
      await this.scrub();
    });
  }

  /**
   * Removes every scope that names a computer the phone is no longer paired with: a removal that
   * was asked for and never ran (the app was closed first) is made good at the next launch.
   * Returns how many scopes went.
   */
  keepOnly(paired: readonly string[]): Promise<number> {
    return this.serial(async () => {
      const known = new Set(paired);
      const rows = await all<{ scope: string; host: string; servers: string }>(this.s.scopes, []);
      const stale = [...new Set(rows.filter((row) => !known.has(row.host) || row.servers.split(",").some((id) => id && !known.has(id))).map((row) => row.scope))];
      if (!stale.length) return 0;
      await this.db.withTransactionAsync(async () => {
        for (const scope of stale) await run(this.s.dropScope, [scope]);
      });
      await this.scrub();
      return stale.length;
    });
  }

  // `secure_delete` zeroes what was deleted in the database; the WAL still has the pages from before
  // until a checkpoint copies the new ones back and truncates it. The pragma answers one row:
  // `busy` is not 0 when it could not finish (another statement was still on a row), and it throws
  // when the connection is locked. Either way it is owed, and tried again after the next call.
  private async scrub() {
    try {
      const row = await this.db.getFirstAsync<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)", []);
      this.scrubOwed = !!row && row.busy !== 0;
    } catch {
      this.scrubOwed = true;
    }
  }

  close(): Promise<void> {
    return this.serial(async () => {
      this.closed = true;
      for (const statement of Object.values(this.s)) await statement.finalizeAsync().catch(() => {});
      await this.db.closeAsync();
    }).catch(() => {});
  }
}

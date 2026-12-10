// Per-panel SQLite engine (`frames/<frameId>.db`, 16 MiB cap) and strict SQL statement allowlist.
// Contract: docs/personal-continuity-spec.md (§9).
//
// Security model:
// - Host-local only: `<data>/frames/<frameId>.db` never leaves the host except in conversion
//   snapshots and same-owner node-convert bundles.
// - Hard 16 MiB storage cap enforced atomically via SQLite `page_size = 4096` and
//   `max_page_count = 4096`, plus pre-write parameter checks and WAL checkpointing.
// - Strict SQL tokenizer + single-statement allowlist:
//   - `query`: read-only `SELECT` or `WITH ... SELECT` (also executed under `PRAGMA query_only = ON`).
//   - `exec`: safe table DML/DDL (`INSERT`, `UPDATE`, `DELETE`, `CREATE/ALTER/DROP TABLE|INDEX`).
//   - Always rejects stacked statements, `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `REINDEX`,
//     triggers, views, virtual tables, transaction control statements, and extension loading.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PANEL_DB_PAGE_SIZE = 4096;
export const PANEL_DB_MAX_PAGES = 4096;
export const PANEL_DB_MAX_BYTES = PANEL_DB_PAGE_SIZE * PANEL_DB_MAX_PAGES; // 16 MiB
export const PANEL_DB_MAX_SQL_CHARS = 16 * 1024;
export const PANEL_DB_MAX_PARAMS = 100;
export const PANEL_DB_MAX_PARAM_BYTES = 4 * 1024 * 1024;
export const PANEL_DB_MAX_ROWS = 1000;
export const PANEL_DB_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const PANEL_DB_WAL_CHECKPOINT_BYTES = 2 * 1024 * 1024;

const SAFE_FRAME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FORBIDDEN_ANYWHERE = new Set([
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "VACUUM",
  "REINDEX",
  "LOAD_EXTENSION",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "EXPLAIN",
  "TRIGGER",
  "VIRTUAL",
  "TEMP",
  "TEMPORARY",
]);

const FORBIDDEN_IN_QUERY = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "ANALYZE",
]);

const FORBIDDEN_FUNCTIONS = new Set([
  "load_extension",
  "sqlite_load_extension",
  "fts3_tokenizer",
  "zeroblob",
  "randomblob",
]);

const FORBIDDEN_WRITE_TARGETS = new Set([
  "sqlite_master",
  "sqlite_schema",
  "sqlite_temp_master",
  "sqlite_temp_schema",
  "sqlite_sequence",
]);

/**
 * Tokenize SQL while properly handling single/double/backtick/bracket quotes, `--` line comments,
 * and `/* ... *\/` block comments. Rejects unterminated quotes, comments, and NUL bytes.
 * Returns tokens with `{ kind: "word" | "quoted" | "string" | "semi" | "lparen" | "rparen" | "other", value, upper }`.
 */
export function tokenizeSql(sql) {
  if (typeof sql !== "string") throw new Error("SQL statement must be a string.");
  if (sql.includes("\0")) throw new Error("SQL statement contains invalid characters.");
  if (sql.length > PANEL_DB_MAX_SQL_CHARS) {
    throw new Error(`SQL statement exceeds ${PANEL_DB_MAX_SQL_CHARS} characters.`);
  }
  const tokens = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < n - 1) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error("Unterminated SQL block comment.");
      continue;
    }

    // Single-quoted string literal ('...' with '' escaping)
    if (ch === "'") {
      i += 1;
      let text = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            text += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        text += sql[i];
        i += 1;
      }
      if (!closed) throw new Error("Unterminated SQL string literal.");
      tokens.push({ kind: "string", value: text, upper: "" });
      continue;
    }

    // Double-quoted or backtick-quoted identifier
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      let ident = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            ident += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (!closed) throw new Error("Unterminated SQL identifier.");
      tokens.push({ kind: "quoted", value: ident, upper: ident.toUpperCase() });
      continue;
    }

    // Bracket-quoted identifier ([...])
    if (ch === "[") {
      i += 1;
      let ident = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "]") {
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (!closed) throw new Error("Unterminated SQL bracket identifier.");
      tokens.push({ kind: "quoted", value: ident, upper: ident.toUpperCase() });
      continue;
    }

    // Semicolon
    if (ch === ";") {
      tokens.push({ kind: "semi", value: ";", upper: ";" });
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", upper: "(" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", upper: ")" });
      i += 1;
      continue;
    }

    // Word / keyword / unquoted identifier / blob literal X'...'
    if (/[A-Za-z_]/.test(ch)) {
      if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
        i += 2;
        let hex = "";
        let closed = false;
        while (i < n) {
          if (sql[i] === "'") {
            i += 1;
            closed = true;
            break;
          }
          hex += sql[i];
          i += 1;
        }
        if (!closed) throw new Error("Unterminated SQL blob literal.");
        tokens.push({ kind: "string", value: hex, upper: "" });
        continue;
      }
      let start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const word = sql.slice(start, i);
      tokens.push({ kind: "word", value: word, upper: word.toUpperCase() });
      continue;
    }

    // Numbers or punctuation/operators
    if (/[0-9]/.test(ch)) {
      let start = i;
      i += 1;
      while (i < n && /[0-9.eE+-]/.test(sql[i])) i += 1;
      tokens.push({ kind: "other", value: sql.slice(start, i), upper: "" });
      continue;
    }

    tokens.push({ kind: "other", value: ch, upper: ch });
    i += 1;
  }

  return tokens;
}

/**
 * Strip at most one trailing semicolon and ensure no other semicolons exist.
 */
function ensureSingleStatement(tokens) {
  if (!tokens.length) throw new Error("SQL statement is empty.");
  const end = tokens[tokens.length - 1].kind === "semi" ? tokens.length - 1 : tokens.length;
  const trimmed = tokens.slice(0, end);
  if (!trimmed.length) throw new Error("SQL statement is empty.");
  if (trimmed.some((tok) => tok.kind === "semi")) {
    throw new Error("Stacked SQL statements are not allowed.");
  }
  return trimmed;
}

/**
 * Find the main verb after a `WITH [RECURSIVE] ...` CTE prefix by skipping parenthesized CTE bodies.
 */
function findWithMainKeyword(tokens) {
  let depth = 0;
  let sawAs = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "lparen") {
      depth += 1;
      continue;
    }
    if (tok.kind === "rparen") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && tok.kind === "word") {
      if (tok.upper === "AS") {
        sawAs = true;
      } else if (sawAs && (tok.upper === "SELECT" || tok.upper === "INSERT" || tok.upper === "UPDATE" || tok.upper === "DELETE" || tok.upper === "REPLACE" || tok.upper === "VALUES")) {
        return tok.upper;
      }
    }
  }
  return null;
}

const SCHEMA_TARGET_KEYWORDS = new Set(["TABLE", "INDEX", "INTO", "UPDATE", "FROM", "JOIN"]);
const CONFLICT_ACTIONS = new Set(["ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK"]);

/**
 * Rejects any reference to the `temp` / `temporary` schema (including quoted `"temp".t`)
 * and any non-`main` schema qualifier in DDL/DML/FROM/JOIN positions.
 */
function assertNoForbiddenSchemaQualifiers(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const next = tokens[i + 1];

    // Block `temp.` / `temporary.` anywhere (whether unquoted or quoted).
    if (
      (tok.kind === "word" || tok.kind === "quoted") &&
      (tok.upper === "TEMP" || tok.upper === "TEMPORARY") &&
      next?.kind === "other" &&
      next.value === "."
    ) {
      throw new Error("Accessing the temp schema is not allowed in panel databases.");
    }

    // Block any non-`main` schema qualifier in table/index target positions.
    if (tok.kind === "word" && SCHEMA_TARGET_KEYWORDS.has(tok.upper)) {
      let j = i + 1;
      // Skip optional `IF [NOT] EXISTS` (CREATE/DROP TABLE|INDEX).
      if (tokens[j]?.kind === "word" && tokens[j].upper === "IF") {
        j += 1;
        if (tokens[j]?.kind === "word" && tokens[j].upper === "NOT") j += 1;
        if (tokens[j]?.kind === "word" && tokens[j].upper === "EXISTS") j += 1;
      }
      // Skip optional `OR ABORT|FAIL|IGNORE|REPLACE|ROLLBACK` (UPDATE OR ...).
      if (tok.upper === "UPDATE" && tokens[j]?.kind === "word" && tokens[j].upper === "OR") {
        j += 1;
        if (tokens[j]?.kind === "word" && CONFLICT_ACTIONS.has(tokens[j].upper)) j += 1;
      }
      const target = tokens[j];
      const dot = tokens[j + 1];
      if ((target?.kind === "word" || target?.kind === "quoted") && dot?.kind === "other" && dot.value === ".") {
        if (target.upper !== "MAIN") {
          throw new Error(`Schema qualifier ${target.value} is not allowed in panel databases.`);
        }
      }
    }
  }
}

/**
 * Validate a SQL statement against the strict per-panel allowlist.
 * @param {string} sql
 * @param {"query" | "exec"} mode
 * @returns {string} cleaned statement text (trimmed, without trailing semicolon)
 */
export function validatePanelSql(sql, mode) {
  if (mode !== "query" && mode !== "exec") {
    throw new Error("Invalid SQL execution mode.");
  }
  const tokens = ensureSingleStatement(tokenizeSql(sql));
  assertNoForbiddenSchemaQualifiers(tokens);

  // Scan every non-string token for globally forbidden keywords and dangerous function calls.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "word") {
      if (FORBIDDEN_ANYWHERE.has(tok.upper)) {
        throw new Error(`SQL keyword ${tok.upper} is not allowed in panel databases.`);
      }
      // Reject any pragma_* table-valued function or dangerous SQLite extension functions.
      const next = tokens[i + 1];
      if (next?.kind === "lparen") {
        const lower = tok.value.toLowerCase();
        if (FORBIDDEN_FUNCTIONS.has(lower) || lower.startsWith("pragma_")) {
          throw new Error(`SQL function ${tok.value} is not allowed in panel databases.`);
        }
      }
    } else if (tok.kind === "quoted") {
      const next = tokens[i + 1];
      if (next?.kind === "lparen") {
        const lower = tok.value.toLowerCase();
        if (FORBIDDEN_FUNCTIONS.has(lower) || lower.startsWith("pragma_")) {
          throw new Error(`SQL function ${tok.value} is not allowed in panel databases.`);
        }
      }
    }
  }

  const first = tokens[0];
  if (first.kind !== "word") {
    throw new Error("SQL statement must begin with an allowed keyword.");
  }

  if (mode === "query") {
    for (const tok of tokens) {
      if (tok.kind === "word" && FORBIDDEN_IN_QUERY.has(tok.upper)) {
        throw new Error(`SQL keyword ${tok.upper} is not allowed in read-only queries.`);
      }
    }
    if (first.upper === "SELECT") {
      return sql.trim().replace(/;+\s*$/, "");
    }
    if (first.upper === "WITH") {
      const mainVerb = findWithMainKeyword(tokens);
      if (mainVerb !== "SELECT") {
        throw new Error("WITH queries must execute a read-only SELECT.");
      }
      return sql.trim().replace(/;+\s*$/, "");
    }
    throw new Error("Only read-only SELECT or WITH queries are allowed in query().");
  }

  // mode === "exec": allow safe table DML/DDL only.
  // Reject writes referencing sqlite_* internal schema tables.
  for (const tok of tokens) {
    if ((tok.kind === "word" || tok.kind === "quoted") && FORBIDDEN_WRITE_TARGETS.has(tok.value.toLowerCase())) {
      throw new Error(`Modifying system table ${tok.value} is not allowed.`);
    }
  }

  const verb = first.upper;
  if (verb === "INSERT" || verb === "UPDATE" || verb === "DELETE") {
    return sql.trim().replace(/;+\s*$/, "");
  }

  if (verb === "CREATE") {
    const second = tokens[1];
    if (!second || second.kind !== "word") {
      throw new Error("CREATE statements must create a TABLE or INDEX.");
    }
    if (second.upper === "TABLE") {
      return sql.trim().replace(/;+\s*$/, "");
    }
    if (second.upper === "INDEX") {
      return sql.trim().replace(/;+\s*$/, "");
    }
    if (second.upper === "UNIQUE" && tokens[2]?.kind === "word" && tokens[2].upper === "INDEX") {
      return sql.trim().replace(/;+\s*$/, "");
    }
    throw new Error("Only CREATE TABLE and CREATE [UNIQUE] INDEX are allowed in exec().");
  }

  if (verb === "ALTER") {
    if (tokens[1]?.kind === "word" && tokens[1].upper === "TABLE") {
      return sql.trim().replace(/;+\s*$/, "");
    }
    throw new Error("Only ALTER TABLE is allowed in exec().");
  }

  if (verb === "DROP") {
    const second = tokens[1];
    if (second?.kind === "word" && (second.upper === "TABLE" || second.upper === "INDEX")) {
      return sql.trim().replace(/;+\s*$/, "");
    }
    throw new Error("Only DROP TABLE and DROP INDEX are allowed in exec().");
  }

  throw new Error(`SQL statement ${verb} is not allowed in exec().`);
}

/**
 * Validate and normalize bound SQL parameters (positional array or named object).
 * Booleans are normalized to 1/0 for SQLite compatibility; non-scalar values are rejected.
 */
export function normalizeSqlParams(params) {
  if (params === undefined || params === null) return { kind: "positional", values: [] };

  const normalizeScalar = (val, label) => {
    if (val === null || val === undefined) return null;
    if (typeof val === "string") return val;
    if (typeof val === "number") {
      if (!Number.isFinite(val)) throw new Error(`Invalid numeric SQL parameter (${label}).`);
      return val;
    }
    if (typeof val === "boolean") return val ? 1 : 0;
    throw new Error(`Unsupported SQL parameter type for ${label}.`);
  };

  if (Array.isArray(params)) {
    if (params.length > PANEL_DB_MAX_PARAMS) {
      throw new Error(`Too many SQL parameters (maximum ${PANEL_DB_MAX_PARAMS}).`);
    }
    const values = params.map((v, i) => normalizeScalar(v, `index ${i}`));
    const serializedBytes = Buffer.byteLength(JSON.stringify(values), "utf8");
    if (serializedBytes > PANEL_DB_MAX_PARAM_BYTES) {
      throw new Error("SQL parameters exceed size limit.");
    }
    return { kind: "positional", values };
  }

  if (typeof params === "object") {
    const keys = Object.keys(params);
    if (keys.length > PANEL_DB_MAX_PARAMS) {
      throw new Error(`Too many SQL parameters (maximum ${PANEL_DB_MAX_PARAMS}).`);
    }
    const values = {};
    for (const key of keys) {
      if (key === "__proto__" || key === "constructor" || key === "prototype" || !key || key.length > 120) {
        throw new Error("Invalid SQL parameter name.");
      }
      values[key] = normalizeScalar(params[key], key);
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(values), "utf8");
    if (serializedBytes > PANEL_DB_MAX_PARAM_BYTES) {
      throw new Error("SQL parameters exceed size limit.");
    }
    return { kind: "named", values };
  }

  throw new Error("SQL parameters must be an array or object.");
}

function toJsonSafe(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }
  return value;
}

function assertValidFrameId(frameId) {
  if (typeof frameId !== "string" || !SAFE_FRAME_ID_RE.test(frameId)) {
    throw new Error("Invalid panel frame id.");
  }
}

function isCapError(error) {
  const msg = String(error?.message ?? error ?? "");
  return /database or disk is full|SQLITE_FULL|max_page_count/i.test(msg);
}

/**
 * Manages per-panel SQLite databases under `<framesDir>/<frameId>.db`.
 */
export class PanelSqliteStore {
  /**
   * @param {string} framesDir - Directory storing `<frameId>.html`, `<frameId>.db`, etc.
   * @param {{ maxBytes?: number }} [options]
   */
  constructor(framesDir, options = {}) {
    this.framesDir = framesDir;
    this.maxBytes =
      Number.isInteger(options.maxBytes) && options.maxBytes >= PANEL_DB_PAGE_SIZE * 4
        ? options.maxBytes
        : PANEL_DB_MAX_BYTES;
    this.maxPages = Math.max(4, Math.floor(this.maxBytes / PANEL_DB_PAGE_SIZE));
    /** @type {Map<string, DatabaseSync>} */
    this.handles = new Map();
  }

  dbPath(frameId) {
    assertValidFrameId(frameId);
    return join(this.framesDir, `${frameId}.db`);
  }

  exists(frameId) {
    if (typeof frameId !== "string" || !SAFE_FRAME_ID_RE.test(frameId)) return false;
    return existsSync(this.dbPath(frameId));
  }

  /**
   * Open or initialize `<framesDir>/<frameId>.db` with WAL mode and the 16 MiB page cap.
   */
  open(frameId) {
    assertValidFrameId(frameId);
    const existing = this.handles.get(frameId);
    if (existing) return existing;

    mkdirSync(this.framesDir, { recursive: true, mode: 0o700 });
    const file = this.dbPath(frameId);
    const isNew = !existsSync(file);
    const db = new DatabaseSync(file, { allowExtension: false, timeout: 3000 });
    try {
      if (isNew) {
        db.exec(`PRAGMA page_size = ${PANEL_DB_PAGE_SIZE};`);
      }
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec("PRAGMA trusted_schema = OFF;");
      db.exec("PRAGMA temp_store = MEMORY;");
      db.exec(`PRAGMA journal_size_limit = ${PANEL_DB_WAL_CHECKPOINT_BYTES};`);
      db.exec(`PRAGMA max_page_count = ${this.maxPages};`);
      if (existsSync(file)) {
        try {
          chmodSync(file, 0o600);
        } catch {}
      }
    } catch (error) {
      try {
        db.close();
      } catch {}
      throw error;
    }
    this.handles.set(frameId, db);
    return db;
  }

  /** Ensure `<frameId>.db` exists on disk (initialized with schema page / WAL). */
  ensure(frameId) {
    const db = this.open(frameId);
    // Touch user_version on a newly created empty file so SQLite writes the database header.
    const row = db.prepare("PRAGMA page_count;").get();
    if (!row || Number(row.page_count ?? 0) === 0) {
      db.exec("PRAGMA user_version = 1;");
    }
    return this.dbPath(frameId);
  }

  /** Current size of `<frameId>.db` in bytes (logical pages * page_size, and on-disk bytes). */
  sizeBytes(frameId) {
    if (!this.exists(frameId)) return 0;
    const db = this.open(frameId);
    const pageCount = Number(db.prepare("PRAGMA page_count;").get()?.page_count ?? 0);
    const pageSize = Number(db.prepare("PRAGMA page_size;").get()?.page_size ?? PANEL_DB_PAGE_SIZE);
    const diskBytes = statSync(this.dbPath(frameId)).size;
    return Math.max(pageCount * pageSize, diskBytes);
  }

  /** Run a read-only allowlisted SELECT/WITH query with bound parameters. */
  query(frameId, sql, params) {
    const cleanSql = validatePanelSql(sql, "query");
    const bound = normalizeSqlParams(params);
    const db = this.open(frameId);

    db.exec("PRAGMA query_only = ON;");
    try {
      const stmt = db.prepare(cleanSql);
      const iter =
        bound.kind === "named"
          ? stmt.iterate(bound.values)
          : bound.values.length > 0
            ? stmt.iterate(...bound.values)
            : stmt.iterate();

      let columns = [];
      const rows = [];
      let totalBytes = 2;
      let truncated = false;

      for (const raw of iter) {
        if (rows.length >= PANEL_DB_MAX_ROWS) {
          truncated = true;
          break;
        }
        if (columns.length === 0) {
          columns = Object.keys(raw);
        }
        const clean = {};
        for (const key of Object.keys(raw)) {
          clean[key] = toJsonSafe(raw[key]);
        }
        const rowBytes = Buffer.byteLength(JSON.stringify(clean), "utf8") + 1;
        if (totalBytes + rowBytes > PANEL_DB_MAX_RESULT_BYTES) {
          truncated = true;
          break;
        }
        totalBytes += rowBytes;
        rows.push(clean);
      }

      return {
        rows,
        columns,
        ...(truncated ? { truncated: true } : {}),
      };
    } finally {
      try {
        db.exec("PRAGMA query_only = OFF;");
      } catch {}
    }
  }

  /** Run an allowlisted DML/DDL write statement with bound parameters and atomic 16 MiB cap enforcement. */
  exec(frameId, sql, params) {
    const cleanSql = validatePanelSql(sql, "exec");
    const bound = normalizeSqlParams(params);
    const db = this.open(frameId);

    // Re-assert max_page_count in case the handle was reopened or restored.
    db.exec(`PRAGMA max_page_count = ${this.maxPages};`);

    try {
      const stmt = db.prepare(cleanSql);
      const info =
        bound.kind === "named"
          ? stmt.run(bound.values)
          : bound.values.length > 0
            ? stmt.run(...bound.values)
            : stmt.run();

      // Keep WAL compact when it grows large.
      const walPath = this.dbPath(frameId) + "-wal";
      if (existsSync(walPath) && statSync(walPath).size > PANEL_DB_WAL_CHECKPOINT_BYTES) {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {}
      }

      return {
        changes: toJsonSafe(info?.changes ?? 0),
        lastInsertRowid: info?.lastInsertRowid != null ? toJsonSafe(info.lastInsertRowid) : null,
      };
    } catch (error) {
      if (isCapError(error)) {
        throw new Error(`Panel database exceeds the ${Math.round(this.maxBytes / (1024 * 1024))} MiB size limit.`);
      }
      throw error;
    }
  }

  /**
   * Capture a consistent standalone SQLite snapshot into `destPath` using `VACUUM INTO` via a temp file + rename.
   * Opens transiently when no handle is open so uncommitted WAL frames left on disk after a restart are
   * recovered into the snapshot without leaking handles. Returns `{ bytes }` of the snapshot file.
   */
  snapshotTo(frameId, destPath) {
    assertValidFrameId(frameId);
    const existing = this.handles.get(frameId);
    const db = existing ?? new DatabaseSync(this.dbPath(frameId), { allowExtension: false, timeout: 3000 });
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
    const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    rmSync(tmp, { force: true });
    try {
      const escaped = tmp.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}';`);
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      const bytes = statSync(tmp).size;
      if (bytes > this.maxBytes) {
        rmSync(tmp, { force: true });
        throw new Error(`Panel database snapshot exceeds the ${Math.round(this.maxBytes / (1024 * 1024))} MiB size limit.`);
      }
      renameSync(tmp, destPath);
      return { bytes };
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    } finally {
      if (!existing) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  /**
   * Verify a SQLite snapshot file is within the size limit and passes `PRAGMA quick_check(1)`.
   */
  verifySnapshot(snapshotPath) {
    if (!existsSync(snapshotPath)) {
      throw new Error("Database snapshot is missing.");
    }
    const size = statSync(snapshotPath).size;
    if (size <= 0 || size > this.maxBytes) {
      throw new Error("Database snapshot exceeds size limit.");
    }
    const probe = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false, timeout: 2000 });
    try {
      const check = probe.prepare("PRAGMA quick_check(1);").get();
      const firstVal = check ? Object.values(check)[0] : null;
      if (firstVal !== "ok") throw new Error("Database snapshot failed integrity check.");
    } finally {
      probe.close();
    }
    return size;
  }

  /**
   * Atomically restore `<frameId>.db` from a verified SQLite snapshot file.
   */
  restoreFrom(frameId, snapshotPath) {
    assertValidFrameId(frameId);
    this.verifySnapshot(snapshotPath);

    this.close(frameId);
    mkdirSync(this.framesDir, { recursive: true, mode: 0o700 });
    const target = this.dbPath(frameId);
    const tmp = `${target}.restore.${process.pid}.${Date.now()}`;
    try {
      copyFileSync(snapshotPath, tmp);
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      rmSync(target + "-wal", { force: true });
      rmSync(target + "-shm", { force: true });
      renameSync(tmp, target);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    // Re-open to re-apply WAL mode and max_page_count immediately.
    this.open(frameId);
  }

  /**
   * Read a bounded, read-only JSON dump of user tables for explicit static snapshot export.
   * Never exposes raw `.db` files or SQLite internal tables.
   */
  readStaticTables(frameId, { maxTables = 20, maxRowsPerTable = 250, maxTotalBytes = 512 * 1024 } = {}) {
    if (!this.exists(frameId)) return {};
    const db = this.open(frameId);
    db.exec("PRAGMA query_only = ON;");
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
        .all()
        .slice(0, maxTables);
      const out = {};
      let usedBytes = 2;
      for (const entry of tables) {
        const name = String(entry?.name ?? "");
        if (!name || name.startsWith("sqlite_")) continue;
        const quoted = `"${name.replace(/"/g, '""')}"`;
        const iter = db.prepare(`SELECT * FROM ${quoted} LIMIT ${maxRowsPerTable + 1};`).iterate();
        let truncated = false;
        const rows = [];
        for (const raw of iter) {
          if (rows.length >= maxRowsPerTable) {
            truncated = true;
            break;
          }
          const clean = {};
          for (const key of Object.keys(raw)) clean[key] = toJsonSafe(raw[key]);
          const rowBytes = Buffer.byteLength(JSON.stringify(clean), "utf8") + 2;
          if (usedBytes + rowBytes > maxTotalBytes) {
            truncated = true;
            break;
          }
          usedBytes += rowBytes;
          rows.push(clean);
        }
        out[name] = {
          columns: rows.length > 0 ? Object.keys(rows[0]) : [],
          rows,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      return out;
    } finally {
      try {
        db.exec("PRAGMA query_only = OFF;");
      } catch {}
    }
  }

  /**
   * Checkpoint WAL on one database before backup/export. Opens transiently if an unopened
   * database has a `-wal` file on disk so post-restart WAL rows are never silently skipped.
   */
  checkpoint(frameId, { requireComplete = false } = {}) {
    if (!this.exists(frameId)) return { busy: 0, log: 0, checkpointed: 0 };
    const existing = this.handles.get(frameId);
    const hasWal = existsSync(this.dbPath(frameId) + "-wal");
    if (!existing && !hasWal) return { busy: 0, log: 0, checkpointed: 0 };
    const db = existing ?? new DatabaseSync(this.dbPath(frameId), { allowExtension: false, timeout: 3000 });
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get();
      const res = {
        busy: Number(row?.busy ?? 0),
        log: Number(row?.log ?? 0),
        checkpointed: Number(row?.checkpointed ?? 0),
      };
      if (requireComplete && res.busy !== 0) {
        throw new Error("Panel database WAL checkpoint could not complete because the database is busy.");
      }
      return res;
    } finally {
      if (!existing) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  /** Checkpoint WAL on all open and unopened WAL panel databases (e.g., before conversion snapshot). */
  checkpointAll({ requireComplete = false } = {}) {
    const ids = new Set(this.handles.keys());
    if (existsSync(this.framesDir)) {
      for (const entry of readdirSync(this.framesDir)) {
        if (entry.endsWith(".db")) {
          const id = entry.slice(0, -3);
          if (SAFE_FRAME_ID_RE.test(id)) ids.add(id);
        }
      }
    }
    for (const frameId of ids) {
      this.checkpoint(frameId, { requireComplete });
    }
  }

  /** Close one open handle cleanly. */
  close(frameId) {
    const db = this.handles.get(frameId);
    if (!db) return;
    this.handles.delete(frameId);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
    try {
      db.close();
    } catch {}
  }

  /** Close all open handles cleanly (on shutdown or before conversion restore). */
  closeAll() {
    for (const frameId of [...this.handles.keys()]) {
      this.close(frameId);
    }
  }

  /** Close and delete `<frameId>.db`, `-wal`, and `-shm`. */
  remove(frameId) {
    if (typeof frameId !== "string" || !SAFE_FRAME_ID_RE.test(frameId)) return;
    this.close(frameId);
    const base = this.dbPath(frameId);
    rmSync(base, { force: true });
    rmSync(base + "-wal", { force: true });
    rmSync(base + "-shm", { force: true });
  }
}

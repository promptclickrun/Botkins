import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PanelSqliteStore, normalizeSqlParams, tokenizeSql, validatePanelSql } from "../../../../../desktop/desktop/panel-sqlite.mjs";
import { R, expand, rec } from "./lib.mjs";

const queries = [
  "select 1", "select 1;", "  select 1;  ", "select 1;;", "select 1; select 2", "", "   ", ";", "-- hi\nselect 1", "select 1 -- x", "select /* x */ 1", "select /* x", "select 'a", "select \"a", "select [a", "select x'ab", "select \u0000",
  "select * from t where a = 'insert'", "select * from t where \"delete\" = 1", "select insert from t", "select * from t; drop table t", "with a as (select 1) select * from a", "with recursive a(n) as (select 1 union all select n+1 from a where n<5) select n from a",
  "with a as (select 1) delete from t", "with a as (select 1) insert into t select * from a", "with a as (select 1)", "WITH a AS (SELECT 1) SELECT 2", "pragma user_version", "select * from pragma_table_info('t')", "select \"pragma_x\"(1)", "select load_extension('x')", "select zeroblob(10)", "select randomblob(2)",
  "attach 'x' as y", "detach y", "vacuum", "reindex", "begin", "commit", "rollback", "savepoint a", "release a", "explain select 1", "select * from temp.t", "select * from \"temp\".t", "select * from [Temporary].t", "select * from main.t", "select * from other.t", "select * from t join other.u on 1", "select * from [MAIN].t",
  "insert into t values (1)", "update t set a = 1", "delete from t", "create table t (a)", "analyze", "(select 1)", "select 1 from t where a in (select b from u)", "select 'x' || \"y\" || `z` from t", "select 1.5e+3, 2 from t", "select $a, :b, @c, ?1 from t", "select x'AB' from t",
  "select * from sqlite_master", "select a b from t", "select \u00e9 from t", "select 1 + 2", "select (", "select )",
  R("SELECT ", "a,", 9000),
];
rec("panel", "query", queries, (sql) => validatePanelSql(sql, "query"));
const execs = [
  "insert into t values (1)", "INSERT OR REPLACE INTO t VALUES (1)", "update t set a = 1", "update or ignore t set a = 1", "update main.t set a = 1", "update other.t set a = 1", "update temp.t set a = 1", "delete from t where a = 1", "delete from main.t", "delete from x.t",
  "create table t (a)", "create table if not exists t (a)", "create table main.t (a)", "create table other.t (a)", "create temp table t (a)", "create temporary table t (a)", "create index i on t(a)", "create unique index i on t(a)", "create unique table t (a)", "create view v as select 1", "create trigger g after insert on t begin select 1; end", "create virtual table v using fts5(a)",
  "alter table t add column b", "alter table t rename to u", "alter index i rename to j", "drop table t", "drop table if exists t", "drop index i", "drop view v", "drop trigger g", "insert into sqlite_master values (1)", "update sqlite_sequence set seq = 1", "delete from \"sqlite_schema\"", "drop table [sqlite_temp_master]",
  "select 1", "with a as (select 1) insert into t select * from a", "replace into t values (1)", "pragma user_version = 2", "insert into t values (1); insert into t values (2)", "insert into t values (1);", "insert", "create", "create \"table\" t (a)", "alter", "drop", "5", "'a'",
  "insert into t select zeroblob(5)", "insert into t values (load_extension('x'))", "update t set a = pragma_x()",
];
rec("panel", "exec", execs, (sql) => validatePanelSql(sql, "exec"));
rec("panel", "tokens", ["select a, 'b''c', \"d\"\"e\", `f`, [g h], x'01', 1.5e+3, a.b, (1) -- c\n;", "a$b _c 1e 1-1 1.2.3", "  \t\n\r\f", "<>=!|*/", "select x 'ab'", "selectx'ab'", "X'01' x'zz'", "\u00e9", "a;b;"], (sql) => tokenizeSql(sql));
const params = [undefined, null, [], [1, "a", null, true, false, 1.5, -2], { a: 1, b: "x", c: null, d: true }, [[1]], [{}], { a: [1] }, "x", 5, true, Array.from({ length: 100 }, (_, i) => i), Array.from({ length: 101 }, (_, i) => i), { "": 1 }, { constructor: 1 }, { ["x".repeat(121)]: 1 }, { ["x".repeat(120)]: 1 }, [R("", "x", 4 * 1024 * 1024)], { a: R("", "x", 4 * 1024 * 1024) }, [1e300, 0.1], Object.fromEntries(Array.from({ length: 101 }, (_, i) => ["k" + i, i]))];
rec("panel", "params", params.map((p) => (p === undefined ? { $undef: 1 } : p)), (p) => normalizeSqlParams(p && p.$undef === 1 ? undefined : p));

// A scripted session on a real store: what each call answered, or the words it refused with.
const dir = mkdtempSync(join(tmpdir(), "panel-"));
const store = new PanelSqliteStore(dir);
const ID = "11111111-2222-3333-4444-555555555555";
const script = [
  ["ensure"], ["exec", "create table t (a integer primary key, b text, c real, d blob)"],
  ["exec", "insert into t (b, c) values (?, ?)", ["x", 1.5]], ["exec", "insert into t (b, c) values (:b, :c)", { b: "y", c: 2 }], ["exec", "insert into t (b, c) values ($b, @c)", { b: "z", c: 3 }],
  ["exec", "insert into t (b) values (?)", [true]], ["exec", "insert into t (d) values (x'00ff10')"], ["exec", "insert into t (b) values (?)", ["\u00e9\ud83d\ude00"]],
  ["query", "select * from t order by a"], ["query", "select a, b from t where a > ?", [2]], ["query", "select 2 as z, 1, 'q' as a, 3 as \"10\", 4 as \"2\""], ["query", "select count(*) as n, sum(c) as s, avg(c) as v from t"], ["query", "select 1 where 0"],
  ["query", "select 1 as a, 2 as a"], ["query", "select null as n, -5 as neg, 1e20 as huge, 0.1 as tenth, 3.0 as three, 9007199254740991 as top"], ["query", "select 9007199254740993 as big"], ["query", "select x'00ff' as b, '' as e"], ["query", "select typeof(?) as t", [1]], ["query", "select typeof(?) as t", ["1"]],
  ["query", "with recursive c(n) as (select 1 union all select n+1 from c where n < 3000) select n from c"], ["query", "select hex(randomblob(4))"],
  ["query", "select * from nope"], ["query", "selec 1"], ["query", "select * from t where a = :missing", { other: 1 }], ["query", "select ?", [1, 2]], ["query", "select ?, ?", [1]],
  ["exec", "insert into t (a) values (1)"], ["exec", "update t set b = 'u' where a = 1"], ["exec", "delete from t where a > 3"], ["exec", "create index ix on t(b)"], ["exec", "alter table t add column e text"], ["exec", "drop index ix"],
  ["exec", "update t set a = ?", [1]], ["exec", "insert into missing values (1)"],
  ["query", "select name from sqlite_master"], ["query", "select * from t limit 2"],
  ["exec", "create table big (a text)"], ["exec", "insert into big values (?)", [R("", "x", 1000)]],
];
const session = [];
for (const [op, sql, p] of script) {
  try {
    let out;
    if (op === "ensure") { store.ensure(ID); out = null; }
    else if (op === "query") out = store.query(ID, sql, expand(p));
    else out = store.exec(ID, sql, expand(p));
    session.push({ i: [op, sql ?? null, p ?? null], o: out === null ? undefined : out });
  } catch (error) {
    session.push({ i: [op, sql ?? null, p ?? null], e: String(error.message) });
  }
}
rec("panel", "session", [0], () => session);
store.closeAll();

// Reads a panel database that the Rust host wrote (kept by tests/databases.rs when BK_SPACES_KEEP_DB is set) with the JavaScript store:
//   BK_SPACES_KEEP_DB=/tmp/rust-made.db cargo test -p bk-spaces --test databases && node tests/read-db.mjs /tmp/rust-made.db
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { PanelSqliteStore } = await import(pathToFileURL(join(resolve(here, "../../../../desktop/desktop"), "panel-sqlite.mjs")).href);
const dir = mkdtempSync(join(tmpdir(), "botkins-rust-db-"));
const id = "22222222-2222-4222-8222-222222222222";
copyFileSync(process.argv[2], join(dir, id + ".db"));
const store = new PanelSqliteStore(dir);
console.log(JSON.stringify(store.query(id, "SELECT * FROM notes ORDER BY id")));
store.exec(id, "INSERT INTO notes (title, score, body) VALUES (?, ?, ?)", ["from js", 3, "x"]);
console.log(JSON.stringify(store.query(id, "SELECT COUNT(*) AS n FROM notes")));
store.closeAll();
rmSync(dir, { recursive: true, force: true });
process.exit(0);

import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { FilePages, Frames, frameFields, framePage, guardedFramePage, normalizePanelFrameId, normalizePanelFrameIds, FRAME_CSP, MAX_FRAME_DATA, MAX_FRAME_HTML } from "../../../../../desktop/desktop/frames.mjs";
import { R, expand, rec } from "./lib.mjs";

const pages = [
  "<p>hi</p>", "<html><head></head><body>x</body></html>", "<HEAD data-x=1><title>t</title></HEAD>", "<header>not a head</header><p>x</p>", "<html lang=en><body>x</body></html>",
  "<p style=\"color:red\">own</p>", "<meta name=color-scheme content=dark><p>x</p>", "<template shadowrootmode=open><b>x</b></template>", "<p>\u2028 \u2029 é 😀</p>",
];
const datas = [undefined, null, 0, "a", [1, 2], { a: "</script><!-- & \u2028\u2029 __DATA__ __LOOK__", b: { c: [true, null] } }, { s: "é😀" }];
rec("frames", "page", pages.flatMap((html) => datas.map((data) => ({ html, data: data === undefined ? { $undef: 1 } : data }))), ({ html, data }) => framePage(html, data && data.$undef === 1 ? undefined : data));
rec("frames", "guarded", pages.slice(0, 4).concat(["<p>x</p><template shadowrootmode=open>"]), (html) => guardedFramePage(html, { a: 1 }));
rec("frames", "fields", [
  { html: "<p>x</p>" }, { html: "" }, { html: "   " }, { html: 5 }, { html: R("", "x", MAX_FRAME_HTML) }, { html: R("", "x", MAX_FRAME_HTML + 1) }, { html: "<p>x</p>", data: null }, { html: "<p>x</p>", data: { a: 1 } },
  { html: "<p>x</p>", data: R("", "x", MAX_FRAME_DATA - 2) }, { html: "<p>x</p>", data: R("", "x", MAX_FRAME_DATA - 1) }, { html: "\u00a0\u00a0" },
], (input) => frameFields(input));
rec("frames", "ids", [null, "x", "11111111-2222-3333-4444-555555555555", "AAAAAAAA-2222-3333-4444-555555555555", "11111111222233334444555555555555", 5, ["a", "11111111-2222-3333-4444-555555555555", "11111111-2222-3333-4444-555555555555", "22222222-2222-3333-4444-555555555555", "33333333-2222-3333-4444-555555555555", "44444444-2222-3333-4444-555555555555", "55555555-2222-3333-4444-555555555555"], "abc"], (v) => [normalizePanelFrameId(v), normalizePanelFrameIds(v)]);
rec("frames", "csp", [0], () => FRAME_CSP);
rec("frames", "filepages", [[5], ["<p>a</p>"], [R("", "x", 2 * 1024 * 1024 + 1)]], ([html]) => {
  const pages = new FilePages(2);
  const id = pages.add(html);
  return [pages.has(id), pages.page(id), pages.page("nope")];
});

// A scripted store: what each step answered, normalised for ids, and the files left behind.
const dir = mkdtempSync(join(tmpdir(), "frames-"));
const chatId = "c1";
const ws = { dir, state: { frames: [], chats: [{ id: "c1" }, { id: "c2", panelId: "p9" }], panels: [{ id: "p1", chatId: "c1" }, { id: "p2", chatId: "c2" }, { id: "p3", chatId: "gone" }] } };
const frames = new Frames(ws);
const names = new Map();
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const norm = (value) => JSON.parse(JSON.stringify(value ?? null).replace(uuid, (id) => (names.has(id) ? names.get(id) : (names.set(id, `F${names.size + 1}`), names.get(id)))));
function tree(root, at = root, out = []) {
  for (const name of readdirSync(at).sort()) {
    const path = join(at, name);
    if (statSync(path).isDirectory()) tree(root, path, out);
    else {
      // Named with `/` on every system.
      const rel = norm(relative(root, path).replaceAll("\\", "/"));
      if (!/\/v\d+\//.test(rel) || /\/v(6|55)\//.test(rel)) out.push(rel);
    }
  }
  return out;
}
const steps = [];
const step = (name, fn) => {
  try {
    const out = fn();
    steps.push({ name, o: norm(out) });
  } catch (error) {
    steps.push({ name, e: norm(String(error.message)) });
  }
};
const f = (label) => [...names].find(([, v]) => v === label)?.[0];
let p1;
step("create panel", () => { p1 = frames.create("panel:p1", "b1", { html: "<p>one</p>", json: "{\"n\":1}" }, { versioned: true, sqlite: true, title: "First", revision: 3 }); return { id: p1, frame: ws.state.frames[0] }; });
step("exec", () => frames.sqlite.exec(p1, "create table t (a)"));
step("exec2", () => frames.sqlite.exec(p1, "insert into t values (1)"));
step("create chat frame", () => { const id = frames.create("chat:c1", "b1", { html: "<p>chat</p>", json: "null" }); return { id, frame: ws.state.frames[1] }; });
step("create no bot", () => { const id = frames.create("chat:c2", undefined, { html: "<p>x</p>", json: "null" }); return { id, frame: ws.state.frames[2] }; });
step("update", () => frames.update(p1, { html: "<p>two</p>", json: "{\"n\":2}" }, { title: "Second", revision: 4 }));
step("exec3", () => frames.sqlite.exec(p1, "insert into t values (2)"));
step("update again", () => frames.update(p1, { html: "<p>three</p>", json: "null" }, {}));
step("list", () => frames.listVersions(p1));
step("chat frame update backfills", () => frames.update(f("F2"), { html: "<p>chat2</p>", json: "{}" }, { previousTitle: "Old", previousRevision: 1, sqlite: true }));
step("list chat", () => frames.listVersions(f("F2")));
step("list plain", () => frames.listVersions(f("F3")));
step("rollback", () => frames.rollback(p1, "v1"));
step("rolled back query", () => frames.sqlite.query(p1, "select count(*) as n from t"));
step("after rollback list", () => frames.listVersions(p1));
step("rollback v2", () => frames.rollback(p1, "v2"));
step("rolled back query 2", () => frames.sqlite.query(p1, "select count(*) as n from t"));
step("rollback bad id", () => frames.rollback(p1, "x1"));
step("rollback missing", () => frames.rollback(p1, "v99"));
step("rollback unknown frame", () => frames.rollback("11111111-2222-3333-4444-555555555555", "v1"));
step("get bad", () => frames.get("nope"));
step("html", () => frames.html(p1));
step("data", () => frames.data(p1));
step("page", () => frames.page(p1));
step("hasSqlite", () => [frames.hasSqlite(p1), frames.hasSqlite(f("F2")), frames.hasSqlite("x")]);
step("chatFor panel", () => frames.chatFor(p1));
step("chatFor chat", () => frames.chatFor(f("F2")));
step("chatFor chat with panelId", () => frames.chatFor(f("F3")));
step("panelOf", () => [frames.panelOf(p1), frames.panelOf(f("F2"))]);
step("update many", () => { let last; for (let i = 0; i < 52; i++) last = frames.update(p1, { html: `<p>v${i}</p>`, json: "null" }, {}); return last; });
step("list pruned", () => { const l = frames.listVersions(p1); return { liveVersion: l.liveVersion, count: l.versions.length, first: l.versions[0].id, last: l.versions.at(-1).id }; });
step("record", () => ws.state.frames[0]);
step("tree", () => tree(join(dir, "frames")).filter((name) => !/-(wal|shm)$/.test(name)).sort());
step("remove owner", () => { frames.removeOwner("chat:c1", []); return ws.state.frames.map((x) => x.owner); });
step("remove", () => { frames.remove([p1]); return ws.state.frames.map((x) => x.owner); });
step("page gone", () => frames.page(p1));
rec("frames", "store", [0], () => steps);

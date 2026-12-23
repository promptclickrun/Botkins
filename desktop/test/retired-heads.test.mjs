// The first kit's 20 robots are retired (link/botkin-heads.mjs). Every one still arriving is drawn
// as a kept character, and neither their art nor their ids as a look come back.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanLook, HEADS, lookField, migrateLooks, nextLook, PALETTES } from "../desktop/looks.mjs";
import { botkinRenderer } from "../desktop/link/botkin-svg.mjs";
import { defaultLook, hostLook, keptLook, RETIRED_HEADS } from "../desktop/link/botkin-heads.mjs";
import { defaultLook as cardLook } from "../desktop/link/cards.mjs";
import { LinkStore } from "../desktop/link/store.mjs";

const retired = Object.keys(RETIRED_HEADS);
const colors = ["#3e4f86", "#e0b354", "#e8ecf6", "#151a2e"];

test("the 20 retired characters spread over the ten kept ones, two each", () => {
  assert.equal(retired.length, 20);
  assert.equal(HEADS.length, 10);
  for (const [id, [head, palette]] of Object.entries(RETIRED_HEADS)) {
    assert.ok(!HEADS.includes(id) && HEADS.includes(head) && PALETTES.includes(palette) && palette !== "original", id);
  }
  for (const head of HEADS) assert.equal(retired.filter((id) => RETIRED_HEADS[id][0] === head).length, 2, head);
});

test("a retired look keeps its eyes, palette and own colors; original takes the nearest palette", () => {
  assert.deepEqual(keptLook({ head: "sprig", palette: "original", eyes: "wink" }), { head: "clover", palette: "terracotta", eyes: "wink" });
  assert.deepEqual(keptLook({ head: "morel", palette: "fig" }), { head: "brim", palette: "fig" });
  assert.deepEqual(keptLook({ head: "pip", palette: "custom", colors }), { head: "drip", palette: "custom", colors });
  const kept = { head: "wisp", palette: "original" };
  assert.equal(keptLook(kept), kept);
  assert.equal(keptLook(undefined), undefined);
});

test("saved bots are moved once, and what they had is kept on the record", () => {
  const state = {
    bots: [
      { id: "a", look: { head: "morel", palette: "original", eyes: "sleepy" } },
      { id: "b", look: { head: "wisp", palette: "original" } },
      { id: "c" },
      { id: "d" },
    ],
  };
  assert.equal(migrateLooks(state, { c: { head: "luna", palette: "honey" } }), true);
  const [a, b, c, d] = state.bots;
  assert.deepEqual(a.look, { head: "brim", palette: "terracotta", eyes: "sleepy" });
  assert.deepEqual(a.oldLook, { head: "morel", palette: "original", eyes: "sleepy" });
  assert.deepEqual(b, { id: "b", look: { head: "wisp", palette: "original" } });
  assert.deepEqual(c.look, { head: "orbit", palette: "honey" });
  assert.deepEqual(c.oldLook, { head: "luna", palette: "honey" });
  assert.ok(HEADS.includes(d.look.head));
  const once = structuredClone(state);
  assert.equal(migrateLooks(state), false);
  assert.deepEqual(state, once);
});

test("a retired id from an older app, file or link is mapped, never refused", (t) => {
  const sent = { head: "beacon", palette: "original" };
  const drawn = { head: "ripple", palette: "fern" };
  assert.deepEqual(lookField(sent), drawn);
  assert.deepEqual(cleanLook(sent), drawn);

  const dir = mkdtempSync(join(tmpdir(), "retired-heads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LinkStore(dir);
  store.setLook("new", sent);
  assert.deepEqual(store.data.looks.new, drawn);
  // Saved before the retirement, in the link's own file.
  store.data.looks = { old: sent };
  store.syncLooks(["old"]);
  assert.deepEqual(store.data.looks.old, drawn);
  assert.deepEqual(store.data.oldLooks.old, sent);
  store.syncLooks(["old"]);
  assert.deepEqual(store.data.looks.old, drawn);
  // Both survive a restart, and later saves.
  new LinkStore(dir).setLook("new", drawn);
  const reopened = new LinkStore(dir);
  assert.deepEqual(reopened.data.looks.old, drawn);
  assert.deepEqual(reopened.data.oldLooks.old, sent);

  const gadget = botkinRenderer();
  assert.equal(gadget.lookId(sent), gadget.lookId(drawn));
  assert.match(gadget.svg(sent, "ready"), /<g/);
});

test("new bots and bots without a look only get kept characters", () => {
  const looks = [];
  for (let i = 0; i < 40; i++) looks.push(nextLook("bot-" + i, looks));
  for (let i = 0; i < 40; i++) looks.push(defaultLook("bot-" + i), cardLook("bot-" + i));
  looks.push(defaultLook(""), defaultLook(undefined));
  assert.deepEqual([...new Set(looks.map((look) => look.head))].sort(), [...HEADS].sort());
});

test("an older computer is sent a character it can save, which draws as the one picked", () => {
  for (const head of HEADS) {
    const look = { head, palette: "custom", colors, eyes: "wink" };
    assert.equal(hostLook(look, ["botkin-heads-v3"]), look);
    for (const capabilities of [[], ["botkin-heads-v2"]]) {
      const sent = hostLook(look, capabilities);
      const native = capabilities.length && ["drip", "orbit", "pebble"].includes(head);
      assert.equal(retired.includes(sent.head), !native, head);
      assert.deepEqual(keptLook(sent), look);
    }
  }
});

test("no retired art, and no retired id used as a look, is in the apps", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const places = [
    "desktop/src", "desktop/desktop", "desktop/design", "desktop/public", "desktop/assets",
    "mobile/src", "mobile/assets", "mobile/design/botkins-kit", "mobile/link-host", "mobile/targets", "mobile/modules", "mobile/plugins", "mobile/scripts", "mobile/store", "mobile/relay/src",
    "gadget/firmware/core", "gadget/firmware/host",
  ];
  const ids = retired.join("|");
  const names = retired.map((id) => id[0].toUpperCase() + id.slice(1)).join("|");
  const art = new RegExp(`(^|/)(botkin\\.)?(${ids})([-./]).*\\.(svg|png|webp|jpe?g)$|(^|/)(welcome\\.jpg|illustration-source\\.png)$`);
  const used = new RegExp([
    `\\bhead["']?\\s*(:|=|===|\\?\\?)\\s*["'\`](${ids})["'\`]`,
    `\\b(${ids})-(original|terracotta|honey|fern|tidepool|bluebell|fig)\\b`,
    `\\bbotkin\\.(${ids})\\b`,
    `^\\s*["']?(${ids})["']?\\s*:\\s*([\\[{]|BotkinHead\\(|\\.init\\()`,
    `<title>(${names})( ·|</title>)`,
  ].join("|"), "m");
  const table = /(^|\/)botkin-heads\.(mjs|d\.mts)$/;
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // The cove is scenery: its beacon is a lighthouse.
      if (entry.name === "node_modules" || entry.name === "build" || entry.name === "cove") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const name = relative(root, path).replaceAll("\\", "/");
      if (art.test(name)) found.push(name);
      else if (!table.test(name) && /\.(m?[jt]sx?|mts|swift|kt|py|html|inc|cpp|hpp|css|json|svg)$/.test(name)) {
        const match = used.exec(readFileSync(path, "utf8"));
        if (match) found.push(name + ": " + match[0].trim().slice(0, 60));
      }
    }
  };
  for (const place of places) walk(join(root, place));
  assert.deepEqual(found, []);
});

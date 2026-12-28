// The wiki, a bot's memory, the people, learning, skills and hooks: the calls, the parts a phone
// holds afterwards, and the files that are left.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { resultOf } from "../model.mjs";
import { memberPhone, scene } from "../team-lib.mjs";
import { nativeResult } from "../tool-contract.mjs";

const HOUR_AND_MINUTE = /\b([01]\d|2[0-3]):[0-5]\d\b/g;

/** The files of a zip, by name, from a file answer ({ name, base64 }). The times in it are left out, those in the lines of the wiki's log too. */
export function unzipped(answer) {
  const data = Buffer.from(answer.base64, "base64");
  const out = {};
  for (let at = 0; data.readUInt32LE(at) === 0x04034b50; ) {
    const flags = data.readUInt16LE(at + 6);
    const method = data.readUInt16LE(at + 8);
    let size = data.readUInt32LE(at + 18);
    const name = data.toString("utf8", at + 30, at + 30 + data.readUInt16LE(at + 26));
    const start = at + 30 + data.readUInt16LE(at + 26) + data.readUInt16LE(at + 28);
    if (flags & 8 && !size) {
      // The sizes follow the data: find them in the central directory.
      for (let c = data.indexOf(Buffer.from([0x50, 0x4b, 1, 2])); c >= 0 && c < data.length; c = data.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), c + 4))
        if (data.readUInt32LE(c + 42) === at) size = data.readUInt32LE(c + 20);
    }
    const body = data.subarray(start, start + size);
    const text = (method === 8 ? inflateRawSync(body) : body).toString("utf8");
    out[name] = /(^|\/)log\.md$/.test(name) ? text.replace(HOUR_AND_MINUTE, "<hm>") : text;
    at = start + size + (flags & 8 ? 16 : 0);
  }
  return out;
}

/** Every file under a folder of the host's data, by its path. Times in names and text are masked. */
export function files(h, folder, { skip = [] } = {}) {
  const base = join(h.host.root, "data", folder);
  const out = {};
  const walk = (dir, rel) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const path = rel ? rel + "/" + name : name;
      if (skip.some((rule) => rule.test(path))) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, path);
      else if (/key/i.test(name)) out[path] = "(a key: " + statSync(full).size + " bytes)";
      else if (name.endsWith(".jsonl")) out[path] = readFileSync(full, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      else
        out[path.replace(/\b1[67]\d{11}\b/g, "<ms>")] = readFileSync(full, "utf8")
          .replace(/\blrc_[a-z0-9]+_[0-9a-f]{8}\b/g, "<receipt>")
          .replace(/\b20\d\d-\d\d-\d\dT[\d:.]+Z/g, "<iso>")
          .replace(/\b20\d\d-\d\d-\d\d\b/g, "<day>")
          .replace(HOUR_AND_MINUTE, "<hm>")
          .replace(/\b1[67]\d{11}\b/g, "<ms>");
    }
  };
  walk(base, "");
  return out;
}

/**
 * A model that makes one tool call at a time, so the calls happen in this order: `plans` has the
 * words of a person's message and the calls to make. The title of a chat is "Title".
 */
export const scripted = (plans) => (text, body) => {
  if (/title/i.test(text)) return "Title";
  const plan = Object.entries(plans).find(([words]) => text.includes(words))?.[1];
  const calls = body.messages.slice(body.messages.findLastIndex((message) => message.role === "user")).filter((message) => message.role === "tool").length;
  if (!plan || calls >= plan.length) return "Done.";
  const { name, arguments: args } = plan[calls];
  const offered = (key) => body.tools.find(tool => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === key)?.function.name;
  const key = name.replace(/^botkins_/, "");
  const direct = offered(key);
  const call = direct ?? offered("tool_call");
  assert.ok(call, `No way to call ${key}`);
  return { tools: [{ name: call, arguments: direct ? args : { name: key, args } }] };
};

/** What the tools of the last turn answered the model, with the tools the model was offered by name. */
const toolResults = (h) => {
  const { body } = h.model.asked.findLast((one) => one.body.messages.at(-1)?.role === "tool");
  const last = body.messages.findLastIndex((message) => message.role === "user");
  return body.messages.slice(last).filter((message) => message.role === "tool").map(({ content }) => {
    return nativeResult(h, content).replace(/\b1[67]\d{11}\b/g, "<ms>");
  });
};


/** A zip of plain (stored) files, as one that a person would upload: `entries` is `{ path: text }`. */
export const zipOf = (entries, executable = []) => {
  const parts = [];
  const central = [];
  let at = 0;
  for (const [path, text] of Object.entries(entries)) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(((executable.includes(path) ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    entry.writeUInt32LE(at, 42);
    central.push(entry, name);
    at += local.length + name.length + data.length;
  }
  const size = central.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...central, end]);
};

const WIKI_VOLATILE = [/^\.history\//];

/** The wiki on disk, with the earlier versions listed by name only. */
const wikiFiles = (h) => ({ ...files(h, "wiki", { skip: WIKI_VOLATILE }), ".history": Object.keys(files(h, "wiki/.history")) });

export default [
  {
    name: "wiki: pages, folders, search and the guide's own files",
    async run(h) {
      h.keep("files at the start", wikiFiles(h));
      h.keep("tree at the start", await h.call("wikiTree"));
      // A new page starts from its section's template.
      const goal = await h.call("createWikiPage", { folder: "goals", title: "Grow the garden" });
      await h.call("wikiPage", goal);
      h.keep("created twice", await h.call("createWikiPage", { folder: "goals", title: "Grow the garden" }));
      await h.call("createWikiPage", { title: "Top level note" });
      await h.call("createWikiPage", { folder: "Projects", title: "Spaced  out   title" });
      await h.call("createWikiPage", { folder: "playbooks", title: "$1 and $& in a title" });
      await h.try("createWikiPage", { folder: "nowhere", title: "Lost" });
      await h.try("createWikiPage", { folder: "goals", title: "" });
      await h.try("createWikiPage", { folder: "goals", title: "x".repeat(121) });
      await h.try("createWikiPage", { folder: "goals", title: 7 });
      await h.try("createWikiPage", { folder: "../outside", title: "Escapes" });
      await h.try("createWikiPage");
      // Folders.
      h.keep("folder", await h.call("createWikiFolder", { name: "Garden Notes" }));
      await h.try("createWikiFolder", { name: "Garden Notes" });
      await h.try("createWikiFolder", { name: "!!!" });
      await h.try("createWikiFolder", {});
      await h.call("createWikiFolder", { parent: "garden-notes", name: "Beds" });
      await h.try("createWikiFolder", { parent: "missing", name: "Deep" });
      await h.call("createWikiPage", { folder: "garden-notes/beds", title: "North bed" });
      // Saving: base, limits, links, [[names]].
      const page = await h.call("wikiPage", goal);
      h.keep("saved", await h.call("saveWikiPage", goal, "# Grow the garden\n\nPlant beans. See [[Top level note]] and [[Nothing Here]] and [[projects/spaced-out-title|the project]].\n\n[Missing](projects/not-there.md)\n", page.base));
      h.keep("saved again, same text", await h.call("saveWikiPage", goal, (await h.call("wikiPage", goal)).content));
      await h.try("saveWikiPage", goal, "# Grow the garden\n\nStale write.\n", page.base);
      await h.try("saveWikiPage", goal, "   ");
      await h.try("saveWikiPage", goal, 5);
      await h.try("saveWikiPage", goal, "x".repeat(200001));
      await h.call("saveWikiPage", goal, "# Big enough\n\n" + "y".repeat(199000));
      await h.try("saveWikiPage", "index.md", "# Nope\n");
      await h.try("saveWikiPage", "log.md", "# Nope\n");
      await h.try("saveWikiPage", "../x.md", "# Nope\n");
      await h.try("saveWikiPage", ".hidden/x.md", "# Nope\n");
      await h.try("saveWikiPage", "a:b.md", "# Nope\n");
      await h.try("saveWikiPage", "a/b/c/d/e/f/g.md", "# Deep\n");
      await h.call("saveWikiPage", "No Extension Page", "# No extension\n\nWritten without .md.\n");
      await h.call("saveWikiPage", "GOALS/Grow-The-Garden.md", "# Grow the garden\n\nCase folded onto the same file.\r\nWith a CRLF.\n");
      await h.call("saveWikiPage", "meetings/2026-03-14-planning.md", "# Planning call\n\n```\n[[not a link]]\n```\n\nLinks [Goal](goals/grow-the-garden.md) and [with space](<goals/grow the garden.md>).\n");
      h.keep("page with code fence", await h.call("wikiPage", "meetings/2026-03-14-planning.md"));
      // Reading.
      await h.call("wikiPage", "goals/grow-the-garden");
      await h.try("wikiPage", "goals/missing.md");
      await h.try("wikiPage", "");
      await h.try("wikiPage", 4);
      await h.call("wikiPage", "index.md");
      // Its lines have the minute they were written in, and the hosts are asked one after the other. The base is a digest of the text.
      const log = await h.raw("wikiPage", "log.md");
      h.keep("the log", { ...log, content: log.content.replace(HOUR_AND_MINUTE, "<hm>"), base: log.base === createHash("sha256").update(log.content).digest("hex").slice(0, 16) });
      await h.call("wikiPage", "WIKI.md");
      await h.call("wikiPage", "goals/_template.md");
      // Searching.
      await h.call("searchWiki", "garden");
      await h.call("searchWiki", "GARDEN  beans");
      await h.call("searchWiki", "planning");
      await h.call("searchWiki", "zzzznothing");
      await h.try("searchWiki", "");
      await h.try("searchWiki", "   ");
      await h.try("searchWiki", 3);
      await h.try("searchWiki");
      h.keep("tree", await h.call("wikiTree"));
      h.keep("files", wikiFiles(h));
    },
  },
  {
    name: "wiki: history, restore, moves, delete",
    async run(h) {
      await h.call("createWikiPage", { folder: "projects", title: "Orchard" });
      const path = "projects/orchard.md";
      for (const [index, text] of ["# Orchard\n\nFirst version.\n", "# Orchard\n\nSecond version.\n", "# Orchard\n\nThird version.\n"].entries()) {
        await h.call("saveWikiPage", path, text);
        await h.sleep(5 + index);
      }
      const history = await h.call("wikiHistory", path);
      await h.call("wikiVersion", path, history[0].id);
      await h.call("wikiVersion", path, history[1].id);
      await h.try("wikiVersion", path, "123");
      await h.try("wikiVersion", path, "1234567890123-nothing");
      await h.try("wikiVersion", path, 5);
      await h.try("wikiVersion", "projects/none.md", history[0].id);
      await h.call("wikiHistory", "projects/none.md");
      await h.try("wikiHistory", "");
      h.keep("restored", await h.call("restoreWikiVersion", path, history[1].id));
      await h.try("restoreWikiVersion", path, "nope");
      await h.try("restoreWikiVersion", path, "1234567890123-nothing");
      await h.call("wikiHistory", path);
      // Twenty-one edits keep twenty versions.
      for (let n = 0; n < 22; n++) await h.raw("saveWikiPage", path, "# Orchard\n\nEdit " + n + ".\n");
      h.keep("kept versions", (await h.call("wikiHistory", path)).length);
      // Links follow a move.
      await h.call("createWikiPage", { folder: "goals", title: "Fruit" });
      await h.call("saveWikiPage", "goals/fruit.md", "# Fruit\n\nSee [the orchard](projects/orchard.md#trees) and [again](../projects/orchard.md) and [![img](projects/orchard.md)](x.md).\n");
      await h.call("createWikiFolder", { name: "Archive" });
      h.keep("moved", await h.call("moveWiki", path, "archive/orchard-old"));
      h.keep("fruit page", await h.call("wikiPage", "goals/fruit.md"));
      await h.call("wikiHistory", "archive/orchard-old.md");
      h.keep("moved back, case only", await h.call("moveWiki", "archive/orchard-old.md", "archive/Orchard-Old.md"));
      h.keep("moved to same", await h.call("moveWiki", "archive/Orchard-Old.md", "archive/Orchard-Old.md"));
      await h.try("moveWiki", "archive/Orchard-Old.md", "goals/fruit.md");
      await h.try("moveWiki", "nothing.md", "archive/x.md");
      await h.try("moveWiki", "index.md", "archive/x.md");
      await h.try("moveWiki", "WIKI.md", "archive/x.md");
      await h.try("moveWiki", "archive/Orchard-Old.md", "log.md");
      await h.try("moveWiki", "archive/Orchard-Old.md", "../x.md");
      await h.try("moveWiki", "archive/Orchard-Old.md", "");
      await h.try("moveWiki", 3, 4);
      await h.try("moveWiki", "archive", "archive/inside");
      h.keep("move folder", await h.call("moveWiki", "archive", "old-things"));
      h.keep("tree after folder move", await h.call("wikiTree"));
      // Delete.
      await h.call("deleteWiki", "goals/fruit.md");
      await h.try("deleteWiki", "goals/fruit.md");
      await h.try("deleteWiki", "WIKI.md");
      await h.try("deleteWiki", "index.md");
      await h.try("deleteWiki", "log.md");
      await h.try("deleteWiki", "");
      await h.try("deleteWiki", 1);
      await h.call("deleteWiki", "old-things");
      await h.call("createWikiPage", { folder: "goals", title: "Fruit" });
      h.keep("history of the new page", await h.call("wikiHistory", "goals/fruit.md"));
      h.keep("tree", await h.call("wikiTree"));
      h.keep("files", wikiFiles(h));
      h.keep("trash", Object.keys(files(h, "wiki/.trash")));
    },
  },
  {
    name: "wiki: a record's page, two editors, export",
    async run(h) {
      const project = await h.raw("createProject", { name: "Greenhouse", description: "Glass   and\nbeams" });
      h.keep("project", project);
      const id = typeof project === "string" ? project : project?.id;
      h.keep("tree with a suggestion", (await h.call("wikiTree")).suggested);
      h.keep("record page", await h.call("createWikiPageFor", { kind: "project", id }));
      h.keep("page", await h.call("wikiPage", "projects/greenhouse.md"));
      h.keep("tree after", (await h.call("wikiTree")).suggested);
      await h.try("createWikiPageFor", { kind: "project", id: "nope" });
      await h.try("createWikiPageFor", { kind: "task", id });
      await h.try("createWikiPageFor", {});
      await h.try("createWikiPageFor");
      // Two editors: the second one is refused, and what the first wrote stays.
      const first = await h.call("wikiPage", "projects/greenhouse.md");
      await h.call("saveWikiPage", "projects/greenhouse.md", first.content + "\nFirst editor.\n", first.base);
      await h.try("saveWikiPage", "projects/greenhouse.md", first.content + "\nSecond editor.\n", first.base);
      await h.call("saveWikiPage", "projects/greenhouse.md", first.content + "\nSecond editor, again.\n", 12);
      h.keep("page after", await h.call("wikiPage", "projects/greenhouse.md"));
      // Export.
      await h.call("createWikiPage", { folder: "people", title: "Jo" });
      await h.call("saveWikiPage", "people/jo.md", "# Jo\n\nBuilder. Works on [Greenhouse](projects/greenhouse.md).\n");
      await h.call("saveWikiPage", "meetings/kickoff.md", "# Kickoff\n\nWith [Jo](people/jo.md).\n");
      await h.call("wikiExportPlan", { scope: "all" });
      await h.call("wikiExportPlan", { scope: "project", path: "projects/greenhouse.md" });
      await h.call("wikiExportPlan", { scope: "page", path: "projects/greenhouse.md" });
      await h.try("wikiExportPlan", { scope: "page", path: "projects/none.md" });
      await h.try("wikiExportPlan", { scope: "page", path: "goals/_template.md" });
      await h.try("wikiExportPlan", { scope: "weird" });
      await h.try("wikiExportPlan", {});
      await h.try("wikiExportPlan");
      const paths = ["projects/greenhouse.md", "people/jo.md"];
      h.keep("export pages", await h.host.call("wikiExportPages", [paths]));
      await h.try("wikiExportPages", paths);
      for (const bad of [[], "x", ["none.md"]]) h.keep("export pages " + JSON.stringify(bad), await h.host.call("wikiExportPages", [bad]).catch((error) => ({ error: error.message })));
      // The page of an HTML or a PDF export is laid out by the window's own code, which the Rust host does not have.
      for (const request of [{ format: "zip", paths, title: "My / Wiki: *export*" }, { format: "zip", everything: true, title: "All" }]) {
        const file = await h.raw("exportWikiFile", request);
        h.keep("export " + file.name, unzipped(file));
      }
      await h.try("exportWikiFile", { format: "rtf", paths });
      await h.try("exportWikiFile", { format: "zip", paths: [] });
      await h.try("exportWikiFile");
      // Calls only this computer's own window may make.
      for (const method of ["exportWiki", "revealWiki", "revealWikiExport"]) await h.try(method, {});
      h.keep("files", wikiFiles(h));
    },
  },
  {
    name: "wiki: export as a page",
    async run(h) {
      await h.call("saveWikiPage", "people/jo.md", "# Jo \"Builder\"\n\nBuyer at [Acme](../topics/acme.md). See [gone](missing.md) and www.acme.example.\n");
      await h.call("saveWikiPage", "topics/acme.md", "> [!TIP]\n> Call first[^1].\n\n| Item | Price |\n|:-----|------:|\n| Anvil \\| large | ~~$9~~ $8 |\n\n- [x] Named\n- [ ] Priced\n\n![logo](logo.png) <b>raw</b>\n\n```js\nconst price = 8; // dollars\n```\n\n[^1]: Before [Jo](people/jo.md) leaves.\n");
      const paths = ["people/jo.md", "topics/acme.md"];
      const file = await h.raw("exportWikiFile", { format: "html", paths, title: "  Acme <wiki>  " });
      // Only the order of attributes and the color spans of code may differ.
      const page = (file.text ?? Buffer.from(file.base64, "base64").toString("utf8"))
        .replace(/<code class="hljs[^>]*>[\s\S]*?<\/code>/g, (code) => code.replace(/<\/?span[^>]*>/g, ""))
        .replace(/<[a-z0-9]+( [a-zA-Z-]+="[^"]*")+/g, (tag) => tag.replace(/( [a-zA-Z-]+="[^"]*")+/, (all) => all.match(/ [a-zA-Z-]+="[^"]*"/g).sort().join("")));
      h.keep("export " + file.name, page.split("\n"));
      await h.try("exportWikiFile", { format: "pdf", paths });
      await h.try("exportWikiFile", { format: "html", paths: ["none.md"] });
    },
  },
  {
    name: "memory: the file, saved in a turn, searched, explained, forgotten, undone, erased",
    model: scripted({
      "save things": [
        { name: "botkins_memory_save", arguments: { text: "The cat is called Miso" } },
        { name: "botkins_memory_save", arguments: { text: "The deadline is Friday", kind: "rule", domain: "work", confidence: 0.9 } },
        { name: "botkins_memory_save", arguments: { text: "Maybe likes jazz", confidence: 0.3 } },
        { name: "botkins_memory_save", arguments: { text: "The cat is called Miso" } },
        { name: "botkins_memory_save", arguments: { text: "The deadline moved to Monday", replaces: "deadline is Friday", kind: "rule" } },
        { name: "botkins_memory_save", arguments: { text: "" } },
        { name: "botkins_memory_save", arguments: { text: "x".repeat(601) } },
        { name: "botkins_memory_save", arguments: { text: "Replaces nothing", replaces: "zzz not there" } },
        { name: "botkins_memory_save", arguments: { text: "Home is at 12.5, 44.1 coordinates 51.5074 -0.1278" } },
      ],
      "look things up": [
        { name: "botkins_memory_read", arguments: {} },
        { name: "botkins_memory_search", arguments: { query: "cat" } },
        { name: "botkins_memory_search", arguments: { query: "", kind: "rule" } },
        { name: "botkins_memory_search", arguments: { query: "jazz", limit: 1 } },
        { name: "botkins_memory_explain", arguments: { query: "deadline" } },
        { name: "botkins_memory_forget", arguments: { text: "ab" } },
        { name: "botkins_memory_forget", arguments: { text: "nothing like this" } },
        { name: "botkins_memory_forget", arguments: { text: "jazz" } },
      ],
    }),
    async run(h) {
      await h.raw("addBot", { name: "Mem", role: "Remembers", instructions: "You remember.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Mem"), "the new bot");
      const created = await h.raw("createChat", bot.id);
      const chat = await h.until(() => h.chat(created?.id ?? created), "the new chat");
      h.keep("memory at the start", await h.call("botMemory", bot.id));
      h.keep("history at the start", await h.call("botMemoryHistory", bot.id));
      await h.call("botMemorySearch", bot.id);
      await h.call("botMemoryExplain", bot.id);
      await h.try("botMemory", "nobody");
      await h.try("botMemory");
      await h.try("botMemory", "../x");
      await h.try("setBotMemory", "nobody", "x");
      await h.try("setBotMemory", bot.id, 5);
      await h.try("setBotMemory", bot.id, "x".repeat(24001));
      await h.call("setBotMemory", bot.id, "- one fact\r\n- another fact  \n\n\n");
      h.keep("memory after writing", await h.call("botMemory", bot.id));
      h.keep("history after writing", await h.call("botMemoryHistory", bot.id));
      await h.call("setBotMemory", bot.id, "");
      h.keep("memory after clearing", await h.call("botMemory", bot.id));
      h.keep("files after clearing", files(h, "memory"));
      await h.call("setBotMemory", bot.id, "x".repeat(24000));
      await h.call("setBotMemory", bot.id, "- The sky is blue\n- Tea is liked");
      h.keep("messages 1", await h.turn(chat.id, "Please save things."));
      h.keep("tool results 1", toolResults(h));
      h.keep("memory after saves", await h.call("botMemory", bot.id));
      const history = (await h.call("botMemoryHistory", bot.id)).entries;
      await h.try("botMemoryHistory", bot.id, { includeSuperseded: true });
      await h.try("botMemoryHistory", bot.id, { query: "cat" });
      await h.try("botMemoryHistory", bot.id, { kind: "rule" });
      await h.try("botMemoryHistory", bot.id, { kind: "all", includeDaily: false });
      await h.try("botMemoryHistory", bot.id, { limit: 1 });
      await h.try("botMemoryHistory", bot.id, { limit: 5000 });
      await h.try("botMemoryHistory", bot.id, { limit: -3 });
      await h.try("botMemoryHistory", bot.id, "text");
      await h.try("botMemoryHistory", "nobody");
      await h.try("botMemorySearch", bot.id, { query: "miso" });
      await h.try("botMemorySearch", bot.id, { query: "friday monday", kind: "rule" });
      await h.try("botMemorySearch", bot.id, { since: "2020-01-01", until: "2099-01-01" });
      await h.try("botMemorySearch", bot.id, { since: "not a date" });
      await h.try("botMemorySearch", bot.id, { limit: 0 });
      await h.try("botMemorySearch", bot.id, { limit: 500 });
      await h.try("botMemorySearch", "nobody", {});
      const cat = history.find((entry) => /Miso/.test(entry.text));
      const monday = history.find((entry) => /Monday/.test(entry.text));
      h.keep("ids found", [Boolean(cat), Boolean(monday)]);
      await h.try("botMemoryExplain", bot.id, { id: cat.id });
      await h.try("botMemoryExplain", bot.id, { query: "miso", limit: 1 });
      await h.try("botMemoryExplain", bot.id, { id: "mem_nothing" });
      await h.try("botMemoryExplain", bot.id, { limit: 0 });
      await h.try("botMemoryExplain", "nobody", {});
      h.keep("messages 2", await h.turn(chat.id, "Now look things up."));
      h.keep("tool results 2", toolResults(h));
      // Forgetting, undoing and erasing by id.
      await h.try("botMemoryForget", bot.id, "mem_nothing");
      await h.try("botMemoryForget", "nobody", cat.id);
      await h.try("botMemoryForget", cat.id);
      await h.try("botMemoryForget", bot.id);
      await h.call("botMemoryForget", bot.id, cat.id);
      await h.call("botMemoryForget", bot.id, cat.id);
      h.keep("history with a forgotten", await h.call("botMemoryHistory", bot.id));
      h.keep("memory after forget", await h.call("botMemory", bot.id));
      await h.try("botMemoryHistory", bot.id, { includeForgotten: false });
      await h.try("botMemorySearch", bot.id, { query: "miso" });
      await h.try("botMemoryUndoForget", bot.id, "mem_nothing");
      await h.try("botMemoryUndoForget", bot.id, monday.id);
      await h.try("botMemoryUndoForget", "nobody", cat.id);
      await h.try("botMemoryUndoForget", bot.id);
      await h.call("botMemoryUndoForget", bot.id, cat.id);
      h.keep("memory after undo", await h.call("botMemory", bot.id));
      await h.try("botMemoryUndoForget", bot.id, cat.id);
      await h.try("botMemoryErase", bot.id, {});
      await h.try("botMemoryErase", bot.id, "mem_nothing");
      await h.try("botMemoryErase", "nobody", cat.id);
      await h.try("botMemoryErase", bot.id, "  ");
      await h.call("botMemoryErase", bot.id, monday.id);
      await h.try("botMemoryErase", bot.id, monday.id);
      await h.try("botMemoryForget", bot.id, monday.id);
      await h.call("botMemoryErase", bot.id, { text: "Tea is liked" });
      await h.try("botMemoryErase", bot.id, { id: cat.id, botId: "nobody" });
      h.keep("memory after erasing", await h.call("botMemory", bot.id));
      h.keep("history after erasing", await h.try("botMemoryHistory", bot.id, { includeSuperseded: true }));
      // A memory that was erased cannot be saved again by a bot.
      h.keep("messages 3", await h.turn(chat.id, "Please save things."));
      h.keep("tool results 3", toolResults(h));
      h.keep("files", files(h, "memory", { skip: [/premigration/] }));
      h.keep("share", [await h.try("setBotContinuityShare", bot.id, "on"), await h.try("setBotContinuityShare", bot.id, "weird"), await h.try("setBotContinuityShare", "nobody", "off"), await h.try("setBotContinuityShare", bot.id, null)]);
    },
    ignore: { "textHash$": "A hash of an erased text is made with the key of the computer, a random one for each", "source\\.chatTitle": "The title of the chat is given by the turn's own naming, which is not this area's; it is found out when the history is read" },
  },
  {
    name: "people: made, read, searched, merged, facts forgotten, deleted, erased",
    ignore: { "textHash$": "A hash of an erased text is made with the key of the computer, a random one for each" },
    async run(h) {
      await h.raw("addBot", { name: "Pep", role: "Knows people", instructions: "You know people.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Pep"), "the new bot");
      h.keep("list at the start", await h.call("peopleList"));
      await h.call("peopleList", {});
      await h.try("peopleRead", "person", "nobody");
      await h.try("peopleRead", "person");
      await h.try("peopleRead", "planet", "x");
      h.keep("saved Ada", await h.call("peopleSave", { name: "Ada Lovelace", relation: "friend", aliases: ["Ada", "Countess"], summary: "Mathematician and a friend", fact: "Ada likes tea" }));
      await h.call("peopleSave", { name: "Ada Lovelace", fact: "Ada's birthday is in December", confidence: 0.8 });
      await h.call("peopleSave", { slug: "ada-lovelace", fact: "Ada plays the harp", replaces: "likes tea" });
      await h.try("peopleSave", { slug: "ada-lovelace", fact: "Ada plays the harp", replaces: "nothing like this" });
      await h.try("peopleSave", { slug: "ada-lovelace", fact: "x".repeat(601) });
      await h.try("peopleSave", { slug: "Not A Slug!", name: "Bad" });
      await h.try("peopleSave", {});
      await h.try("peopleSave");
      await h.try("peopleSave", { name: "Bo", fact: "Bo has a blood pressure problem and takes medication", confidence: 0.5 });
      await h.call("peopleSave", { name: "Bo", fact: "Bo has a blood pressure problem and takes medication", confidence: 0.95 });
      await h.try("peopleSave", { name: "Kiddo", relation: "my son", summary: "Not kept for a child", fact: "Kiddo likes trains" });
      await h.call("peopleSave", { name: "Kiddo", relation: "my son", fact: "Kiddo likes trains" });
      await h.call("peopleSave", { name: "Cy", relation: "colleague", bots: [bot.id], fact: "Cy works on the garden project" });
      await h.call("peopleSave", { kind: "group", name: "Garden Club", summary: "Meets on Sundays", fact: "The club meets in the park" });
      await h.try("peopleSave", { kind: "planet", name: "Mars" });
      await h.try("peopleSave", { name: "Dee", summary: "y".repeat(200) });
      await h.try("peopleSave", { name: "Eve", relation: "z".repeat(100), aliases: "Evie" });
      await h.call("peopleSave", { name: "Ed", aliases: ["Eddie", "Ed", "Edward", "ed"], isChild: false });
      h.keep("list", await h.call("peopleList"));
      await h.call("peopleList", { kind: "group" });
      await h.call("peopleList", { kind: "all", query: "harp" });
      await h.call("peopleList", { query: "cy" });
      await h.call("peopleList", { botId: bot.id });
      await h.call("peopleRead", "person", "ada-lovelace");
      await h.call("peopleRead", "group", "garden-club");
      await h.call("peopleRead", "person", "kiddo");
      await h.try("peopleRead", "person", "Ada Lovelace");
      await h.call("peopleSearch", { query: "ada" });
      await h.call("peopleSearch", { query: "harp", kind: "person", limit: 1 });
      await h.call("peopleSearch", { query: "nothing at all" });
      await h.try("peopleSearch", { query: "" });
      await h.try("peopleSearch");
      await h.try("peopleSearch", { query: "a", limit: 0 });
      // Explaining and forgetting a fact.
      const ada = await h.call("peopleRead", "person", "ada-lovelace");
      const facts = JSON.stringify(ada).match(/ppl_[0-9A-HJKMNP-TV-Z]{26}/g) ?? [];
      h.keep("fact ids found", facts.length > 0);
      await h.call("peopleExplain", { query: "harp" });
      await h.call("peopleExplain", {});
      if (facts[0]) await h.call("peopleExplain", { id: facts[0] });
      await h.try("peopleExplain", { botId: "nobody", query: "harp" });
      await h.try("peopleForgetFact");
      await h.try("peopleForgetFact", "ppl_nothing");
      await h.try("peopleForgetFact", "  ");
      if (facts[0]) {
        await h.call("peopleForgetFact", facts[0]);
        await h.try("peopleForgetFact", facts[0]);
      }
      await h.call("peopleRead", "person", "ada-lovelace");
      // Merging.
      await h.call("peopleSave", { name: "Adeline", fact: "Adeline is Ada's cousin" });
      await h.try("peopleMerge", { sourceSlug: "nobody", targetSlug: "ada-lovelace" });
      await h.try("peopleMerge", { sourceSlug: "adeline", targetSlug: "adeline" });
      await h.try("peopleMerge", { sourceSlug: "adeline" });
      await h.try("peopleMerge", {});
      await h.try("peopleMerge");
      await h.try("peopleMerge", { kind: "group", sourceSlug: "adeline", targetSlug: "garden-club" });
      h.keep("merged", await h.call("peopleMerge", { sourceSlug: "adeline", targetSlug: "ada-lovelace" }));
      await h.try("peopleRead", "person", "adeline");
      await h.call("peopleRead", "person", "ada-lovelace");
      // Deleting and erasing.
      await h.try("peopleDelete", "person", "nobody");
      await h.try("peopleDelete", "person", "Bad Slug");
      await h.try("peopleDelete", "person");
      await h.try("peopleDelete");
      await h.call("peopleDelete", "person", "ed");
      await h.try("peopleDelete", "person", "ed");
      await h.call("peopleDelete", "group", "garden-club");
      await h.try("peopleErase");
      await h.try("peopleErase", {});
      await h.try("peopleErase", { kind: "person", slug: "nobody" });
      await h.try("peopleErase", "ppl_nothing");
      await h.call("peopleErase", { kind: "person", slug: "bo" });
      await h.try("peopleErase", { kind: "person", slug: "bo" });
      await h.try("peopleSave", { name: "Bo", fact: "Bo has a blood pressure problem and takes medication", confidence: 0.95 });
      h.keep("list after", await h.call("peopleList"));
      h.keep("files", files(h, "memory/@owner", { skip: [/premigration/] }));
    },
  },
  {
    name: "hooks: made, changed, tested, run history, removed",
    ignore: { "\\.ms$": "How long a command took is measured", "\\.(started|created|updated)$": "Times of runs and saves are of the moment" },
    async run(h) {
      await h.raw("addBot", { name: "Hook", role: "Has hooks", instructions: "You hold.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Hook"), "the new bot");
      h.keep("list at the start", await h.call("hooks.list"));
      const made = await h.call("hooks.create", { name: "Say hi", event: "userPromptSubmitted", command: "echo '{\"additionalContext\":\"hi\"}'", description: "Says hi" });
      await h.try("hooks.create", { name: "Alias", event: "Stop", command: "echo ok", bots: [bot.id, bot.id], timeoutSec: 99 });
      await h.try("hooks.create", { name: "Alias", event: "Stop", command: "echo ok", bots: [bot.id, bot.id], timeoutSec: 30 });
      await h.try("hooks.create", { name: "Tools", event: "preToolUse", command: "echo '{}'", conditions: { tools: ["shell", "shell", "write"], files: ["*.env"] }, timeoutSec: 0.01 });
      await h.try("hooks.create", { name: "Tools", event: "preToolUse", command: "echo '{}'", conditions: { tools: ["shell", "shell", "write"], files: ["*.env"] }, timeoutSec: 0.25 });
      await h.try("hooks.create", { name: "Off", event: "agentStop", command: "true", enabled: false, timeoutSec: "7" });
      await h.try("hooks.create", { name: "Off", event: "agentStop", command: "true", enabled: false, timeoutSec: 7 });
      await h.try("hooks.create", { name: "No event", event: "nothing", command: "echo" });
      await h.try("hooks.create", { name: "", event: "agentStop", command: "echo" });
      await h.try("hooks.create", { name: "x".repeat(81), event: "agentStop", command: "echo" });
      await h.try("hooks.create", { name: "Multi\nline", event: "agentStop", command: "echo" });
      await h.try("hooks.create", { name: "No command", event: "agentStop" });
      await h.try("hooks.create", { name: "Blank command", event: "agentStop", command: "   " });
      await h.try("hooks.create", { name: "Nul", event: "agentStop", command: "echo \0 x" });
      await h.try("hooks.create", { name: "Hidden", event: "agentStop", command: "echo \u202e x" });
      await h.try("hooks.create", { name: "Long", event: "agentStop", command: "echo " + "x".repeat(20000) });
      await h.try("hooks.create", { name: "Conditions", event: "agentStop", command: "echo", conditions: { tools: ["shell"] } });
      await h.try("hooks.create", { name: "Conditions", event: "preToolUse", command: "echo", conditions: { other: [] } });
      await h.try("hooks.create", { name: "Conditions", event: "preToolUse", command: "echo", conditions: { tools: "shell" } });
      await h.try("hooks.create", { name: "Conditions", event: "preToolUse", command: "echo", conditions: { tools: Array(21).fill("a") } });
      await h.try("hooks.create", { name: "Bots", event: "agentStop", command: "echo", bots: [] });
      await h.try("hooks.create", { name: "Bots", event: "agentStop", command: "echo", bots: "some" });
      await h.try("hooks.create", { name: "Describe", event: "agentStop", command: "echo", description: "a\nb" });
      await h.try("hooks.create", "text");
      await h.try("hooks.create");
      h.keep("list", await h.call("hooks.list"));
      // Changes.
      const id = made.id;
      await h.try("hooks.update", id, { name: "Say hello", description: "" });
      await h.try("hooks.update", id, { command: "echo '{\"additionalContext\":\"hello\"}'", event: "userpromptsubmit", timeoutSec: 5, enabled: false });
      await h.try("hooks.update", id, { bots: [bot.id], conditions: null });
      await h.try("hooks.update", id, { id: "other", revision: "x", created: 1, source: "x", by: "x" });
      await h.try("hooks.update", id, { event: "nothing" });
      await h.try("hooks.update", id, { command: "" });
      await h.try("hooks.update", id, { conditions: { tools: ["a"] } });
      await h.try("hooks.update", id, "text");
      await h.try("hooks.update", "hook_nothing", { name: "x" });
      await h.try("hooks.update");
      await h.try("hooks.setEnabled", id, true);
      await h.try("hooks.setEnabled", id, "yes");
      await h.try("hooks.setEnabled", id, true);
      await h.try("hooks.setEnabled", "hook_nothing", true);
      await h.try("hooks.setEnabled");
      // Tests: harmless commands in the hook's own folder.
      await h.try("hooks.update", id, { command: "echo '{\"additionalContext\":\"from a test\"}'", event: "userPromptSubmitted" });
      await h.try("hooks.test", id);
      await h.try("hooks.update", id, { command: "echo not json; echo oops 1>&2; exit 3" });
      await h.try("hooks.test", id);
      await h.try("hooks.update", id, { command: "sleep 3", timeoutSec: 0.25 });
      await h.try("hooks.test", id);
      await h.try("hooks.update", id, { command: "pwd | sed 's|.*/||'; echo \"$BOTKINS_HOOK_EVENT\"" });
      await h.try("hooks.test", id);
      await h.try("hooks.update", id, { command: "cat >/dev/null; echo '{\"decision\":\"block\",\"reason\":\"no\",\"modifiedPrompt\":\"changed\"}'" });
      await h.try("hooks.test", id);
      await h.try("hooks.test", "hook_nothing");
      await h.try("hooks.test");
      h.keep("runs", await h.try("hooks.runs", id));
      await h.try("hooks.runs", id, 2);
      await h.try("hooks.runs", id, 0);
      await h.try("hooks.runs", id, "x");
      await h.try("hooks.runs", id, 1000);
      await h.try("hooks.runs", "hook_nothing");
      await h.try("hooks.runs");
      h.keep("list after tests", await h.call("hooks.list"));
      h.keep("files", { ...files(h, ".", { skip: [/^(?!hooks\.json$|hook-runs\.jsonl$)/] }) });
      // Removal.
      await h.try("hooks.remove", id);
      await h.try("hooks.remove", id);
      await h.try("hooks.remove");
      await h.try("hooks.runs", id);
      h.keep("list after removal", await h.call("hooks.list"));
      // The most that a computer holds.
      for (let n = 0; n < 200; n++) await h.raw("hooks.create", { name: "Hook " + n, event: "agentStop", command: "true" }).catch(() => null);
      await h.try("hooks.create", { name: "One too many", event: "agentStop", command: "true" });
      h.keep("count", (await h.raw("hooks.list")).hooks.length);
    },
  },
  {
    name: "memory: importing from a summary, an archive and the connectors",
    model: (text, body) =>
      text.includes("imported_data")
        ? JSON.stringify({
            candidates: [
              { group: "facts", kind: "world", text: "The person lives in Lisbon.", segmentId: "S1", sensitivity: "normal" },
              { group: "people", kind: "person", text: "Ana is the person's sister.", segmentId: "S1", sensitivity: "normal", person: { name: "Ana", relation: "sister" } },
              { group: "preferences", kind: "opinion", text: "The person likes short answers.", segmentId: "S1", sensitivity: "normal" },
              { group: "projects", kind: "world", text: "The person is building a garden app.", segmentId: "S1", sensitivity: "normal", domain: "work" },
              { group: "facts", kind: "world", text: "The person lives in Lisbon.", segmentId: "S1", sensitivity: "normal" },
            ],
          })
        : scripted({})(text, body),
    async run(h) {
      await h.raw("addBot", { name: "Imp", role: "Imports", instructions: "You remember.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Imp"), "the new bot");
      h.keep("connectors", await h.try("botMemoryImportConnectors", bot.id));
      await h.try("botMemoryImportConnectors", "nobody");
      await h.try("botMemoryImportConnectors");
      for (const input of [undefined, "x", {}, { mode: "other" }, { mode: "summary" }, { mode: "summary", text: "  " }, { mode: "summary", text: "x".repeat(262145) }, { mode: "zip" }, { mode: "zip", uploadId: "nope" }, { mode: "connectors", days: 31 }, { mode: "summary", text: "x", operationId: "bad" }]) {
        await h.try("botMemoryImportParse", bot.id, input);
      }
      await h.try("botMemoryImportParse", "nobody", { mode: "summary", text: "I live in Lisbon." });
      const text = "I live in Lisbon. My sister is Ana. I like short answers. I am building a garden app.";
      const parsed = await h.try("botMemoryImportParse", bot.id, { mode: "summary", text, filename: "me.txt" });
      h.keep("asked", h.model.asked.length);
      const candidates = parsed?.candidates ?? parsed?.review?.candidates ?? [];
      const ids = candidates.map((one) => one.id).filter(Boolean);
      await h.try("botMemoryImportStatus", bot.id, "not-a-uuid");
      await h.try("botMemoryImportStatus", bot.id);
      h.keep("status of nothing", await h.try("botMemoryImportStatus", bot.id, "11111111-1111-4111-8111-111111111111"));
      const operationId = "22222222-2222-4222-8222-222222222222";
      h.keep("background", await h.try("botMemoryImportParse", bot.id, { mode: "summary", text, operationId, background: true }));
      await h.until(async () => (await h.client.call("botMemoryImportStatus", bot.id, operationId)).status !== "running", "the end of the import", 20000);
      const done = await h.try("botMemoryImportStatus", bot.id, operationId);
      await h.try("botMemoryImportStatus", "nobody", operationId);
      const importId = parsed?.importId ?? parsed?.id ?? done?.result?.importId;
      await h.try("botMemoryImportConfirm", bot.id, "bad id", []);
      await h.try("botMemoryImportConfirm", bot.id, importId ?? "imp_00000000000000000000", "x");
      await h.try("botMemoryImportConfirm", bot.id, importId ?? "imp_00000000000000000000", [5]);
      await h.try("botMemoryImportConfirm", bot.id, "imp_00000000000000000000", []);
      h.keep("confirmed", await h.try("botMemoryImportConfirm", bot.id, importId, ids.slice(0, 3)));
      h.keep("confirmed again", await h.try("botMemoryImportConfirm", bot.id, importId, ids));
      h.keep("memory after", await h.try("botMemory", bot.id));
      h.keep("history after", await h.try("botMemoryHistory", bot.id));
      // A second import that is cancelled.
      const again = await h.try("botMemoryImportParse", bot.id, { mode: "summary", text: text + " Again." });
      h.keep("cancelled", await h.try("botMemoryImportCancel", bot.id, again?.importId ?? again?.id));
      await h.try("botMemoryImportCancel", bot.id, "nope");
      await h.try("botMemoryImportCancel", bot.id);
      // An archive that was uploaded in parts, and is not one.
      const uploadId = "33333333-3333-4333-8333-333333333333";
      await h.try("botMemoryImportUploadChunk", bot.id);
      await h.try("botMemoryImportUploadChunk", bot.id, { uploadId: "x", name: "a.zip", offset: 0, data: "" });
      await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "", offset: 0, data: "" });
      await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "a.zip", offset: -1, data: "" });
      await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "a.zip", offset: 0, data: "!!" });
      h.keep("chunk 1", await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "a.zip", offset: 0, data: Buffer.from("not a zip at all").toString("base64"), last: false }));
      await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "a.zip", offset: 5, data: "AAAA", last: true });
      h.keep("chunk 2", await h.try("botMemoryImportUploadChunk", bot.id, { uploadId, name: "a.zip", offset: 16, data: Buffer.from("!").toString("base64"), last: true }));
      h.keep("zip parse", await h.try("botMemoryImportParse", bot.id, { mode: "zip", uploadId, provider: "chatgpt" }));
      h.keep("zip parse again", await h.try("botMemoryImportParse", bot.id, { mode: "zip", uploadId }));
      h.keep("cancel upload", await h.try("botMemoryImportCancel", bot.id, uploadId));
      h.keep("connectors parse", await h.try("botMemoryImportParse", bot.id, { mode: "connectors", days: 7 }));
    },
  },
  {
    name: "skills: own, script commands, folders, uploads, switches",
    model: scripted({}),
    async run(h) {
      const bundled = (list) => list.skills.map((skill) => skill.name);
      await h.raw("addBot", { name: "Sky", role: "Uses skills", instructions: "You use skills.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Sky"), "the new bot");
      const first = await h.call("skills");
      h.keep("names at the start", bundled(first));
      h.keep("first skill", first.skills[0]);
      h.keep("folders at the start", { folders: first.folders, plugins: first.plugins });
      // Skills of Botkins' own.
      h.keep("saved", await h.call("saveSkill", { name: "Tidy Notes", description: "  Tidies   notes ", instructions: "Group the notes.\nKeep the dates.", bots: "all" }));
      await h.try("saveSkill", { name: "Tidy Notes", description: "again", instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "no-bots", description: "d", instructions: "x" });
      await h.try("saveSkill", { name: "no-bots", description: "d", instructions: "x", bots: [] });
      await h.try("saveSkill", { name: "", description: "d", instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "!!!", description: "d", instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "no-text", description: "", instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "no-text", description: "d", instructions: "", bots: "all" });
      await h.try("saveSkill", { name: "long", description: "d".repeat(601), instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "long", description: "d", instructions: "x".repeat(60001), bots: "all" });
      await h.try("saveSkill", { name: 5, description: "d", instructions: "x", bots: "all" });
      await h.try("saveSkill", { name: "kept", description: "d", instructions: "x", original: "nothing-here" });
      await h.try("saveSkill");
      h.keep("read", await h.call("readSkill", "tidy-notes"));
      await h.try("readSkill", "nothing-here");
      await h.try("readSkill", 5);
      await h.try("readSkill");
      h.keep("renamed", await h.call("saveSkill", { name: "tidy-files", description: "Tidies files", instructions: "Group the files.", original: "tidy-notes" }));
      h.keep("renamed to itself", await h.call("saveSkill", { name: "tidy-files", description: "Tidies files again", instructions: "Group the files.", original: "tidy-files" }));
      await h.try("saveSkill", { name: "tidy-files", description: "d", instructions: "x", original: "tidy-notes" });
      h.keep("with bots", await h.try("saveSkill", { name: "bot-only", description: "For one bot", instructions: "Do it.", bots: [bot.id] }));
      await h.try("saveSkill", { name: "bad-bots", description: "d", instructions: "x", bots: ["nobody"] });
      h.keep("bot off after", h.parts.bots?.find((one) => one.id === bot.id)?.skillsOff ?? null);
      // Switches.
      h.keep("off", await h.call("setSkillEnabled", "tidy-files", false));
      h.keep("list after off", (await h.call("skills")).skills.find((skill) => skill.name === "tidy-files"));
      h.keep("on", await h.call("setSkillEnabled", "tidy-files", true));
      h.keep("off by a word", await h.try("setSkillEnabled", "tidy-files", "yes"));
      await h.try("setSkillEnabled", "", true);
      await h.try("setSkillEnabled", "x".repeat(201), true);
      await h.try("setSkillEnabled", "never-heard-of", false);
      await h.try("setSkillEnabled");
      // Script commands.
      const script = { name: "say-hi", description: "Says hello", script: "echo hello\n", hint: "a name", options: ["one", "two"] };
      h.keep("script saved", await h.call("skills.saveScript", script));
      h.keep("script read", await h.call("skills.readScript", "say-hi"));
      await h.try("skills.readScript", "tidy-files");
      await h.try("skills.readScript", "nothing-here");
      await h.try("skills.readScript");
      await h.try("skills.saveScript", script);
      await h.try("skills.saveScript", { name: "tidy-files", description: "d", script: "echo x" });
      await h.try("skills.saveScript", { name: "no-script", description: "d", script: "" });
      await h.try("skills.saveScript", { name: "no-script", description: "", script: "echo x" });
      await h.try("skills.saveScript", { name: "no-script", description: "d", script: "echo x".repeat(5000) });
      await h.try("skills.saveScript", { name: "help", description: "d", script: "echo x" });
      await h.try("skills.saveScript", { name: "!!", description: "d", script: "echo x" });
      await h.try("skills.saveScript", { name: "bad-opts", description: "d", script: "echo x", options: "nope" });
      await h.try("skills.saveScript", { name: "bad-opts", description: "d", script: "echo x", options: new Array(60).fill("o") });
      await h.try("skills.saveScript", { name: "bad-hint", description: "d", script: "echo x", hint: "h".repeat(300) });
      await h.try("skills.saveScript", { name: "kept", description: "d", script: "echo x", original: "nothing-here" });
      await h.try("skills.saveScript", { name: "kept", description: "d", script: "echo x", original: "tidy-files" });
      await h.try("saveSkill", { name: "say-hi", description: "d", instructions: "x", original: "say-hi" });
      await h.try("skills.saveScript");
      h.keep("script renamed", await h.call("skills.saveScript", { ...script, name: "say-hello", original: "say-hi", script: "echo hello again\n" }));
      h.keep("script own again", await h.call("skills.saveScript", { name: "say-hello", description: "Says hello twice", script: "echo hello hello", original: "say-hello" }));
      h.keep("script files", files(h, "skills"));
      // The "/" menu as far as it is this area's: the tools of a session and /pair are the turn's to list.
      const menu = async (...args) => {
        const answer = await h.raw("catalog", ...args);
        return { ...answer, choices: answer.choices.filter((one) => one.command !== "pair" && !one.command.startsWith("tool:")) };
      };
      h.keep("slash menu", await menu(bot.id));
      const chat = await h.raw("createChat", bot.id);
      const chatId = chat?.id ?? chat;
      h.keep("slash menu of a chat", await menu(bot.id, chatId, true));
      await h.try("catalog", bot.id, "nothing-here");
      await h.try("catalog", "nobody");
      await h.try("catalog");
      // A folder with a skill in it, and a folder of skills, in the places that may be added.
      const place = (...names) => {
        const dir = join(h.host.root, "home", "work", ...names);
        mkdirSync(dir, { recursive: true });
        return dir;
      };
      const skillMd = (name, text) => `---\nname: ${name}\ndescription: ${text}\n---\n\n${text} body.\n`;
      const lone = place("lone-skill");
      writeFileSync(join(lone, "SKILL.md"), skillMd("lone-skill", "A lone skill"));
      writeFileSync(join(lone, "notes.txt"), "side file\n");
      const many = place("many");
      for (const name of ["m-one", "m-two"]) {
        mkdirSync(join(many, name), { recursive: true });
        writeFileSync(join(many, name, "SKILL.md"), skillMd(name, "Skill " + name));
      }
      const empty = place("empty-folder");
      const plugin = place("a-plugin");
      mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
      writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "a-plugin", version: "1.0.0" }));
      h.keep("lone added", await h.try("addSkillFolderAt", lone, { bots: "all" }));
      await h.try("addSkillFolderAt", lone, { bots: "all" });
      h.keep("many added", await h.try("addSkillFolderAt", many, { bots: "all" }));
      await h.try("addSkillFolderAt", many, { bots: "all" });
      await h.try("addSkillFolderAt", empty, { bots: "all" });
      await h.try("addSkillFolderAt", plugin, { bots: "all" });
      await h.try("addSkillFolderAt", "relative/path");
      await h.try("addSkillFolderAt", join(h.host.root, "nowhere"));
      await h.try("addSkillFolderAt", join(h.host.root, "home", "work", "lone-skill", "notes.txt"));
      await h.try("addSkillFolderAt", join(lone, "SKILL.md"));
      await h.try("addSkillFolderAt");
      await h.try("addSkillFolderAt", 5);
      await h.try("addSkillFolderAt", "/etc", { bots: "all" });
      await h.try("addSkillFolderAt", place(".hidden", "skill"), { bots: "all" });
      const listed = await h.call("skills");
      h.keep("after folders", { names: bundled(listed), folders: listed.folders.map((folder) => ({ ...folder })), plugins: listed.plugins });
      const folderId = listed.folders.find((folder) => folder.path?.endsWith("many"))?.id;
      h.keep("one of a folder", listed.skills.find((skill) => skill.name === "m-one"));
      await h.try("readSkill", "m-one");
      await h.try("saveSkill", { name: "m-one", description: "d", instructions: "x", original: "m-one" });
      await h.try("removeSkill", "m-one");
      h.keep("folder removed", await h.try("removeSkillFolder", folderId));
      await h.try("removeSkillFolder", folderId);
      await h.try("removeSkillFolder", "nothing-here");
      await h.try("removeSkillFolder");
      h.keep("after the folder went", bundled(await h.call("skills")));
      // A folder added with a bot's own scope.
      h.keep("with bots", await h.try("addSkillFolderAt", many, { bots: [bot.id] }));
      await h.try("addSkillFolderAt", empty, { bots: "nobody" });
      h.keep("bot's switches", h.parts.bots?.find((one) => one.id === bot.id)?.skillsOff ?? null);
      // Uploads.
      const md = (text) => Buffer.from(text).toString("base64");
      h.keep("md upload", await h.try("skills.upload", { filename: "up-one.md", bots: "all", data: md(skillMd("up-one", "Uploaded one")) }));
      await h.try("skills.upload", { filename: "up-one.md", bots: "all", data: md(skillMd("up-one", "Uploaded one")) });
      h.keep("md upload replace", await h.try("skills.upload", { filename: "up-one.md", bots: "all", data: md(skillMd("up-one", "Uploaded one, again")), replace: ["up-one"] }));
      await h.try("skills.upload", { filename: "up-one.txt", bots: "all", data: md("x") });
      await h.try("skills.upload", { filename: "dir/up.md", bots: "all", data: md("x") });
      await h.try("skills.upload", { filename: "../up.md", bots: "all", data: md("x") });
      await h.try("skills.upload", { filename: "up.md", bots: "all", data: "***" });
      await h.try("skills.upload", { filename: "up.md", bots: "all", data: 5 });
      await h.try("skills.upload", { filename: "up.md", bots: "all", data: "A".repeat(4194305) });
      await h.try("skills.upload", { filename: "up.md", bots: "all", data: md("x"), replace: "no" });
      await h.try("skills.upload", { filename: "empty.zip", bots: "all", data: zipOf({ "readme.txt": "nothing" }).toString("base64") });
      await h.try("skills.upload", { filename: "bad.zip", bots: "all", data: md("not a zip") });
      await h.try("skills.upload");
      h.keep("zip upload", await h.try("skills.upload", { filename: "pack.zip", bots: "all", data: zipOf({ "pk-a/SKILL.md": skillMd("pk-a", "From a zip"), "pk-a/run.sh": "echo hi\n", "pk-b/SKILL.md": skillMd("pk-b", "Second from a zip") }, ["pk-a/run.sh"]).toString("base64") }));
      await h.try("skills.upload", { filename: "pack.zip", bots: "all", data: zipOf({ "pk-a/SKILL.md": skillMd("pk-a", "From a zip") }).toString("base64") });
      await h.try("skills.upload", { filename: "evil.zip", bots: "all", data: zipOf({ "../evil/SKILL.md": skillMd("evil", "Escapes") }).toString("base64") });
      await h.try("skills.upload", { filename: "abs.zip", bots: "all", data: zipOf({ "/abs/SKILL.md": skillMd("abs", "Absolute") }).toString("base64") });
      h.keep("whole zip at the top", await h.try("skills.upload", { filename: "top-skill.zip", bots: "all", data: zipOf({ "SKILL.md": skillMd("top-skill", "At the top") }).toString("base64") }));
      // Removing.
      h.keep("removed", await h.call("removeSkill", "tidy-files"));
      await h.try("removeSkill", "tidy-files");
      await h.try("removeSkill", "");
      await h.try("removeSkill");
      h.keep("script removed", await h.call("removeSkill", "say-hello"));
      h.keep("slash menu after", await menu(bot.id, chatId, true));
      h.keep("files at the end", files(h, "skills"));
      h.keep("names at the end", bundled(await h.call("skills")));
      h.keep("phone's switches at the end", h.parts.settings?.skills ?? null);
      // Only a window picks, reveals or opens a dialog for a skill; a phone is refused.
      await h.try("addSkillFolder");
      await h.try("pickSkillUpload");
      await h.try("revealSkill", "up-one");
    },
  },
  {
    name: "skills: the catalogues, as far as they go without the internet",
    model: scripted({}),
    // Nothing here reaches the network: each call is refused before it would, or answers from what is on the computer.
    async run(h) {
      // The skills.sh catalogue is gone: a phone of an older version hears so from both.
      for (const [method, ...given] of [["skillsCatalog.featured"], ["skillsCatalog.search", "a"], ["skillsCatalog.preview", "a/b/c"], ["skillsCatalog.install", "11111111-1111-4111-8111-111111111111", [], { bots: "all" }]]) await h.try(method, ...given);
      // A marketplace that is not on this computer has nothing to show.
      for (const method of ["market.skillPreview", "market.skillImage", "market.hookPreview"]) {
        for (const id of [undefined, 5, "", "nothing", "@nowhere", "name@nowhere", "x".repeat(301) + "@nowhere"]) await h.try(method, id);
      }
      await h.try("market.skillInstall", "nothing", { bots: "all" });
      await h.try("market.skillInstall", undefined);
      await h.try("market.hookInstall", "nothing");
      await h.try("market.hookInstall", 5, { bots: "all", enabled: false });
      await h.try("market.hookInstall");
    },
  },
  {
    name: "team: what a member's phone may see and change",
    model: scripted({}),
    run: scene(async (h) => {
      await h.raw("addBot", { name: "Shared", role: "Helps the team", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Shared"), "the new bot");
      const page = await h.call("createWikiPage", { folder: "goals", title: "Team plan" });
      await h.call("saveSkill", { name: "team-skill", description: "A skill", instructions: "Do it.", bots: "all" });
      await h.raw("hooks.create", { name: "Owner hook", event: "agentStop", command: "true" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      const plain = await memberPhone(h, invite, "Plain");
      const admin = await memberPhone(h, invite, "Admin", { group: "g_admins" });
      for (const member of [plain, admin]) {
        h.keep(member.name + " sees", { wiki: member.parts.wiki ?? null, skills: member.parts.settings?.skills ?? null, hooks: member.parts.hooks ?? null, plugins: member.parts.plugins ?? null, learningRevision: member.parts.settings?.learningRevision ?? null });
        await member.try("wikiTree");
        await member.try("wikiPage", page);
        await member.try("searchWiki", "plan");
        await member.try("saveWikiPage", page, "# Team plan\n\nMember line.\n");
        await member.try("createWikiPage", { folder: "goals", title: "By a member" });
        await member.try("createWikiFolder", { name: "Member folder" });
        await member.try("createWikiPageFor", "bot", bot.id);
        await member.try("deleteWiki", page);
        await member.try("moveWiki", page, "goals/other.md");
        await member.try("wikiHistory", page);
        await member.try("wikiVersion", page, "x");
        await member.try("restoreWikiVersion", page, "x");
        await member.try("wikiExportPlan", { kind: "all" });
        await member.try("exportWikiFile", { kind: "all" }, "zip");
        await member.try("exportWiki");
        await member.try("revealWiki");
        await member.try("revealWikiExport", "x");
        await member.try("wikiExportPages");
        await member.try("skills");
        await member.try("readSkill", "team-skill");
        await member.try("saveSkill", { name: "member-skill", description: "d", instructions: "x", bots: "all" });
        await member.try("setSkillEnabled", "team-skill", false);
        await member.try("removeSkill", "team-skill");
        await member.try("removeSkillFolder", "nothing");
        await member.try("addSkillFolderAt", h.host.root, { bots: "all" });
        await member.try("addSkillFolder");
        await member.try("pickSkillUpload");
        await member.try("revealSkill", "team-skill");
        await member.try("skills.upload", { filename: "up.md", data: Buffer.from("---\nname: from-member\ndescription: d\n---\n\nBody.\n").toString("base64"), bots: "all" });
        await member.try("skills.readScript", "team-skill");
        await member.try("skills.saveScript", { name: "member-script", description: "d", script: "echo x" });
        await member.try("skillsCatalog.featured");
        await member.try("market.skillPreview", "name@nowhere");
        await member.try("market.skillImage", "name@nowhere");
        await member.try("market.skillInstall", "nothing");
        await member.try("market.hookPreview", "name@nowhere");
        await member.try("market.hookInstall", "nothing");
        for (const method of ["botMemory", "botMemoryHistory", "botMemorySearch", "botMemoryExplain", "botLearning"]) await member.try(method, bot.id);
        await member.try("setBotMemory", bot.id, "mine now");
        await member.try("botMemoryForget", bot.id, "x");
        await member.try("botMemoryUndoForget", bot.id, "x");
        await member.try("botMemoryErase", bot.id, { id: "x" });
        await member.try("setBotContinuityShare", bot.id, "off");
        await member.try("botMemoryImportConnectors", bot.id);
        await member.try("botMemoryImportParse", bot.id, { mode: "summary", text: "x" });
        await member.try("botMemoryImportStatus", bot.id, "11111111-1111-4111-8111-111111111111");
        await member.try("botMemoryImportConfirm", bot.id, "imp_00000000000000000000", []);
        await member.try("botMemoryImportCancel", bot.id, "imp_00000000000000000000");
        await member.try("botMemoryImportUploadChunk", bot.id, {});
        for (const method of ["peopleList", "peopleRead", "peopleSearch", "peopleExplain"]) await member.try(method, "x");
        await member.try("peopleSave", { name: "Mallory" });
        await member.try("peopleMerge", "a", "b");
        await member.try("peopleForgetFact", "a", "b");
        await member.try("peopleDelete", "a");
        await member.try("peopleErase", "a");
        for (const method of ["hooks.list", "hooks.runs"]) await member.try(method, "x");
        await member.try("hooks.create", { name: "Mine", event: "agentStop", command: "true" });
        await member.try("hooks.update", "x", {});
        await member.try("hooks.setEnabled", "x", false);
        await member.try("hooks.test", "x");
        await member.try("hooks.remove", "x");
        await member.try("learningPolicy");
        await member.try("setLearningPolicy", { requestId: "m", expectedRevision: 0, learn: false });
        await member.try("setBotLearning", bot.id, { on: false });
        await member.try("setSourceRecordTypes", "mac", "mail", ["mail"]);
        const menu = await member.raw("catalog", bot.id).catch((error) => ({ error: error.message }));
        h.keep(member.name + " menu", menu.choices?.filter((one) => one.command !== "pair" && !one.command.startsWith("tool:")) ?? menu);
      }
      h.keep("after: wiki", await h.call("wikiPage", page));
      h.keep("after: skills", (await h.call("skills")).skills.map((skill) => [skill.name, skill.enabled]));
      h.keep("after: hooks", (await h.raw("hooks.list")).hooks.map((hook) => hook.name));
    }),
  },
  {
    name: "tools: a turn reads the wiki and the people it knows",
    model: scripted({
      "look them up": [
        { name: "botkins_wiki_search", arguments: { query: "garden" } },
        { name: "botkins_wiki_read", arguments: { path: "goals/grow-the-garden.md" } },
        { name: "botkins_wiki_read", arguments: { path: "goals/nothing.md" } },
        { name: "botkins_wiki_read", arguments: { path: "../outside.md" } },
        { name: "botkins_wiki_search", arguments: { query: "" } },
        { name: "botkins_people_read", arguments: { query: "Ana" } },
        { name: "botkins_people_read", arguments: { slug: "ana", kind: "person" } },
        { name: "botkins_people_read", arguments: { query: "nobody known" } },
        { name: "botkins_people_read", arguments: { query: "ana", kind: "group" } },
        { name: "botkins_people_read", arguments: {} },
      ],
    }),
    async run(h) {
      await h.raw("addBot", { name: "Reader", role: "Reads", instructions: "You read.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Reader"), "the new bot");
      await h.call("createWikiPage", { folder: "goals", title: "Grow the garden" });
      await h.call("peopleSave", { name: "Ana", relation: "sister", facts: [{ text: "Ana grows tomatoes in the garden" }] });
      const created = await h.raw("createChat", bot.id);
      const chat = await h.until(() => h.chat(created?.id ?? created), "the new chat");
      h.keep("messages", await h.turn(chat.id, "Please look them up."));
      h.keep("tool results", toolResults(h));
    },
  },
  {
    name: "learning: a bot's switch, what it learned, and the policy that is off",
    ignore: { "upkeepPasses": "The voice-digest pass is the voice area's to register on the Rust host; the others are compared in 'passes' below" },
    async run(h) {
      await h.raw("addBot", { name: "Lea", role: "Learns", instructions: "You learn.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Lea"), "the new bot");
      h.keep("view", await h.call("botLearning", bot.id));
      h.keep("passes", (await h.call("botLearning", bot.id)).upkeepPasses.filter((pass) => !["voice-digest"].includes(pass.id)));
      await h.try("botLearning", "nobody");
      await h.try("botLearning");
      h.keep("policy", await h.call("learningPolicy"));
      await h.try("setLearningPolicy", { requestId: "r1", expectedRevision: 0, setup: "yes" });
      await h.try("setLearningPolicy");
      h.keep("set off", await h.call("setBotLearning", bot.id, { on: false }));
      await h.call("setBotLearning", bot.id, { on: true, report: false });
      await h.call("setBotLearning", bot.id, { upkeep: false, maxChanges: 3 });
      await h.call("setBotLearning", bot.id, { maxChanges: null });
      await h.try("setBotLearning", bot.id, { maxChanges: 0 });
      await h.try("setBotLearning", bot.id, { maxChanges: 11 });
      await h.try("setBotLearning", bot.id, { maxChanges: 2.5 });
      await h.try("setBotLearning", bot.id, { maxChanges: "3" });
      await h.try("setBotLearning", bot.id, { on: "yes" });
      await h.try("setBotLearning", bot.id, { report: 1 });
      await h.try("setBotLearning", bot.id, { colour: "red" });
      await h.try("setBotLearning", bot.id, []);
      await h.try("setBotLearning", bot.id, null);
      await h.try("setBotLearning", bot.id);
      await h.try("setBotLearning", "nobody", { on: true });
      await h.call("setBotLearning", bot.id, { passes: { memory: false, wiki: false } });
      await h.call("setBotLearning", bot.id, { passes: { memory: true } });
      await h.try("setBotLearning", bot.id, { passes: [] });
      await h.try("setBotLearning", bot.id, { passes: { "bad id!": false } });
      await h.try("setBotLearning", bot.id, { passes: { memory: "off" } });
      await h.try("setBotLearning", bot.id, { forgetSkill: "" });
      await h.try("setBotLearning", bot.id, { forgetSkill: "nothing" });
      await h.try("setBotLearning", bot.id, { keepSkill: "nothing" });
      await h.try("setBotLearning", bot.id, { retireSkill: "nothing" });
      await h.try("setBotLearning", bot.id, { restoreSkill: "nothing" });
      await h.try("setBotLearning", bot.id, { undo: "chg_nothing" });
      await h.try("setBotLearning", bot.id, { undo: "chg_nothing", on: true });
      await h.call("setBotLearning", bot.id, { reset: true });
      await h.call("setBotLearning", bot.id, {});
      h.keep("view after", await h.call("botLearning", bot.id));
      const passes = () => h.parts.bots.find((one) => one.id === bot.id)?.learning?.passes;
      await h.until(() => passes()?.wiki === false && passes().memory === undefined, "the last change to reach the phone");
      h.keep("bot", h.parts.bots.find((one) => one.id === bot.id)?.learning ?? null);
      h.keep("files", files(h, "learning"));
      // Where a connection's records come from.
      await h.try("setSourceRecordTypes", "mcp", "nothing", ["mail"]);
      await h.try("setSourceRecordTypes", "mcp", "", ["mail"]);
      await h.try("setSourceRecordTypes", "composio", "gmail", ["mail", "calendar"]);
      await h.try("setSourceRecordTypes", "composio", "gmail", null);
      await h.try("setSourceRecordTypes", "composio", "Not A Slug!", ["mail"]);
      await h.try("setSourceRecordTypes", "mac", "mail", ["nothing"]);
      await h.try("setSourceRecordTypes", "mac", "mail", "mail");
      await h.try("setSourceRecordTypes", "mac", "mail", ["mail", "mail"]);
      await h.try("setSourceRecordTypes", { kind: "composio", slug: "gmail", recordTypes: ["mail"] });
      await h.try("setSourceRecordTypes", "weird", "x", []);
      await h.try("setSourceRecordTypes");
      await h.sleep(500);
      h.keep("settings", h.parts.settings?.sourceRecordTypes ?? null);
    },
  },
  {
    name: "learning: the policy, switched on",
    host: { env: { BOTKINS_ENABLE_LEARNING_POLICY: "1" } },
    ignore: { "upkeepPasses": "The voice-digest pass is the voice area's to register on the Rust host (the others are compared in the first learning scenario)", "\\.receipts\\[\\d+\\]\\.id$": "A receipt's id is made of the time and a random part", "\\.receipts\\[\\d+\\]\\.at$": "A receipt's time is of the moment", "\\.(at|createdAt|updatedAt)$": "Times of the moment" },
    async run(h) {
      await h.raw("addBot", { name: "Pol", role: "Learns by policy", instructions: "You learn.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Pol"), "the new bot");
      const view = await h.call("learningPolicy");
      h.keep("files at the start", files(h, "learning"));
      await h.try("setLearningPolicy");
      await h.try("setLearningPolicy", {});
      await h.try("setLearningPolicy", { requestId: "r1" });
      await h.try("setLearningPolicy", { requestId: "r1", expectedRevision: "x", setup: "yes" });
      await h.try("setLearningPolicy", { requestId: "r1", expectedRevision: view.revision, setup: "maybe" });
      await h.try("setLearningPolicy", { requestId: "r1", expectedRevision: view.revision });
      await h.try("setLearningPolicy", { requestId: "r1", expectedRevision: view.revision, setup: "yes", learn: true });
      h.keep("setup yes", await h.call("setLearningPolicy", { requestId: "setup-1", expectedRevision: view.revision, setup: "yes" }));
      h.keep("same again", await h.call("setLearningPolicy", { requestId: "setup-1", expectedRevision: view.revision, setup: "yes" }));
      h.keep("answered", await h.call("setLearningPolicy", { requestId: "setup-2", expectedRevision: 1, setup: "no" }));
      h.keep("stale", await h.call("setLearningPolicy", { requestId: "learn-1", expectedRevision: 0, learn: false }));
      h.keep("learn off", await h.call("setLearningPolicy", { requestId: "learn-2", expectedRevision: 1, learn: false }));
      h.keep("learn off again", await h.call("setLearningPolicy", { requestId: "learn-3", expectedRevision: 2, learn: false }));
      await h.try("setLearningPolicy", { requestId: "learn-2", expectedRevision: 2, learn: true });
      await h.call("setLearningPolicy", { requestId: "learn-4", expectedRevision: 2, learn: true });
      await h.call("setLearningPolicy", { requestId: "show-1", expectedRevision: 3, showUpdates: true });
      await h.call("setLearningPolicy", { requestId: "agent-1", expectedRevision: 4, agent: { botId: bot.id, on: false } });
      await h.try("setLearningPolicy", { requestId: "agent-2", expectedRevision: 5, agent: { botId: "nobody", on: false } });
      await h.try("setLearningPolicy", { requestId: "agent-3", expectedRevision: 5, agent: { botId: bot.id } });
      await h.try("setLearningPolicy", { requestId: "agent-4", expectedRevision: 5, agent: "x" });
      await h.try("setLearningPolicy", { requestId: "x".repeat(200), expectedRevision: 5, learn: true });
      h.keep("view", await h.call("learningPolicy"));
      h.keep("bot learning", await h.call("botLearning", bot.id));
      await h.try("setBotLearning", bot.id, { on: true });
      await h.try("setBotLearning", bot.id, { on: false, maxChanges: 4 });
      await h.try("setBotLearning", bot.id, { report: true });
      await h.until(() => h.parts.settings?.learningRevision === 5, "the policy's last revision to reach the phone");
      await h.until(() => h.parts.bots?.find((one) => one.id === bot.id)?.learning?.maxChanges === 4, "the bot's own setting to reach the phone");
      h.keep("bot", h.parts.bots.find((one) => one.id === bot.id)?.learning ?? null);
      h.keep("settings", [h.parts.settings?.selfImprovement, h.parts.settings?.learningRevision]);
      h.keep("files", files(h, "learning"));
    },
  },
];

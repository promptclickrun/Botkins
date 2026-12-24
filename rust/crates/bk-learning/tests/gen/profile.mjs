import { createHash } from "node:crypto";
import { internal, mod, record, save } from "../lib.mjs";

const FILES = {
  agents: "# Agents\n- Be brief\n- Check twice\n",
  user: "- Likes tea\n- Lives in Oslo\n* Allergic to nuts\n",
  crlf: "- one\r\n- two\r\n- one\r\n",
  empty: "",
  dup: "- same\n- same\n- other\n",
  gap: "- a\n\n- a\n",
  noeol: "- one\n- two",
  proactive: "## Tell me about\n- Flights\n",
};
const LINES = ["- Be brief", "Be brief", "- new line", "  - indented", "- Likes tea", "- same", "- a", "- two", "", "* Allergic to nuts", "- Always tell me about sports when they happen", "- Check twice"];
const ADDED = ["- Always tell me about flights", "- Never tell me about sports", "- Use metric units", "Plain line", "## Heading", "- Never ever, from now on, call me"];

const identity = (change, line) => createHash("sha256").update(JSON.stringify([change.bot, change.id, ["memory", "AGENTS.md", "USER.md"].includes(String(change.target).split(/[\s:]/)[0]) ? String(change.target).split(/[\s:]/)[0] : String(change.target ?? ""), line])).digest("hex");

export default async function () {
  const hill = await mod("hill-climber.mjs");
  const inner = await internal("hill-climber.mjs", ["profileLines", "withoutBullet", "displayChange", "entryLines", "profileLineHash", "addedProfileLine", "profileUndoLine", "profileUndoResult", "profileDelta", "profileRefusal", "lineCounts", "targetKey", "learnedTarget", "skillHash", "retroUsage", "publicChange"]);
  const list = [];
  for (const [name, text] of Object.entries(FILES)) {
    record(list, "profileLines", [text], () => inner.profileLines(text));
    record(list, "entryLines", [text], () => inner.entryLines(text));
    for (const line of LINES) {
      record(list, "profileUndoResult", [text, line], () => inner.profileUndoResult(text, line));
      for (const change of ["- new line", "new line", "- Likes tea", "Be brief"]) record(list, "netAddition", [text, text + change + "\n", change], () => hill.netAddition(text, text + change + "\n", change));
    }
    for (const after of Object.values(FILES)) {
      record(list, "profileDelta", [text, after], () => { const { current, proposed, added, removed } = inner.profileDelta(text, after); return { current, proposed, added, removed }; });
      for (const file of ["AGENTS.md", "USER.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md", "MEMORY.md"]) {
        record(list, "unattendedWrite", [file, text, after, [], null], () => hill.unattendedWrite(file, text, after, [], null));
        record(list, "unattendedWrite", [file, text, after, LINES, [["x", "- Likes tea\n- Be brief"]]], () => hill.unattendedWrite(file, text, after, LINES, { x: "- Likes tea\n- Be brief" }));
      }
    }
    record(list, "netAddition", [text, null, "x"], () => hill.netAddition(text, null, "x"));
  }
  record(list, "unattendedWrite", ["AGENTS.md", FILES.agents, FILES.agents + ADDED[0] + "\n", [], null], () => hill.unattendedWrite("AGENTS.md", FILES.agents, FILES.agents + ADDED[0] + "\n", [], null));
  record(list, "unattendedWrite", ["USER.md", "", "- x\n".repeat(41), [], null], () => hill.unattendedWrite("USER.md", "", "- x\n".repeat(41), [], null));
  for (const line of ADDED) {
    record(list, "proactiveRule", [line], () => hill.proactiveRule(line));
    record(list, "unattendedWrite", ["AGENTS.md", FILES.agents, FILES.agents + line + "\n", [], null], () => hill.unattendedWrite("AGENTS.md", FILES.agents, FILES.agents + line + "\n", [], null));
  }
  // Duplicates across files.
  const existing = { memory: "Likes tea\n- Be brief\n", "USER.md": "- Lives in Oslo\n## Head\n", empty: "" };
  for (const target of ["AGENTS.md", "USER.md", "memory"]) for (const lines of ["- Be brief", "Be   BRIEF", ["- lives in oslo", "- other"], "", "## Head", "new", []]) {
    record(list, "crossFileDuplicate", [target, lines, existing], () => hill.crossFileDuplicate(target, lines, existing));
  }
  record(list, "crossFileDuplicate", ["USER.md", "x", null], () => hill.crossFileDuplicate("USER.md", "x", null));
  // Display of a change, and which line an owner's Undo points at.
  for (const text of ["", "  a   b ", "x".repeat(700), "tab\there\nnew line", null, "sk-abcdefghijklmnop12 secret"]) record(list, "displayChange", [text], () => inner.displayChange(text));
  for (const line of LINES) record(list, "withoutBullet", [line], () => inner.withoutBullet(line));
  const lines = ["- Be brief", "- new line", "- new line", "- other"];
  const changes = [];
  for (const target of ["AGENTS.md", "USER.md", "memory", "skill:x"]) {
    for (const line of ["- new line", "- other", "- missing"]) {
      const change = { bot: "b1", id: "c1", target };
      for (const copies of [1, 2, 3]) changes.push({ ...change, profileIdentity: { hash: identity(change, line), copies } });
      changes.push({ ...change, profileIdentity: { hash: identity(change, line), bodyHash: identity(change, line.replace(/^- /, "")), copies: 1 } });
      changes.push({ ...change, profileIdentity: { hash: "bad", copies: 1 } });
      changes.push({ ...change, change: line });
      changes.push({ ...change, change: line.replace(/^- /, "") });
    }
    changes.push({ bot: "b1", id: "c1", target, change: "x".repeat(600) }, { bot: "b1", id: "c1", target, change: "a [redacted] b" }, { bot: "b1", id: "c1", target });
  }
  for (const change of changes) {
    for (const ledger of [[], [{ verdict: "kept", target: change.target, change: "- other" }, { verdict: "kept", target: change.target, change: "new line" }]]) {
      record(list, "profileUndoLine", [change, lines, ledger], () => inner.profileUndoLine(change, lines, ledger));
    }
    record(list, "profileLineHash", [change, "- new line"], () => inner.profileLineHash(change, "- new line"));
  }
  for (const change of ["- new line", "new line", "- a", "a", "x", null, 5, "new line\n", "- new line\r\n"]) for (const additions of [undefined, [], ["- new line"], ["- new line", "- other new line"], ["- a", "  a", "a"], ["- a\n"]]) {
    record(list, "addedProfileLine", [additions ?? null, change], () => inner.addedProfileLine(additions, change));
  }
  for (const target of TARGETS) {
    record(list, "learnedTarget", [target], () => inner.learnedTarget(target));
    record(list, "targetKey", [target], () => inner.targetKey(target));
  }
  for (const skill of [{ name: "a", description: "b", instructions: "c" }, { name: "é", description: "😀", instructions: "" }, {}]) record(list, "skillHash", [skill], () => inner.skillHash(skill));
  for (const usage of [null, undefined, 5, {}, { input: 1, output: 2 }, { input: -1, cost: 0.5, cacheRead: Infinity }, { input: "3", cacheWrite: 4 }]) record(list, "retroUsage", [usage ?? null], () => inner.retroUsage(usage));
  for (const change of [{ id: 1, profileIdentity: { a: 1 }, addedIdentity: 2, skillHash: "h", netAdded: true, other: "x" }, { id: 2 }, { id: 3, netAdded: false }]) record(list, "publicChange", [change], () => inner.publicChange(change));
  save("profile", list);
}
const TARGETS = ["memory", "AGENTS.md", "skill:good", "skill:Bad", "skill:", "wiki", "", null, "USER.md note", "TOOLS.md:x", "skill:a-b-c", "skill:" + "a".repeat(64), "skill:" + "a".repeat(65), "PROACTIVE_PREFERENCES.md", "other file"];

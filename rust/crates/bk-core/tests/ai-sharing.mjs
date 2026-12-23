// Writes tests/golden/ai-sharing.json: which calls the JavaScript apps hold until AI sharing is allowed, for every call a
// phone or a window can make, with the arguments that change the answer. Run it with the Node of the JavaScript host.
import { readFileSync, writeFileSync } from "node:fs";
import { AI_OFF_ERROR, AI_OFF_HERE, carriesToAI } from "../../../../desktop/desktop/link/ai-sharing.mjs";
import { REMOTE_METHODS } from "../../../../desktop/desktop/link/methods.mjs";
import { callNamesOf } from "../../../../desktop/desktop/shell/routes.mjs";

const window = callNamesOf(readFileSync(new URL("../../../../desktop/desktop/preload.cjs", import.meta.url), "utf8"));
const phone = [...REMOTE_METHODS];
const args = [
  [], [null], [{}], [{ stop: true }], [{ stop: 1 }], [{ stop: "true" }], [{ action: "cancel" }], [{ action: "start" }], ["chat"],
  ["chat", { action: "pause" }], ["chat", { action: "stop" }], ["chat", { action: "resume" }], ["chat", { action: "edit", text: "x" }], ["chat", "stop"], ["chat", null],
  ["card", { action: "approve" }], ["card", { action: "deny", value: "no" }], ["card", { action: "cancel", content: {} }], ["card", { action: "approve", value: "" }], ["card", { value: null }],
  ["card", { content: { a: 1 } }], ["card", { answers: [] }], ["card", ["value"]], ["card", "words"], [{ prepare: true }], ["bot", { prepare: true }],
  // Tasks: written, filed, moved, reviewed and sent on.
  [{ title: "New" }], [{ title: "New", status: "later" }], [{ title: "New", status: "ready" }], [{ status: "ready", assignee: { kind: "person", id: "owner" } }], [{ status: "ready", assignee: { kind: "bot" } }],
  [{ id: "t1", title: "Again" }], [{ id: "t1", body: null }], [{ id: "", title: "x" }], [{ id: "t1", priority: "high" }], [{ id: "t1", status: "ready" }],
  ["t1", "ready"], ["t1", "later"], ["t1", "done"], ["t1", "changes_requested"], ["t1", "approved"], ["t1", "approved", "  "], ["t1", "approved", "Well done"], ["t1", "approved", 5],
  ["t1", "send_back"], ["t1", "advance", ""], ["t1", "advance", "Go on"], ["t1", null], ["t1", "review"],
];
// The words of the source too, so that a call the lists above don't name is in it.
const named = [...readFileSync(new URL("../../../../desktop/desktop/link/ai-sharing.mjs", import.meta.url), "utf8").matchAll(/"([A-Za-z][A-Za-z0-9.]+)"/g)].map(([, name]) => name);
const methods = [...new Set([...window, ...phone, ...named, "respond", "nothing"])].sort();
const cases = methods.map((method) => [method, args.map((list) => (carriesToAI(method, list) ? 1 : 0)).join("")]);
writeFileSync(new URL("./golden/ai-sharing.json", import.meta.url), JSON.stringify({ words: [AI_OFF_ERROR, AI_OFF_HERE], args, cases }) + "\n");
console.log(cases.length, "calls,", cases.filter(([, held]) => held.includes("1")).length, "held");

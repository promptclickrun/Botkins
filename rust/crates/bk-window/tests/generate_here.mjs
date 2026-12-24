// Writes tests/golden/here.json: what desktop/desktop/remote-window.mjs answers, and which calls it makes on
// which computer, for scripted states of the window and fake computers. The Rust tests replay the same cases.
//   /opt/homebrew/opt/node@24/bin/node tests/generate_here.mjs
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { remoteWindow } from "../../../../desktop/desktop/remote-window.mjs";

const AVATAR = ["generated-avatars-v1", "avatar-generation-v2"];
const base = (extra) => ({
  using: null, unified: false, selection: 1, settingsHost: "local", hosts: { h1: { name: "Studio", caps: [...AVATAR, "chat-plan-v1", "markdown-files-v1", "artifacts-v1", "inbox-todos-v1", "continuous-improvement-v1", "stt-destination-v1"], still: true }, h2: { name: "Laptop", caps: [], still: true } },
  local: {}, remote: {}, steps: [], ...extra,
});
const using = (id) => ({ id, name: id === "h1" ? "Studio" : "Laptop", state: "online" });
const cases = [
  base({ name: "avatar: this computer", steps: [{ call: ["avatars.generate", { hostId: "local", prompt: "a fox" }] }, { call: ["avatars.generate", { prompt: "a fox" }] }, { call: ["avatars.list", { hostId: "h1" }] }] }),
  base({ name: "avatar: another computer in use", using: using("h1"), steps: [{ call: ["avatars.generate", { hostId: "h1", prompt: "a fox" }] }, { call: ["avatars.generate", { hostId: "h1", refine: "darker" }] }, { call: ["avatars.generate", { hostId: "local", prompt: "x" }] }] }),
  base({ name: "avatar: computer without it", using: using("h2"), steps: [{ call: ["avatars.generate", { hostId: "h2", prompt: "a fox" }] }] }),
  base({ name: "avatar: unified", unified: true, steps: [{ call: ["avatars.generate", { hostId: "h1", prompt: "a fox" }] }, { call: ["avatars.generate", { hostId: "local", prompt: "a fox" }] }, { call: ["avatars.generate", { hostId: "h2", prompt: "a fox" }] }] }),
  base({ name: "plan: guard", using: using("h1"), steps: [
    { call: ["chat.a2uiAction", "c1", { name: "plan_read" }, { selection: 1, unified: false, hostId: "h1" }] },
    { call: ["chat.a2uiAction", "c1", { name: "plan_save" }, { selection: 2, unified: false, hostId: "h1" }] },
    { call: ["chat.a2uiAction", "c1", { name: "plan_save" }, { selection: 1, unified: false, hostId: "local" }] },
    { call: ["chat.a2uiAction", "c1", { name: "plan_accept" }] },
    { call: ["chat.a2uiAction", "c1", { name: "other" }, {}] },
    { call: ["chat.a2uiAction", "c1", { name: "plan_change" }, { selection: 1, unified: false, hostId: "h1" }], set: { still: { h1: false } } },
  ] }),
  base({ name: "plan: this computer and changing selection mid-call", steps: [
    { call: ["artifacts.saveMarkdown", "a1", { text: "x" }, { selection: 1, unified: false, hostId: "local" }] },
    { call: ["artifacts.read", "a1", { offset: 0 }, { selection: 1, unified: false, hostId: "local" }] },
    { call: ["artifacts.read", "a1", { offset: 0 }, { selection: 1, unified: true, hostId: "local" }] },
    { call: ["artifacts.read", "a1", { offset: 0 }] },
  ] }),
  base({ name: "file: unified scoped id", unified: true, steps: [{ call: ["artifacts.read", "~h1~a9", { offset: 0 }, { selection: 1, unified: true, hostId: "h1" }] }, { call: ["artifacts.read", "~h1~a9", { offset: 0 }, { selection: 1, unified: true, hostId: "local" }] }] }),
  base({ name: "todos and goals", steps: [
    { call: ["inboxTodos", { x: 1 }, { selection: 1, hostId: "local" }] },
    { call: ["inboxTodos", { x: 1 }, { selection: 3, hostId: "local" }] },
    { call: ["inboxTodos", { x: 1 }] },
    { call: ["goalCreate", { title: "g" }, { selection: 1, hostId: "local" }] },
    { call: ["goalCreate", { title: "g" }] },
    { call: ["goalCreate", { title: "g" }, "extra", "more"] },
  ] }),
  base({ name: "todos: another computer and unified", using: using("h1"), steps: [{ call: ["inboxTodos", { x: 1 }, { selection: 1, hostId: "h1" }] }, { call: ["goalCreate", { title: "g" }, { selection: 1, hostId: "h1" }] }] }),
  base({ name: "todos: unified settings host", unified: true, settingsHost: "h1", steps: [{ call: ["inboxTodos", { x: 1 }, { selection: 1, hostId: "h1" }] }, { call: ["goalCreate", { title: "g" }, { selection: 1, hostId: "h1" }] }] }),
  base({ name: "speak", steps: [{ call: ["speak", "hi", { hostId: "local", voice: "a" }] }, { call: ["speak", "hi", { hostId: "h1", voice: "a" }] }, { call: ["speak", "hi", { voice: "a" }] }] }),
  base({ name: "speak: another computer", using: using("h1"), steps: [{ call: ["speak", "hi", { hostId: "h1", voice: "a" }] }, { call: ["speak", "hi", { hostId: "local" }] }] }),
  base({ name: "dictation: this computer", local: { beginDictation: { handle: "L1", destination: { provider: "openai", url: "u" } }, transcribe: { text: "hello" } }, steps: [
    { call: ["beginDictation", { provider: "openai", selection: 1 }] },
    { call: ["transcribe", "AAAA", "webm", "en", { handle: "L1" }] },
    { call: ["transcribe", "AAAA", "webm", "en", { handle: "L1" }] },
    { call: ["beginDictation", { provider: "azure", selection: 1 }] },
    { call: ["beginDictation", { provider: "openai", selection: 9 }] },
    { call: ["transcribe", "AAAA", "webm", "en"] },
    { call: ["endDictation", "L1"] },
  ] }),
  base({ name: "dictation: another computer", using: using("h1"), remote: { "link.voice.sttDestination": { provider: "openai", url: "u" }, "link.voice.transcribe": { text: "remote hello" } }, steps: [
    { call: ["beginDictation", { provider: "openai", selection: 1 }] },
    { call: ["transcribe", "AAAA", "webm", "en", { handle: "NOPE" }] },
    { call: ["transcribe", "AAAA", "webm", "en"] },
    { call: ["beginDictation", { provider: "gemini", selection: 1 }] },
  ] }),
  base({ name: "dictation: computer too old", using: using("h2"), steps: [{ call: ["beginDictation", { provider: "openai", selection: 1 }] }] }),
  base({ name: "live voice: begun here", steps: [
    { call: ["beginLiveVoice", "c1", { provider: "openai", selection: 1 }] },
    { call: ["beginLiveVoice", "c1", { provider: "openai", selection: 5 }] },
    { call: ["startLiveVoice", "c1", { prepare: true }] },
    { call: ["startLiveVoice", "c1", { handle: "nope" }] },
    { call: ["endLiveVoice", "nothing"] },
  ] }),
  base({ name: "skills: picked for a computer", using: using("h1"), steps: [
    { call: ["skills.upload", { hostId: "h1", filename: "a.md", data: "x" }] },
    { call: ["skills.upload", { hostId: "local", filename: "a.md", data: "x" }] },
    { call: ["pickSkillUpload"], note: "dialog of the computer in use" },
  ] }),
  base({ name: "skills: this computer", local: { pickSkillUpload: { filename: "a.md", data: "x" }, pickMemoryImportZip: { path: "z" } }, steps: [
    { call: ["skills.upload", { hostId: "local", filename: "a.md", data: "x" }] },
    { call: ["skills.upload", { hostId: "h1", filename: "a.md", data: "x" }] },
    { call: ["pickSkillUpload"] },
    { call: ["pickMemoryImportZip", "bot1"] },
  ] }),
  base({ name: "skills: unified", unified: true, settingsHost: "h1", steps: [{ call: ["skills.upload", { hostId: "h1", filename: "a.md", data: "x" }] }, { call: ["skills.upload", { hostId: "h2", filename: "a.md", data: "x" }] }, { call: ["skills.upload", { hostId: "local", filename: "a.md", data: "x" }] }] }),
  base({ name: "memory import", using: null, unified: true, steps: [
    { call: ["botMemoryImportParse", "~h1~bot", { hostId: "h1", text: "t" }] },
    { call: ["botMemoryImportParse", "~h1~bot", { hostId: "h2", text: "t" }] },
    { call: ["botMemoryImportParse", "bot", { hostId: "local", text: "t" }] },
    { call: ["botMemoryImportParse", "bot", { hostId: "h1", text: "t" }] },
    { call: ["botMemoryImportParse", "bot", "plain"] },
  ] }),
  base({ name: "memory import: another computer", using: using("h1"), steps: [{ call: ["botMemoryImportParse", "bot", { hostId: "h1", text: "t" }] }, { call: ["botMemoryImportParse", "bot", { hostId: "local", text: "t" }] }] }),
  base({ name: "a call that is none of its business", steps: [{ call: ["chooseFiles"] }, { call: ["getBots"] }] }),
];

function run(c) {
  const log = [];
  const state = { using: c.using, unified: c.unified, selection: c.selection, still: Object.fromEntries(Object.entries(c.hosts).map(([id, h]) => [id, h.still])) };
  const answerOf = (table, name) => (name in table ? JSON.parse(JSON.stringify(table[name])) : { ok: name });
  const bound = (id) => ({
    name: c.hosts[id]?.name ?? id,
    capabilities: c.hosts[id]?.caps ?? [],
    still: () => state.still[id] !== false,
    call: async (name, args) => { log.push(["bound", id, name, args]); return answerOf(c.remote, name); },
    onChange: () => () => {},
    chat: () => null,
    follow: () => {},
    liveProvider: () => null,
    hostId: id,
  });
  const remote = {
    inUse: () => state.using,
    isUnified: () => state.unified,
    get selection() { return state.selection; },
    bind: () => { if (!state.using) throw new Error("No computer in use."); return bound(state.using.id); },
    bindHost: (id) => bound(id),
    call: async (name, args) => { log.push(["using", state.using?.id, name, args]); return answerOf(c.remote, name); },
    callHost: async (id, name, args) => { log.push(["host", id, name, args]); return answerOf(c.remote, name); },
  };
  const host = {
    window: { peerToPeer: (on) => log.push(["peerToPeer", on]), send: (channel, message) => log.push(["send", channel, message]) },
    dialogs: { open: async () => null, save: async () => null },
    paths: { documents: () => "/docs" },
    pdf: async () => new Uint8Array(),
    fetch: async () => { throw new Error("no network"); },
  };
  const local = async (name, args) => { log.push(["local", name, args]); return answerOf(c.local, name); };
  const window = remoteWindow({ remote, host, local });
  const results = [];
  return (async () => {
    for (const step of c.steps) {
      if (step.set?.selection !== undefined) state.selection = step.set.selection;
      for (const [id, still] of Object.entries(step.set?.still ?? {})) state.still[id] = still;
      const [name, ...args] = step.call;
      const before = log.length;
      try {
        const r = await window.call(name, args, c.settingsHost);
        results.push({ handled: r.handled, value: r.handled ? (r.value === undefined ? null : r.value) : null, log: log.slice(before) });
      } catch (error) {
        results.push({ error: String(error.message), log: log.slice(before) });
      }
    }
    return results;
  })();
}

const out = [];
for (const c of cases) out.push({ ...c, results: await run(c) });
const file = join(dirname(fileURLToPath(import.meta.url)), "golden", "here.json");
writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(`${out.length} cases, ${out.reduce((n, c) => n + c.steps.length, 0)} steps`);

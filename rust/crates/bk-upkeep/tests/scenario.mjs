// Runs the steps of tests/scenarios/<name>.json on the real JavaScript upkeep: a real Workspace, a scripted model, the passes of the host.
// What happened after each step is written to golden/scenario-<name>.json: the prompt the model got, what the pass answered, the files of the
// bot's memory folder, the voice digest requests and the ledger. The Rust test (tests/scenarios.rs) seeds the same chats and files and compares
// step by step. Run: node tests/scenario.mjs dream memory
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..", "..", "..", "..", "desktop");
const load = (path) => import(pathToFileURL(join(desktop, path)).href);
const { Workspace } = await load("test/starter.mjs");
const { fakeClient } = await load("test/fake-copilot.mjs");
const { continuityTextHash } = await load("desktop/continuity-guard.mjs");
const { createDreamUpkeepPass } = await load("desktop/dreaming.mjs");
const { createConsolidateUpkeepPass, createBankCurateUpkeepPass } = await load("desktop/upkeep-memory.mjs");
const { createPeopleUpkeepPass, createDomainsUpkeepPass } = await load("desktop/upkeep-people.mjs");
const { createIdeasRetireUpkeepPass, createFeedTasteUpkeepPass } = await load("desktop/feed-upkeep.mjs");
const { readLedger, undoPromote } = await load("desktop/upkeep-staging.mjs");
const { Upkeep } = await load("desktop/upkeep.mjs");

for (const name of process.argv.slice(2)) {
const scenario = JSON.parse(readFileSync(join(here, "scenarios", `${name}.json`), "utf8"));
// Nothing sets the host id in the real host, so it is empty there (and in Rust).
const hostId = "";
const dir = join(mkdtempSync(join(tmpdir(), "bk-dream-")), "data");
const ws = new Workspace(dir, fakeClient().client, () => {});
ws.hostId = hostId;
ws.state.settings.timezones.home = "UTC";
// The pass wants a model before it asks; the scripted answer replaces the session.
ws.state.settings.upkeepModel = { id: "scripted-model", provider: "scripted" };
ws.peopleOf = (chatId) => {
  const chat = ws.state.chats.find((c) => c.id === chatId);
  return { createdBy: chat?.createdBy ?? "owner", invited: Array.isArray(chat?.members) ? chat.members.filter((m) => m !== "owner") : [] };
};
ws.hillClimber.schedule = () => {};
ws.hillClimber.runRetro = async () => {};
let clock = scenario.start;
ws.upkeep.close();
ws.upkeep = new Upkeep(ws, { noAutoTick: true, now: () => clock, isOnBattery: () => false, quietDebounceMs: 30, quietMinSpacingMs: 0 });
for (const make of [createDreamUpkeepPass, createConsolidateUpkeepPass, createBankCurateUpkeepPass, createPeopleUpkeepPass, createDomainsUpkeepPass, createIdeasRetireUpkeepPass, createFeedTasteUpkeepPass]) ws.upkeep.registerPass(make(ws));
const voice = [];
ws.voiceContext.schedule = (botId) => voice.push(botId);

const seedChat = (chat) => {
  const made = { botId: "pip", title: "Chat", createdBy: "owner", ...chat.extra, id: chat.id, messages: chat.messages, time: chat.messages.at(-1)?.time ?? 0 };
  ws.state.chats.push(made);
  for (const m of chat.messages) if (m.runId) ws.state.runs.push({ id: m.runId, chatId: chat.id, botId: "pip", status: "Done", time: m.time });
};
const text = (t) => (t.hash ? continuityTextHash(t.hash, hostId) : t);
const seedFiles = (files) => {
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    const content = Array.isArray(body) ? body.map((row) => JSON.stringify({ ...row, textHash: row.erase ? continuityTextHash(row.erase, hostId) : row.textHash, erase: undefined })).join("\n") + "\n" : body;
    writeFileSync(full, content);
  }
};

const walk = (root) => {
  const out = {};
  const visit = (at) => {
    for (const name of readdirSync(at).sort()) {
      const full = join(at, name);
      if (statSync(full).isDirectory()) visit(full);
      else out[relative(dir, full).replace(/prm_[a-z0-9]+_[0-9a-f]{8}/g, "prm_ID")] = readFileSync(full, "utf8");
    }
  };
  try { visit(root); } catch { /* not there */ }
  return out;
};
const normal = (value) => JSON.parse(JSON.stringify(value, (k, v) => (typeof v === "number" ? (v > 1e12 && Math.abs(v - clock) > 86_400_000 * 3 ? "TIME" : v) : typeof v === "string" ? v.replace(/(upkeep|undo|run|promote)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "$1-ID").replace(/prm_[a-z0-9]+_[0-9a-f]{8}/g, "prm_ID").replace(/\b([a-z]{3,8}_)01[MN][0-9A-Z]{23}\b/g, "$1ULID").replace(/\b(\d{13})\b/g, (m) => (Math.abs(Number(m) - clock) < 86_400_000 * 3 ? m : "TIME")) : v)));
const ledgerOf = () => normal(["pip", "owner"].flatMap((scope) => readLedger(ws, scope, { limit: 50 })).map(({ runId, promoteId, ...row }) => ({ ...row, targets: row.targets?.map((t) => ({ ...t, baseHash: t.baseHash && "HASH", newHash: t.newHash && "HASH" })), ...(row.status === "undone" && { at: 0 }), runId: runId ? "ID" : runId, promoteId: promoteId ? "ID" : promoteId })));

const steps = [];
const ids = [];
for (const step of scenario.steps) {
  clock = step.now ?? clock;
  if (step.chats) step.chats.forEach(seedChat);
  if (step.files) seedFiles(step.files);
  if (step.board) ws.state.board = [...(ws.state.board ?? []), ...step.board];
  let prompt = null;
  let instructions = null;
  if (step.reply !== undefined) {
    ws.upkeep.runPassModel = async (_ctx, opts) => {
      prompt = opts.prompt;
      instructions = opts.instructions;
      return { text: typeof step.reply === "string" ? step.reply : JSON.stringify(step.reply), apiCost: 0 };
    };
  }
  voice.length = 0;
  let result;
  if (step.undo !== undefined) {
    const target = ids[step.undo];
    result = await undoPromote(ws, { scope: "pip", promoteId: target, hostKey: hostId, now: clock });
  } else {
    result = await ws.upkeep.runPass(step.pass ?? "dream", { botId: "pip", trigger: step.trigger ?? "nightly", force: Boolean(step.force) });
    ids.push(result.promoteId);
  }
  steps.push({
    name: step.name,
    result: normal({ ok: result?.ok, status: result?.status, skipped: result?.skipped, summary: result?.summary, reason: result?.reason, rejected: result?.rejected }),
    prompt: normal(prompt),
    instructions,
    voice: [...voice],
    board: normal(ws.state.board ?? []),
    // The ledger is compared as rows: its raw lines carry random ids.
    files: normal(Object.fromEntries(Object.entries(walk(join(dir, "memory"))).filter(([path]) => !path.endsWith("upkeep.jsonl")))),
    ledger: ledgerOf(),
  });
}
ws.upkeep.close();
mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden", `scenario-${name}.json`), JSON.stringify(steps));
console.log(name, steps.length);
}

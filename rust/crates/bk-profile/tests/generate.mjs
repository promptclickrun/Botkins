// Writes tests/golden/*.json: what the real JavaScript modules answer, for the Rust tests to match.
//   node tests/generate.mjs
// The profile manager is run through the scenarios of scenarios.mjs with fakes for the profile service, this computer's
// Link and the paired computers; the login lookups and the public profile are run on their own.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileManager, publicProfile } from "../../../../desktop/desktop/profile.mjs";
import { LoginLookups } from "../../../../desktop/desktop/headless/login-lookups.mjs";
import { scenarios } from "./scenarios.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

// A fake's answer: a value, a throw, or a list used in turn.
function take(holder, key) {
  let answer = holder?.[key];
  if (answer && typeof answer === "object" && Array.isArray(answer.seq)) answer = answer.seq.length > 1 ? answer.seq.shift() : answer.seq[0];
  if (answer && typeof answer === "object" && answer.throw) {
    const error = new Error(answer.throw.message);
    if (answer.throw.status !== undefined) error.status = answer.throw.status;
    throw error;
  }
  return clone(answer);
}

const wrap = (text) => "sealed:" + Buffer.from(text).toString("base64");
const unwrap = (value) => (typeof value === "string" && value.startsWith("sealed:") ? Buffer.from(value.slice(7), "base64").toString() : null);

const defaults = {
  start: { id: "attempt_1", verifier: "verifier-1", code: "123456" },
  finish: null,
  home: { profile: { id: "profile-1" }, hosts: [], devices: [], pending: [] },
  proof: "ticket-1",
};

function world(scenario) {
  const calls = [];
  const cfg = clone(scenario);
  const api = {};
  for (const name of ["start", "finish", "home", "update", "deleteAccount", "approve", "revoke", "putHost", "removeHost", "proof"]) {
    api[name] = async (...args) => {
      calls.push([name, ...args]);
      await tick();
      const answer = take(cfg.api, name);
      return answer === undefined ? clone(defaults[name] ?? {}) : answer;
    };
  }
  const L = cfg.local;
  const descriptor = () => ({ serverId: L.status.serverId, serverKey: L.status.serverKey ?? L.storeKey, name: L.status.name, hosts: clone(L.hosts) });
  const link = L === null ? undefined : {
    status: () => clone(L.status),
    hosts: () => clone(L.hosts),
    store: { data: { keys: { publicKey: { toString: () => L.storeKey } } } },
    setEnabled: async (on) => {
      calls.push(["setEnabled", on]);
      await tick();
      take(L, "setEnabled");
      L.status.enabled = on;
      L.status.listening = on;
    },
    bindOwnerProfile: async (ticket) => {
      calls.push(["bindOwnerProfile", ticket]);
      await tick();
      return take(L, "bind") ?? descriptor();
    },
    unbindOwnerProfile: async (id) => {
      calls.push(["unbindOwnerProfile", id]);
      await tick();
      return take(L, "unbind") ?? {};
    },
  };
  const R = cfg.remote;
  const remote = R === null ? undefined : {
    list: () => R.ids.map((id) => ({ id })),
    profileDescriptor: (id) => {
      if (!R.descriptors[id]) throw new Error("That computer is no longer paired.");
      return clone(R.descriptors[id]);
    },
    bindProfile: async (id, ticket) => {
      calls.push(["bindProfile", id, ticket]);
      await tick();
      return take(R.bind, id) ?? clone(R.descriptors[id]);
    },
    dropProfileBound: () => { calls.push(["dropProfileBound"]); return 0; },
    transport: () => "transport",
    adoptPairing: (pairing, options) => {
      calls.push(["adoptPairing", pairing, options]);
      return { id: pairing.serverId, name: options.name, ...(options.member && { member: true }) };
    },
  };
  const lib = {
    profileApi: api,
    profileConnect: async (transport, host, device, issue) => {
      calls.push(["connect", host, device]);
      await tick();
      const ticket = await issue("pubkey-1");
      calls.push(["ticket", ticket]);
      take(R, "connect");
      return { serverId: host.serverId, serverKey: host.serverKey, deviceId: "dev-9", secretKey: "secret-9", hosts: host.hosts, name: host.name };
    },
  };
  return { cfg, calls, lib, link, remote };
}

async function run(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-profile-golden-"));
  const file = join(dir, "profile.json");
  try {
    const w = world(scenario);
    let protect = w.cfg.protect;
    if (w.cfg.initial !== undefined) {
      const text = w.cfg.initial === "SAVED" ? wrap(JSON.stringify(w.cfg.saved)) : w.cfg.initial;
      writeFileSync(file, w.cfg.initial === "SAVED" ? JSON.stringify({ protected: text }) + "\n" : text);
    }
    const open = () => new ProfileManager({
      file,
      protect: protect ? { wrap, unwrap } : null,
      lib: w.lib,
      local: w.link,
      remote: w.remote,
      workspace: () => w.cfg.workspace,
      device: w.cfg.device,
      changed: () => w.calls.push(["changed"]),
      log: (line) => w.calls.push(["log", line]),
    });
    let manager = open();
    const existing = () => ({ existing: w.cfg.existing });
    const doCall = async (step) => {
      const args = step.args ?? [];
      switch (step.call) {
        case "status": return manager.status(args[0] ?? {});
        case "token": return manager.token();
        case "pendingUrl": return manager.pendingUrl();
        case "refresh": return manager.refresh(args[0] ?? undefined);
        case "ensureLocalHost": return manager.ensureLocalHost(args[0] ?? undefined);
        case "noteLocalLinkSetting": return manager.noteLocalLinkSetting(args[0]);
        case "file": {
          const kept = JSON.parse(readFileSync(file, "utf8"));
          return { kept: kept.protected !== undefined ? { protected: unwrap(kept.protected) } : kept };
        }
        case "reopen": {
          if (step.protect !== undefined) protect = step.protect;
          manager = open();
          return null;
        }
        case "set": {
          let holder = w.cfg;
          for (const key of step.path.slice(0, -1)) holder = holder[key];
          holder[step.path.at(-1)] = step.value;
          return null;
        }
        default: return manager[step.call](...args);
      }
    };
    const one = async (step) => {
      try {
        const result = await doCall(step);
        return { result: result === undefined ? null : result };
      } catch (error) {
        return { error: String(error?.message ?? error) };
      }
    };
    const out = [];
    for (const step of scenario.steps) {
      const answer = step.call === "parallel" ? { results: await Promise.all(step.steps.map(one)) } : await one(step);
      out.push({ ...answer, status: manager.status(existing()), calls: w.calls.splice(0) });
    }
    // Let what was started and not waited for end before the next scenario.
    await new Promise((resolve) => setTimeout(resolve, 20));
    out.push({ late: w.calls.splice(0) });
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const golden = { scenarios: [] };
for (const scenario of scenarios) golden.scenarios.push({ ...clone(scenario), outcome: await run(scenario) });

// The public profile of a session.
const sessions = [
  null, undefined, 5, "text", [], {}, { profileId: "p" }, { id: "i" }, { profileId: "", id: "i" }, { profileId: null, id: "i" }, { profileId: "  p  ", name: "  Ada  " },
  { profileId: "p", name: "" }, { profileId: "p", name: 7 }, { profileId: "p", name: "n".repeat(130) }, { profileId: "p".repeat(200) },
  { profileId: "p", email: "a@b.c", avatar: "🦊", deviceId: "d", token: "secret" }, { profileId: "p", email: "e".repeat(300), avatar: "a".repeat(40), deviceId: "d".repeat(200) },
  { profileId: "p", email: "  ", avatar: " ", deviceId: 4 }, { profileId: "p", name: "😀".repeat(70), avatar: "😀".repeat(20) }, { profileId: 12 },
];
golden.sessions = sessions.map((session) => ({ session: session === undefined ? "undefined" : session, view: publicProfile(session) ?? null }));

// The login lookups.
async function lookups() {
  const out = [];
  const find = new LoginLookups();
  const norm = (list) => list.map((entry) => ({ ...entry, id: "#" }));
  const waiting = [];
  for (let i = 0; i < 8; i++) waiting.push(find.find("chat-" + i, i % 2 ? "https://site" + i + ".example" : { origin: i }).then((value) => ({ ok: value }), (error) => ({ error: error.message })));
  out.push({ step: "requests", requests: norm(find.requests()) });
  try { await find.find("chat-9", "https://nine.example"); out.push({ step: "ninth", ok: true }); } catch (error) { out.push({ step: "ninth", error: error.message }); }
  const ids = find.requests().map((request) => request.id);
  find.answer("nope", []);
  find.answer(ids[0], "not a list");
  out.push({ step: "after a wrong answer", count: find.requests().length });
  find.answer(ids[0], [{ id: "1", name: "Site", kind: "login", extra: "dropped", username: null, hasTotp: false, aliases: ["a"], secret: "x" }, null, "text", 5, { manager: "m", vaultId: "v", itemId: "i", fieldId: "f", copied: true, linked: false, website: "w", source: "s" }, { id: undefined }]);
  find.answer(ids[0], [{ id: "late" }]);
  find.answer(ids[1], []);
  for (let i = 2; i < ids.length; i++) find.answer(ids[i], [{ id: "x" + i }]);
  out.push({ step: "answers", answers: await Promise.all(waiting) });
  out.push({ step: "emptied", count: find.requests().length });
  // One that nobody answers.
  const slow = new LoginLookups();
  const started = Date.now();
  try { await slow.find("c", "o"); out.push({ step: "timeout", ok: true }); } catch (error) { out.push({ step: "timeout", error: error.message, waited: Math.round((Date.now() - started) / 1000) }); }
  out.push({ step: "after the timeout", count: slow.requests().length });
  return out;
}
// The lookups' own timers don't keep a process alive, so the wait for one that nobody answers needs a timer that does.
const keepAlive = setInterval(() => {}, 1000);
golden.lookups = await lookups();
clearInterval(keepAlive);

mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden", "profile.json"), JSON.stringify(golden) + "\n");
const count = golden.scenarios.reduce((sum, scenario) => sum + scenario.outcome.length - 1, 0);
console.log(`${golden.scenarios.length} scenarios, ${count} steps, ${golden.sessions.length} sessions, ${golden.lookups.length} lookup steps`);

// Writes the golden vectors of this crate from the real JavaScript `LinkHost` (mobile/link-host), with the `MockBackend` of its tests.
//
//   node tests/generate.mjs
//
// golden/script.json is a list of steps. This runs them on a LinkHost in a folder of its own (no socket, no relay, no network) and writes:
//   golden/answers.json   what each call answered (or refused with), and the saved link.json at the end, both with what the random and the
//                         clock make different put away (`plain` below; tests/golden.rs does the same to what the Rust host gives).
//   golden/link-plain.json, golden/link-wrapped.json   a link.json the JavaScript store wrote, without and with wrapped keys.
// Needs Node 24. Never touches the real app folders: it works in a temporary folder.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../../mobile/link-host/");
const { LinkHost } = await import(root + "index.mjs");
const { MockBackend } = await import(root + "mock-backend.mjs");
const { LinkStore } = await import(root + "store.mjs");

/** The fake keychain both sides use: `protect` wraps a text, `reveal` opens what it wrapped. */
export const protect = (text) => "fake-keychain:" + Buffer.from(String(text)).toString("base64");
export const reveal = (wrapped) => Buffer.from(String(wrapped).slice("fake-keychain:".length), "base64").toString();

/** What the random and the clock make different, as tests/golden.rs does it to the Rust host's answers. */
export function plain(value, known = []) {
  const codes = new Set();
  const collect = (item) => {
    if (Array.isArray(item)) item.forEach(collect);
    else if (item && typeof item === "object") {
      for (const [key, inner] of Object.entries(item)) {
        if (key === "code" && typeof inner === "string" && inner.length >= 8) codes.add(inner);
        else collect(inner);
      }
    }
  };
  collect(value);
  const seen = new Map();
  const name = (text) => {
    if (!seen.has(text)) seen.set(text, "<id:" + (seen.size + 1) + ">");
    return seen.get(text);
  };
  const ID = /\b[a-z]_[A-Za-z0-9]{8,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
  const text = (item) => {
    let out = item;
    for (const code of codes) out = out.split(code).join("<code>");
    for (const word of known) if (out.includes(word)) out = out.split(word).join(name(word));
    out = out.replace(/([#&?]k=)[A-Za-z0-9_-]{20,}/g, "$1<random>");
    return out.replace(ID, (found) => name(found));
  };
  const walk = (item, key) => {
    if (typeof item === "string") return ["serverId", "publicKey", "privateKey", "lookup", "salt", "presenceKey"].includes(key) ? "<random>" : text(item);
    if (typeof item === "number") return item >= 1e12 ? "<time>" : item;
    if (Array.isArray(item)) return item.map((inner) => walk(inner, key));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([inner, field]) => [text(inner), walk(field, inner)]));
    return item;
  };
  return walk(value, "");
}

if (process.argv[1] !== fileURLToPath(import.meta.url)) process.exit(0);

const script = JSON.parse(readFileSync(join(here, "golden/script.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "bk-linkhost-golden-"));
const link = new LinkHost({ dir, backend: new MockBackend({ speed: 0.01 }), relay: false, port: 0, peer: false, protect, reveal });
const devices = {};
const members = {};
const saved = {};
const known = [];

const lookup = (path) => {
  const [head, ...rest] = path.split(".");
  let value = head === "dev" ? devices[rest.shift()] : saved[head];
  for (const step of rest) value = value?.[step];
  return value;
};
const fill = (item) => {
  if (Array.isArray(item)) return item.map(fill);
  if (item && typeof item === "object") {
    if (typeof item.$ === "string") return lookup(item.$);
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, fill(inner)]));
  }
  return item;
};

const answers = [];
for (const step of script) {
  if (step.op === "name") {
    link.setName(step.value);
    answers.push(null);
  } else if (step.op === "member") {
    const team = structuredClone(link.store.data.team);
    team.members.push({ id: step.id, name: step.name, groupId: fill(step.group), createdAt: Date.now() });
    link.setTeam(team);
    members[step.as] = step.id;
    answers.push(null);
  } else if (step.op === "device") {
    const device = link.store.addDevice({ name: step.name, platform: step.platform, publicKey: Buffer.alloc(32, step.key), person: step.person, memberId: step.member ? members[step.member] : undefined });
    if (step.admin) link.store.setAdmin(device.id, true);
    devices[step.as] = device.id;
    known.push(device.id);
    answers.push({ ok: device.id === undefined ? null : "<device>" });
  } else if (step.op === "call") {
    const session = { deviceId: step.who === "owner" ? undefined : devices[step.who] };
    let outcome;
    try {
      const value = await link.dispatchChecked(session, { m: step.m, a: fill(step.a ?? []) });
      outcome = { ok: value === undefined ? null : value };
      if (step.save) saved[step.save] = value;
    } catch (error) {
      outcome = { err: error?.message ?? String(error) };
    }
    // The one call that answers before it acts (`setImmediate`): let it.
    if (step.m === "link.unpair") await new Promise((resolve) => setImmediate(resolve));
    answers.push(outcome);
  } else throw new Error("unknown step " + step.op);
}

const body = JSON.parse(readFileSync(join(dir, "link.json"), "utf8"));
const final = { ...body, devices: body.devices.map(({ publicKey, ...device }) => device) };
delete final.privateKey;
writeFileSync(join(here, "golden/answers.json"), JSON.stringify({ answers: plain(answers, known), store: plain(final, known) }) + "\n");
await link.close?.();

// A link.json the JavaScript store wrote, without and with wrapped keys: the Rust store opens both.
for (const [file, keys] of [["link-plain.json", {}], ["link-wrapped.json", { protect, reveal }]]) {
  const folder = mkdtempSync(join(tmpdir(), "bk-linkhost-store-"));
  const store = new LinkStore(folder, keys);
  store.addDevice({ name: "Phone", platform: "ios", publicKey: Buffer.alloc(32, 9), person: "Colt" });
  store.addDevice({ name: "Sam's phone", platform: "android", publicKey: Buffer.alloc(32, 8), memberId: "m_sam0000001" });
  store.setName?.("Studio");
  store.save();
  copyFileSync(join(folder, "link.json"), join(here, "golden", file));
  rmSync(folder, { recursive: true, force: true });
}
rmSync(dir, { recursive: true, force: true });
process.exit(0);

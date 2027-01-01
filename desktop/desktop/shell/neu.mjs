// Local UI only. No Link method, provider key, network request or user-supplied program.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile, readdir, mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const base = ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"];
// Approved CPU release 63e0677, mirrored in bk-tinyasr/src/neu-assets.json. Optional data
// (encoder and dictionary) needs the independently trusted manifest.
const baseHashes = [
  "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
  "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
];
const encoder = "neutts-voice-encoder-q8_0.gguf";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const check = value => { if (!value) throw new Error("Local synthetic voice unavailable."); };
const clean = (text, max) => {
  check(typeof text === "string" && text.length <= max && text.trim() && !text.includes("\0"));
  return text.replace(/\s+/g, " ").trim();
};
async function limited(path, max) {
  const info = await stat(path);
  check(info.isFile() && info.size > 0 && info.size <= max);
  return readFile(path);
}

// The user supplies the digest of the official release's SHA256SUMS, separately
// from the folder. Never execute a file or load native extensions from that folder.
export async function importModel(source, root, digest, pins = baseHashes) {
  const manifest = await limited(join(source, "SHA256SUMS"), 128000);
  check(hash(manifest) === digest.toLowerCase());
  const sums = new Map();
  for (const line of manifest.toString().split(/\r?\n/)) {
    const hit = /^([a-f0-9]{64})\s+\*?([\w.\/-]+)$/.exec(line);
    if (!hit) continue;
    const name = hit[2].replace(/^\.\//, "");
    check(!sums.has(name));
    sums.set(name, hit[1]);
  }
  check(base.every((file, i) => sums.get(file) === pins[i]));
  const names = [...base];
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES"]) {
    if (sums.has(file) && existsSync(join(source, file))) names.push(file);
  }
  if (existsSync(join(source, encoder))) names.push(encoder);
  if (existsSync(join(source, "japanese"))) {
    check(sums.has("japanese/sys.dic"));
    for (const name of sums.keys()) if (/^japanese\/(?:COPY|COPYING|LICENSE|[\w-]+\.(?:dic|bin|def|csv|txt|md|ini|rc))$/.test(name)) names.push(name);
  }
  check(names.length < 64);
  const staging = await mkdtemp(join(root, "import-"));
  try {
    let size = 0;
    await mkdir(join(staging, "japanese"));
    for (const name of names) {
      const data = await limited(join(source, name), 128 << 20);
      size += data.length;
      check(size <= 260 << 20 && hash(data) === sums.get(name));
      await writeFile(join(staging, name), data, { mode: 0o600 });
    }
    await writeFile(join(staging, "verified.json"), JSON.stringify(names.map(name => [name, sums.get(name)])));
    const old = join(root, "previous");
    const current = join(root, "model");
    await rm(old, { recursive: true, force: true });
    if (existsSync(current)) await rename(current, old);
    try { await rename(staging, current); }
    catch (error) { if (existsSync(old)) await rename(old, current); throw error; }
    await rm(old, { recursive: true, force: true });
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export function neuService({ bin, root, dialog, safeStorage }) {
  const exe = join(bin, process.platform === "win32" ? "botkins-neutts.exe" : "botkins-neutts");
  const model = join(root, "model");
  const vault = join(root, "voices");
  const available = () => existsSync(exe) && existsSync(join(bin, "voices", "voices.json"));
  const protectedStorage = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== "basic_text";
  const voicePath = id => {
    check(/^[a-f0-9-]{36}$/.test(id));
    return join(vault, id);
  };
  const load = async id => {
    check(protectedStorage());
    return JSON.parse(safeStorage.decryptString(await limited(voicePath(id), 4 << 20)));
  };
  const save = async (id, voice) => {
    check(protectedStorage());
    const data = safeStorage.encryptString(JSON.stringify(voice));
    await writeFile(join(vault, "pending"), data, { mode: 0o600 });
    await rename(join(vault, "pending"), voicePath(id));
  };
  let active, draft, installing = false;
  let prepared, initialized;
  async function initialize() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(vault, { recursive: true, mode: 0o700 });
    for (const file of await readdir(root)) {
      if (/^(session|import)-[a-zA-Z0-9]{6}$/.test(file)) await rm(join(root, file), { recursive: true, force: true });
    }
    await rm(join(vault, "pending"), { force: true });
  }
  const finish = async () => {
    const job = active;
    active = undefined;
    job?.child.kill();
    if (job) {
      clearTimeout(job.timer);
      await rm(job.tmp, { recursive: true, force: true });
    }
  };
  const invalidate = () => { prepared = undefined; draft = undefined; void finish(); };
  return async function request(sender, data) {
    const { op, id } = data;
    if (op === "status") {
      if (!available()) return { available: false };
      await (initialized ??= initialize());
      const voices = [];
      if (protectedStorage()) for (const key of (await readdir(vault)).filter(v => /^[a-f0-9-]{36}$/.test(v)).slice(0, 50)) {
        const { language, name } = await load(key);
        voices.push({ id: key, language, name });
      }
      const has = name => existsSync(join(model, name));
      const ready = ["verified.json", ...base].every(has);
      const japanese = ["char.bin", "matrix.bin", "sys.dic", "unk.dic", "left-id.def", "right-id.def", "pos-id.def", "rewrite.def", "COPYING"]
        .every(name => has("japanese/" + name));
      return { available: true, ready, japanese, canCreate: protectedStorage(), clone: has(encoder), voices };
    }
    check(available());
    if (op === "stop") {
      if (active?.id === id && active.sender === sender) await finish();
      return;
    }
    if (op === "next") {
      const job = active;
      check(job?.id === id && job.sender === sender && !job.reading);
      job.reading = true;
      try {
        const result = await job.iterator.next();
        if (!result.done) return result.value;
        check(await job.end && active === job);
        if (job.preview && draft && active === job) draft.previewed = true;
        await finish();
        return null;
      } catch (error) {
        if (active === job) await finish();
        throw error;
      } finally { job.reading = false; }
    }
    if (op === "discard") { draft = undefined; return; }
    check(!active && !installing);
    if (op === "import") {
      installing = true;
      try {
        const selection = await dialog.showOpenDialog({ properties: ["openDirectory"], title: "Choose your licensed NeuTTS Mini 1 folder" });
        if (!selection.canceled) {
          prepared = undefined;
          await importModel(selection.filePaths[0], root, data.digest);
        }
      } finally { installing = false; }
      return;
    }
    if (op === "removeModel") {
      prepared = draft = undefined;
      return rm(model, { recursive: true, force: true });
    }
    if (op === "delete") return rm(voicePath(id));
    if (op === "rename") return save(id, { ...await load(id), name: clean(data.name, 64) });
    if (op === "save") {
      check(draft?.previewed && data.consent === true && (await readdir(vault)).length < 50);
      const key = randomUUID();
      await save(key, { ...draft, name: clean(data.name, 64) });
      draft = undefined;
      return key;
    }
    check(["create", "speak"].includes(op) && typeof id === "string");
    if (prepared !== sender) {
      sender.once("destroyed", invalidate);
      sender.once("did-start-navigation", invalidate);
      prepared = sender;
    }
    const tmp = await mkdtemp(join(root, "session-"));
    try {
      let path = join(tmp, "voice.mtv");
      let voice;
      if (op === "create") {
        draft = undefined;
        check(existsSync(join(model, encoder)) && protectedStorage() && data.consent === true && data.pcm instanceof Uint8Array && data.pcm.length >= 64000 && data.pcm.length <= 640000 && data.pcm.length % 2 === 0);
        check(/^[a-z]{2}$/.test(data.language));
        voice = { transcript: clean(data.transcript, 800), language: data.language };
      } else if (data.voice.startsWith("preset:")) {
        const key = data.voice.slice(7);
        check(/^[a-z]+$/.test(key));
        const catalog = JSON.parse(await readFile(join(bin, "voices", "voices.json"), "utf8"));
        check(Object.hasOwn(catalog, key));
        voice = catalog[key];
        path = join(bin, "voices", key + ".mtv");
      } else {
        voice = data.voice === "draft" ? draft : await load(data.voice);
        check(voice?.representation);
        await writeFile(path, Buffer.from(voice.representation, "base64"), { mode: 0o600 });
      }
      const payload = op === "create" ? data.pcm : clean(data.text, 320) + "\n";
      check(!active);
      const child = spawn(exe, [path, join(bin, "neutts-data")], { cwd: model, env: { ...process.env, NEUTTS_TELEMETRY: "0" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      const end = new Promise(resolve => {
        child.once("error", () => resolve(false));
        child.once("close", code => resolve(code === 0));
      });
      const job = active = { id, child, tmp, sender, end, preview: data.voice === "draft", iterator: child.stdout[Symbol.asyncIterator]() };
      job.timer = setTimeout(() => { if (active === job) void finish(); }, 90000);
      child.stdin.on("error", () => {});
      child.stdin.write([op, voice.language, voice.transcript, ""].join("\n"));
      child.stdin.end(payload);
      if (op === "create") {
        check(await end && active === job);
        const representation = (await limited(path, 1 << 20)).toString("base64");
        check(active === job);
        draft = { ...voice, representation };
        await finish();
      }
    } catch {
      if (active?.id === id && active.sender === sender) await finish();
      await rm(tmp, { recursive: true, force: true });
      throw new Error("Couldn’t use that local voice.");
    }
  };
}

// Runs the steps of one scenario on the JavaScript host and keeps what happened (see ../generate.mjs).
import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "../../../../../desktop/test/starter.mjs";
import { fakeClient } from "../../../../../desktop/test/fake-copilot.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const bundled = join(repo, "desktop/desktop/skills");
const ROOTS = ["skills", ".agent-skills", ".agent-learned-skills", ".agent-catalog-skills"];

/** "@@repeat:<unit>:<times>" stands for the unit written that many times. */
const expand = (value) =>
  typeof value === "string"
    ? value.startsWith("@@repeat:")
      ? (([, unit, times, rest]) => unit.repeat(Number(times)) + (rest ?? ""))(/^@@repeat:([^|]*):(\d+)(?:\|(.*))?$/s.exec(value))
      : value
    : Array.isArray(value)
      ? value.map(expand)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]))
        : value;

export async function runScenario(scenario) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "botkins-skills-gen-")));
  const dataDir = join(base, "data");
  const ext = join(base, "ext");
  mkdirSync(ext);
  // (The names that are made at random: eight characters between dots, before new, old and tmp.)
  const places = (text) => text.replaceAll(base, "@root").replaceAll(bundled, "@bundled").replace(/\.[0-9a-f]{8}\.(new|old|tmp)\b/g, ".<r>.$1").replace(/\.(import|install)-[A-Za-z0-9]{6}\b/g, ".$1-<r>");
  const withPaths = (value) =>
    typeof value === "string"
      ? value.replace(/^@ext/, ext).replace(/^@data/, dataDir)
      : Array.isArray(value)
        ? value.map(withPaths)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withPaths(item)]))
          : value;
  const ids = new Map();
  // What a text keeps of the temporary folder and of the ids made at random: the same in every run, and in both languages.
  const clean = (value) => {
    if (value === undefined) return null;
    const text = places(JSON.stringify(value)).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!ids.has(id)) ids.set(id, "<id" + ids.size + ">");
      return ids.get(id);
    });
    return JSON.parse(text);
  };
  const ws = new Workspace(dataDir, fakeClient().client, () => {});
  ws.integrations.reachable = () => scenario.reachable !== false;
  const made = new Map();

  const decode = (value) => {
    if (Array.isArray(value)) return value.map(decode);
    if (value && typeof value === "object") {
      if ("$bot" in value) return ws.bot(value.$bot);
      if ("$new" in value) {
        const bot = structuredClone(value.$new);
        made.set(bot.id, bot);
        return bot;
      }
      if ("$measure" in value) return value.$measure;
      if ("$set" in value) return new Set(value.$set.map(decode));
      if ("$files" in value) return new Map(Object.entries(value.$files).map(([path, text]) => [path, Buffer.from(text)]));
      if ("$folder" in value) return ws.state.skills.folders.concat(ws.state.skills.plugins).find((f) => f.path === value.$folder)?.id ?? "<none>";
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
    }
    return value;
  };

  /** The files below the skill folders and the folder of outside files: name → { type, mode, content }. */
  const files = () => {
    const out = {};
    const walk = (path, name) => {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return;
      const mode = (info.mode & 0o777).toString(8);
      if (info.isSymbolicLink()) out[name] = { t: "l", to: places(readlinkSync(path)) };
      else if (info.isDirectory()) {
        out[name] = { t: "d", m: mode };
        for (const entry of readdirSync(path).sort()) walk(join(path, entry), name + "/" + entry);
      } else {
        let bytes;
        try {
          bytes = readFileSync(path);
        } catch {
          out[name] = { t: "f", m: mode, c: "<unreadable>" };
          return;
        }
        const text = bytes.toString("utf8");
        out[name] = { t: "f", m: mode, c: bytes.length <= 500 && !text.includes("\ufffd") ? places(text) : bytes.length + ":" + createHash("sha256").update(bytes).digest("hex").slice(0, 16) };
      }
    };
    for (const root of ROOTS) walk(join(dataDir, root), "data/" + root);
    walk(ext, "ext");
    return out;
  };
  const state = () =>
    clean({
      skills: ws.state.skills,
      newBotOff: ws.state.newBotOff,
      bots: ws.state.bots.map((b) => ({ id: b.id, skillsOff: b.skillsOff, mcpOff: b.mcpOff, mcpExposure: b.mcpExposure, learnedSkills: b.learnedSkills, catalogSkills: b.catalogSkills, bundle: b.bundle, sources: b.sources })),
      servers: ws.state.mcpServers.map((s) => [s.name, s.type]),
    });

  let before = {};
  let lastState = null;
  const steps = [];
  const fullSteps = [];
  for (const raw of scenario.steps) {
    const s = withPaths(expand(raw));
    if (s.fs) {
      if (s.fs === "write") {
        mkdirSync(dirname(s.path), { recursive: true });
        writeFileSync(s.path, s.text, s.mode !== undefined ? { mode: s.mode } : undefined);
        if (s.mode !== undefined) chmodSync(s.path, s.mode);
      } else if (s.fs === "mkdir") mkdirSync(s.path, { recursive: true, ...(s.mode && { mode: s.mode }) });
      else if (s.fs === "link") {
        mkdirSync(dirname(s.path), { recursive: true });
        rmSync(s.path, { recursive: true, force: true });
        symlinkSync(s.target, s.path);
      } else if (s.fs === "rm") rmSync(s.path, { recursive: true, force: true });
      else if (s.fs === "chmod") {
        try {
          chmodSync(s.path, s.mode);
        } catch {}
      }
      steps.push(raw);
      continue;
    }
    if (s.setBot) {
      const bot = ws.bot(s.setBot);
      for (const [key, value] of Object.entries(s.fields)) if (value === null) delete bot[key]; else bot[key] = value;
      ws.save();
      steps.push(raw);
      continue;
    }
    if (s.adopt) {
      ws.state.bots.push(made.get(s.adopt));
      ws.save();
      steps.push(raw);
      continue;
    }
    if (s.setState) {
      for (const [key, value] of Object.entries(s.setState)) if (value === null) delete ws.state[key]; else ws.state[key] = value;
      ws.save();
      steps.push(raw);
      continue;
    }
    // A call.
    let result;
    try {
      const args = decode(s.args ?? []);
      // (A copy of a bot copies its marketplace skills in `duplicateBot` of agents.mjs, not in `Integrations`.)
      const answer =
        s.call === "copyBotCatalog"
          ? cpSync(ws.integrations.botCatalogDirectory(args[0]), ws.integrations.botCatalogDirectory(args[1]), { recursive: true, filter: (path) => !lstatSync(path).isSymbolicLink() })
          : await ws.integrations[s.call](...args);
      result = { ok: s.quiet ? null : clean(answer ?? null) };
      if (s.show) result.made = clean([...made.values()]);
    } catch (error) {
      result = { error: places(String(error?.message ?? error)).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>") };
    }
    const after = files();
    const set = {};
    for (const [name, entry] of Object.entries(after)) if (JSON.stringify(entry) !== JSON.stringify(before[name])) set[name] = entry;
    const gone = Object.keys(before).filter((name) => !(name in after));
    before = after;
    const now = JSON.stringify(state());
    const kept = { ...raw, result, files: { set, gone }, ...(now !== lastState && { state: JSON.parse(now) }) };
    lastState = now;
    fullSteps.push(kept);
    // A long answer is kept as its length and the hash of its text.
    const text = JSON.stringify(result);
    steps.push({ ...kept, result: text.length > 3000 ? { len: text.length, sha: createHash("sha256").update(text).digest("hex") } : result });
  }
  rmSync(base, { recursive: true, force: true });
  return { steps, full: fullSteps };
}

// Helpers of the golden generators: the real JavaScript modules, a ZIP builder, and where the answers are written.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { crc32, deflateRawSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
export const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(pathToFileURL(join(host, name)).href);

/** `memory-import.mjs` with its private helpers exported too, loaded from a copy so the original stays as it is. */
export async function internals() {
  const source = readFileSync(join(host, "memory-import.mjs"), "utf8").replace(/from "\.\/([^"]+)"/g, (_, name) => `from "${pathToFileURL(join(host, name)).href}"`);
  const names = [
    "classifyConnectorTool",
    "hasDateWindowParam",
    "buildConnectorCallArgs",
    "canSatisfyRequiredConnectorArgs",
    "isPolicyAllowed",
    "parseItemTimestampMs",
    "extractConnectorError",
    "filterConnectorPayload",
    "safeUploadName",
    "decodeBase64Chunk",
    "normalizeCandidateGroupAndKind",
    "cleanPersonMeta",
  ];
  const dir = mkdtempSync(join(tmpdir(), "bk-import-internals-"));
  const file = join(dir, "memory-import-internals.mjs");
  writeFileSync(file, `${source}\nexport { ${names.join(", ")} };\n`);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What a call answered: its value, or the sentence of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: JSON.parse(JSON.stringify(call() ?? null)) };
  } catch (error) {
    out = { err: String(error?.message ?? error) };
  }
  list.push({ f, a: args, ...out });
}

/** A workspace of JSON, as the guard reads it. */
export function world() {
  const state = { chats: [], runs: [], bots: [], settings: {} };
  return { dir: "/nowhere", state, bot: () => null, chatPeople: () => ({ createdBy: "owner", invited: [] }), active: new Map() };
}

export function save(name, cases) {
  mkdirSync(join(here, "golden"), { recursive: true });
  const text = JSON.stringify(cases);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, cases.length, "cases", text.length, "bytes");
}

/**
 * A standard ZIP with raw file names, Unix modes, DOS attributes, general purpose flags (as encryption), and deflate, so that the
 * hostile archives are exact. The same builder as `desktop/test/continuity-8-import.test.mjs`.
 */
export function buildZip(entries, { commentLength = 0, count = entries.length } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const spec of entries) {
    const nameBuf = Buffer.isBuffer(spec.name) ? spec.name : Buffer.from(spec.name, "utf8");
    const rawData = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data ?? "", "utf8");
    const method = spec.method ?? (spec.deflate ? 8 : 0);
    const compData = spec.deflate ? deflateRawSync(rawData) : rawData;
    const crc = crc32(rawData) >>> 0;
    const flags = spec.flags ?? 0x800;
    const versionMadeBy = spec.versionMadeBy ?? ((3 << 8) | 20);
    const externalAttr = spec.externalAttr !== undefined ? spec.externalAttr >>> 0 : ((spec.unixMode ?? 0o100644) << 16) >>> 0;
    const declaredUncompressed = spec.declaredUncompressed ?? rawData.length;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(declaredUncompressed, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compData);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(versionMadeBy, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compData.length, 20);
    cdh.writeUInt32LE(declaredUncompressed, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(externalAttr, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentLength, 20);
  return Buffer.concat([...localParts, central, eocd, Buffer.alloc(commentLength)]);
}

export function tree(dir, only = (name) => /\.(md|jsonl|json)$/.test(name)) {
  const out = {};
  const walk = (folder) => {
    let names = [];
    try {
      names = readdirSync(folder).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (only(name)) out[path.slice(dir.length + 1).split(sep).join("/")] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** Which of these texts `Date.parse` reads in this computer's time: the ones that come out differently in two zones. */
export function localDependent(texts) {
  const script = `const t = JSON.parse(process.argv[1]); console.log(JSON.stringify(t.map((s) => Date.parse(s))));`;
  const run = (TZ) => JSON.parse(execFileSync(process.execPath, ["-e", script, JSON.stringify(texts)], { env: { TZ }, encoding: "utf8" }));
  const [a, b] = [run("UTC"), run("Asia/Kolkata")];
  return new Set(texts.filter((_, at) => !Object.is(a[at], b[at])));
}

export const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

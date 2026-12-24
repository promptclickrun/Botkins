// Archives and what the skill importer makes of them. Each archive is kept either as a recipe (a list
// of files, written by each language's own zip writer) or as bytes crafted from a recipe by changing
// the central directory, the way a broken or hostile archive would differ.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { crc32 } from "node:zlib";
import { desk, expandDeep, mod, runAsync, shrink, write } from "./lib.mjs";
import { createRequire } from "node:module";

const yauzl = createRequire(join(desk, "x.mjs"))("yauzl");

const { zip } = await mod("zip.mjs");
const imports = await mod("link/skill-import.mjs");

const when = new Date(2024, 4, 17, 13, 45, 30);
/** The files of a recipe: "@@repeat:" texts written out, { each: { path with {i}, data, count } } as many files, { base64 } as bytes. */
const materialize = (files) =>
  expandDeep(files)
    .flatMap((file) => (file.each ? Array.from({ length: file.each.count }, (_, i) => ({ path: file.each.path.replaceAll("{i}", i), data: file.each.data })) : [file]))
    .map((file) => ({ ...file, data: file.data?.base64 !== undefined ? Buffer.from(file.data.base64, "base64") : file.data }));
const build = (files) => zip(materialize(files).map((file) => ({ ...file, time: when })));
const FILE = (extra = {}) => ({ path: "SKILL.md", data: "---\nname: Demo\ndescription: A demo\n---\nDo it.\n", ...extra });

// ---- craft archives
const parse = (buffer) => {
  const eocd = buffer.length - 22;
  const count = buffer.readUInt16LE(eocd + 10);
  const offset = buffer.readUInt32LE(eocd + 16);
  let at = offset;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const head = Buffer.from(buffer.subarray(at, at + 46));
    const n = head.readUInt16LE(28), m = head.readUInt16LE(30), k = head.readUInt16LE(32);
    entries.push({ head, name: Buffer.from(buffer.subarray(at + 46, at + 46 + n)), extra: Buffer.from(buffer.subarray(at + 46 + n, at + 46 + n + m)), comment: Buffer.from(buffer.subarray(at + 46 + n + m, at + 46 + n + m + k)) });
    at += 46 + n + m + k;
  }
  return { body: Buffer.from(buffer.subarray(0, offset)), entries };
};
const assemble = ({ body, entries }, { comment = Buffer.alloc(0), zip64 = false, count = entries.length, disk = 0, offset = body.length, sig64 = 0x06064b50, disk64 = 0 } = {}) => {
  const central = Buffer.concat(
    entries.map((e) => {
      const head = Buffer.from(e.head);
      head.writeUInt16LE(e.name.length, 28);
      head.writeUInt16LE(e.extra.length, 30);
      head.writeUInt16LE(e.comment.length, 32);
      return Buffer.concat([head, e.name, e.extra, e.comment]);
    }),
  );
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(disk, 4);
  eocd.writeUInt16LE(zip64 ? 0xffff : count, 8);
  eocd.writeUInt16LE(zip64 ? 0xffff : count, 10);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : central.length, 12);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  const parts = [body, central];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(sig64, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeUInt32LE(disk64, 16);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(BigInt(central.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(body.length + central.length), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(record, locator);
  }
  parts.push(eocd, comment);
  return Buffer.concat(parts);
};
const craft = (files, change, options) => {
  const parsed = parse(build(files));
  change?.(parsed);
  return assemble(parsed, typeof options === "function" ? options(parsed) : options);
};
const attrs = (value) => (e) => e.head.writeUInt32LE(value >>> 0, 38);
const setName = (text) => (e) => (e.name = Buffer.from(text));
const big = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const field = (id, data) => Buffer.concat([Buffer.from([id & 255, id >> 8, data.length & 255, data.length >> 8]), data]);
const compressible = "A".repeat(400);
const A = (names) => names.map((path) => ({ path, data: compressible }));
const raw = [];
const add = (name, buffer, args = {}) => raw.push({ name, b64: buffer.toString("base64"), ...args });
const one = [FILE()];
const two = [FILE({ path: "alpha/SKILL.md" }), FILE({ path: "beta/SKILL.md" })];

add("empty buffer", Buffer.alloc(0));
add("text", Buffer.from("hello, this is not a zip file at all"));
add("tiny", Buffer.from("PK\u0005\u0006"));
add("only an end record", assemble({ body: Buffer.alloc(0), entries: [] }));
add("end record with a comment", assemble({ body: Buffer.alloc(0), entries: [] }, { comment: Buffer.from("made by hand") }));
add("truncated", build(one).subarray(0, build(one).length - 10));
add("extra bytes at the end", Buffer.concat([build(one), Buffer.from("xx")]));
add("comment of the wrong length", craft(one, null, { comment: Buffer.from("abc") }).subarray(0, -1));
add("multi-disk", craft(one, null, { disk: 1 }));
add("central signature", craft(one, (z) => z.entries[0].head.writeUInt32LE(0x12345678, 0)));
add("strong encryption", craft(one, (z) => z.entries[0].head.writeUInt16LE(0x40, 8)));
add("encrypted", craft(one, (z) => z.entries[0].head.writeUInt16LE(0x801, 8)));
add("encrypted, stored", craft([{ path: "SKILL.md", data: "ab" }], (z) => z.entries[0].head.writeUInt16LE(0x801, 8)));
add("unknown method", craft(one, (z) => z.entries[0].head.writeUInt16LE(12, 10)));
add("method 0 on deflated data", craft(one, (z) => z.entries[0].head.writeUInt16LE(0, 10)));
add("stored size mismatch", craft([{ path: "SKILL.md", data: "ab" }], (z) => z.entries[0].head.writeUInt32LE(3, 20)));
add("stored size mismatch, encrypted", craft([{ path: "SKILL.md", data: "ab" }], (z) => z.entries[0].head.writeUInt16LE(0x1, 8)));
add("local signature", (() => { const b = build(one); b.writeUInt32LE(0xdeadbeef, 0); return b; })());
add("data past the end", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(1_000_000, 20)));
add("local offset past the end", craft(one, (z) => z.entries[0].head.writeUInt32LE(5_000_000, 42)));
add("crc", craft(one, (z) => z.entries[0].head.writeUInt32LE(0x1234, 16)));
add("declared size too small", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(5, 24)));
add("declared size too big", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(5000, 24)));
add("declared size far too small", craft([{ path: "SKILL.md", data: "@@repeat:abcdefgh:30000" }], (z) => z.entries[0].head.writeUInt32LE(70000, 24)));
add("declared size zero", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(0, 24)));
add("broken deflate data", (() => { const b = build(A(["SKILL.md"])); b[34 + 8 + 2] ^= 0xff; b[34 + 8 + 3] ^= 0xa5; return b; })());
add("short deflate data", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(z.entries[0].head.readUInt32LE(20) - 3, 20)));
add("deflate data of nothing", craft(A(["SKILL.md"]), (z) => z.entries[0].head.writeUInt32LE(0, 20)));
add("more entries than there are", craft(one, null, { count: 3 }));
add("fewer entries than there are", craft(two, null, { count: 1 }));
add("central directory offset", craft(one, null, { offset: 3 }));
add("central directory offset past the end", craft(one, null, { offset: 99999 }));
for (const name of ["a\\b", "/ab", "C:x", "../x", "a/../b", "a/./b", "a/b.", "a /b", "con", "COM1/x", "lpt9.txt", "a:b", "a<b", 'a"b', "a|b", "a?b", "a*b", "a\u0001b", "a//b", "a/", ".", "..", "AUX.md", "aux", "prn.x", "nul", "com0", "x/NUL", "xx\u00e9", "\u00e9a/b", "c:", "d:\\x", "dir/"]) {
  const padded = Buffer.from(expandDeep(name));
  add("name " + JSON.stringify(name), craft([{ path: "x".repeat(Math.max(1, padded.length)), data: compressible }, FILE({ path: "y/SKILL.md" })], (z) => (z.entries[0].name = padded)));
}
add("duplicate", craft([{ path: "aa/SKILL.md", data: "a" }, { path: "bb/SKILL.md", data: "b" }], (z) => (z.entries[1].name = Buffer.from("aa/SKILL.md"))));
add("duplicate of the root", craft([FILE(), { path: "SKILL.mx", data: "b" }], (z) => (z.entries[1].name = Buffer.from("SKILL.md"))));
add("symbolic link", craft([FILE(), { path: "link", data: "SKILL.md" }], (z) => attrs(0o120777 << 16)(z.entries[1])));
add("directory type on a file", craft([FILE(), { path: "d", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o040755 << 16) >>> 0, 38)));
add("file type on a directory", craft([FILE(), { path: "d/", data: "" }], null));
add("directory entry", craft([FILE(), { path: "d/", data: "" }], (z) => z.entries[1].head.writeUInt32LE((0o040755 << 16) >>> 0, 38)));
add("directory entry without a type", craft([FILE(), { path: "d/", data: "" }], (z) => z.entries[1].head.writeUInt32LE(0, 38)));
add("character device", craft([FILE(), { path: "dev", data: "" }], (z) => z.entries[1].head.writeUInt32LE((0o020666 << 16) >>> 0, 38)));
add("dos volume label", craft([FILE(), { path: "vol", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o100644 << 16 | 0x08) >>> 0, 38)));
add("dos device flag", craft([FILE(), { path: "vol", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o100644 << 16 | 0x40) >>> 0, 38)));
add("reparse point", craft([FILE(), { path: "vol", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o100644 << 16 | 0x400) >>> 0, 38)));
add("dos archive flag", craft([FILE(), { path: "vol", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o100644 << 16 | 0x20) >>> 0, 38)));
add("no mode at all", craft([FILE(), { path: "plain.txt", data: "x" }], (z) => z.entries.forEach(attrs(0))));
add("executable files", craft([FILE(), { path: "run.sh", data: "#!/bin/sh\necho hi\n" }, { path: "tool", data: "x" }], (z) => { attrs(0o100755 << 16)(z.entries[1]); z.entries[2].head.writeUInt32LE((0o100710 << 16) >>> 0, 38); }));
add("setuid file", craft([FILE(), { path: "run.sh", data: "x" }], (z) => z.entries[1].head.writeUInt32LE((0o104755 << 16) >>> 0, 38)));
add("names without the utf-8 flag", craft([{ path: "caf\u00e9/SKILL.md", data: "---\nname: Cafe\n---\nx" }, { path: "caf\u00e9/\u2603.txt", data: "snow" }], (z) => z.entries.forEach((e) => e.head.writeUInt16LE(e.head.readUInt16LE(8) & ~0x800, 8))));
add("names with the utf-8 flag", craft([{ path: "caf\u00e9/SKILL.md", data: "---\nname: Cafe\n---\nx" }, { path: "caf\u00e9/\u2603.txt", data: "snow" }], null));
add("invalid utf-8 name", craft([{ path: "abc/SKILL.md", data: "x" }], (z) => (z.entries[0].name = Buffer.concat([Buffer.from("a"), Buffer.from([0xff, 0xfe]), Buffer.from("/SKILL.md")]))));
const unicodePath = (utf8, good = true) => {
  const data = Buffer.alloc(5 + Buffer.byteLength(utf8));
  data.writeUInt8(1, 0);
  return (e) => {
    data.writeUInt32LE(good ? crc32(e.name) : 1, 1);
    data.write(utf8, 5);
    e.extra = field(0x7075, data);
  };
};
add("unicode path field", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => unicodePath("nice/SKILL.md")(z.entries[0])));
add("unicode path field with a wrong checksum", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => unicodePath("nice/SKILL.md", false)(z.entries[0])));
add("unicode path field, not utf-8 names", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => { unicodePath("n\u00efce/SKILL.md")(z.entries[0]); z.entries[0].head.writeUInt16LE(0, 8); }));
add("unicode path field, too short", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => (z.entries[0].extra = field(0x7075, Buffer.from([1, 2, 3])))));
add("unicode path field, version 2", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => { unicodePath("nice/SKILL.md")(z.entries[0]); z.entries[0].extra[4] = 2; }));
add("unicode path field with a bad name", craft([{ path: "plain/SKILL.md", data: "x" }], (z) => unicodePath("../x")(z.entries[0])));
add("extra field too long", craft(one, (z) => (z.entries[0].extra = Buffer.from([0x99, 0x99, 0xff, 0x00, 1, 2]))));
add("extra field fragment", craft(one, (z) => (z.entries[0].extra = Buffer.from([1, 2, 3]))));
add("extra fields of other kinds", craft(one, (z) => (z.entries[0].extra = Buffer.concat([field(0x5455, Buffer.from([1, 0, 0, 0, 0])), field(0x7875, Buffer.from([1, 4, 1, 0, 0, 0, 4, 1, 0, 0, 0]))]))));
add("entry comment", craft(one, (z) => (z.entries[0].comment = Buffer.from("a comment"))));
const sizes64 = (e, size, packed) => {
  e.head.writeUInt32LE(0xffffffff, 24);
  e.head.writeUInt32LE(0xffffffff, 20);
  e.extra = field(1, Buffer.concat([big(size), big(packed)]));
};
add("zip64 sizes", craft(one, (z) => { const e = z.entries[0]; sizes64(e, e.head.readUInt32LE(24), e.head.readUInt32LE(20)); }));
add("zip64 sizes, stored", craft([{ path: "SKILL.md", data: "ab" }], (z) => sizes64(z.entries[0], 2, 2)));
add("zip64 sizes, one missing", craft(one, (z) => { const e = z.entries[0]; e.head.writeUInt32LE(0xffffffff, 24); e.head.writeUInt32LE(0xffffffff, 20); e.extra = field(1, big(e.head.readUInt32LE(24))); }));
add("zip64 uncompressed size missing", craft(one, (z) => { const e = z.entries[0]; e.head.writeUInt32LE(0xffffffff, 24); e.extra = field(1, Buffer.from([1, 2])); }));
add("zip64 offset missing", craft(one, (z) => { const e = z.entries[0]; e.head.writeUInt32LE(0xffffffff, 42); e.extra = field(1, Buffer.alloc(0)); }));
add("zip64 offset", craft(one, (z) => { const e = z.entries[0]; e.head.writeUInt32LE(0xffffffff, 42); e.extra = field(1, big(0)); }));
add("zip64 offset huge", craft(one, (z) => { const e = z.entries[0]; e.head.writeUInt32LE(0xffffffff, 42); e.extra = field(1, big(2n ** 40n)); }));
add("zip64 sizes huge", craft(one, (z) => sizes64(z.entries[0], 2 ** 40, 2 ** 40 + 1)));
add("zip64 sizes beyond double", craft(one, (z) => sizes64(z.entries[0], 2n ** 62n, 2n ** 63n + 1n)));
add("zip64 archive", craft(one, null, { zip64: true }));
add("zip64 archive, two skills", craft(two, null, { zip64: true }));
add("zip64 bad record", craft(one, null, { zip64: true, sig64: 1 }));
add("zip64 other disk", craft(one, null, { zip64: true, disk64: 2 }));
add("zip64 record past the end", (() => { const b = craft(one, null, { zip64: true }); b.writeBigUInt64LE(9999999n, b.length - 22 - 20 + 8); return b; })());
add("zip64 archive, more entries", craft(one, null, { zip64: true, count: 600 }));
add("an entry count of 513 with fewer entries", craft(one, null, { count: 513 }));

// ---- recipes
const recipes = [
  ["one skill", [FILE()]],
  ["a folder", [FILE({ path: "my-skill/SKILL.md" }), { path: "my-skill/scripts/run.sh", data: "#!/bin/sh\n" }, { path: "my-skill/notes/a.txt", data: "notes" }]],
  ["two skills", two],
  ["a skill within a skill", [FILE(), FILE({ path: "sub/SKILL.md" }), { path: "sub/more.txt", data: "x" }]],
  ["a pack with an inner skill", [FILE({ path: "pack/SKILL.md" }), FILE({ path: "pack/inner/SKILL.md" }), FILE({ path: "other/SKILL.md" })]],
  ["no skill", [{ path: "readme.txt", data: "hello" }]],
  ["a skill not in a folder of its own", [{ path: "a/b/SKILL.md", data: "x" }, { path: "a/b/c/d.txt", data: "y" }]],
  ["twenty-four skills", [{ each: { path: "s{i}/SKILL.md", data: FILE().data, count: 24 } }]],
  ["twenty-five skills", [{ each: { path: "s{i}/SKILL.md", data: FILE().data, count: 25 } }]],
  ["a name from the header", [{ path: "---/SKILL.md", data: "---\nname: Fancy Name\n---\nx" }]],
  ["no name at all", [{ path: "---/SKILL.md", data: "no header" }]],
  ["a name from the header at the root", [{ path: "SKILL.md", data: "---\nname: Header Name\n---\nx" }]],
  ["a root skill without a name", [{ path: "SKILL.md", data: "no header" }]],
  ["a folder with unusual letters", [{ path: "Caf\u00e9 Au Lait!/SKILL.md", data: "x" }]],
  ["a long folder name", [{ path: "@@repeat:x:80|/SKILL.md", data: "x" }]],
  ["two folders with one name", [{ path: "a/Same/SKILL.md", data: "x" }, { path: "b/same/SKILL.md", data: "y" }]],
  ["a binary file", [FILE(), { path: "data.bin", data: Buffer.from([0, 1, 2, 255, 254, 253, 0, 0]) }]],
  ["an empty file", [FILE(), { path: "empty.txt", data: "" }]],
  ["a skill file in lower case", [{ path: "skill.md", data: "x" }]],
  ["unsafe: a reserved name", [FILE(), { path: "aux/x.txt", data: "x" }]],
  ["unsafe: a dot at the end", [FILE(), { path: "x./y.txt", data: "x" }]],
  ["unsafe: a space at the end", [FILE(), { path: "x /y.txt", data: "x" }]],
  ["unsafe: a colon", [FILE(), { path: "x:y.txt", data: "x" }]],
  ["unsafe: an empty part", [FILE(), { path: "x//y.txt", data: "x" }]],
  ["unsafe: a long path", [FILE(), { path: "@@repeat:a/:300|x", data: "x" }]],
  ["unsafe: nul in names", [FILE(), { path: "nul", data: "x" }]],
  ["a name that only looks reserved", [FILE(), { path: "console.txt", data: "x" }, { path: "com10", data: "x" }, { path: "comx", data: "y" }]],
  ["a deep folder", [FILE(), { path: "a/b/c/d/e/f/g/h/i.txt", data: "deep" }]],
  ["a hidden file", [FILE(), { path: ".hidden", data: "h" }, { path: ".git/config", data: "g" }]],
  ["more than the staged limit through nesting", [{ path: "a/SKILL.md", data: "x" }, { path: "a/b/SKILL.md", data: "y" }, { each: { path: "a/b/f{i}", data: "z", count: 300 } }]],
  ["exactly the staged limit", [FILE(), { each: { path: "f{i}", data: "z", count: 511 } }]],
  ["many entries", [{ each: { path: "f{i}", data: "x", count: 513 } }]],
  ["a large file", [FILE(), { path: "big.bin", data: "@@repeat:0:8388608" }]],
  ["two large files", [FILE(), { path: "a.bin", data: "@@repeat:0:7340032" }, { path: "b.bin", data: "@@repeat:1:7340032" }]],
  ["exactly the unpacked limit", [{ path: "SKILL.md", data: "@@repeat:0:12582912" }]],
  ["just over the unpacked limit", [{ path: "SKILL.md", data: "@@repeat:0:12582913" }]],
  ["the limit through two skills", [{ path: "a/SKILL.md", data: "@@repeat:0:6291456" }, { path: "b/SKILL.md", data: "@@repeat:1:6291457" }]],
  ["the staged limit through nesting", [{ path: "a/SKILL.md", data: "x" }, { path: "a/b/SKILL.md", data: "y" }, { path: "a/b/big", data: "@@repeat:0:7340032" }]],
];

// ---- what the importer does
const stage = (folders) => dirname(dirname(folders[0]));
const tree = (folder) => {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = statSync(path);
      if (info.isDirectory()) walk(path);
      else {
        const data = readFileSync(path);
        out.push({ path: relative(folder, path).split("\\").join("/"), x: (info.mode & 0o111) !== 0, ...(data.length > 300 ? { n: data.length, sha: createHash("sha256").update(data).digest("hex") } : { data: data.toString("base64") }) });
      }
    }
  };
  walk(folder);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
};
const hold = {
  importSkillFolders(folders, replace, enable, standalone, bots) {
    const root = stage(folders);
    const at = (folder) => relative(root, folder).split("\\").join("/");
    return { folders: folders.map((folder) => ({ at: at(folder), files: tree(folder) })), replace, enable, standalone: [...standalone].map(at).sort(), bots: bots === undefined ? null : bots };
  },
};
const upload = async (args) => {
  const result = await runAsync(() => imports.uploadSkill(hold, args));
  return result.ok === undefined ? result : { ok: shrink(result.ok) };
};
const b64 = (buffer) => buffer.toString("base64");
const md = "---\nname: Plain Skill\ndescription: Just text\n---\nDo it.\n";

const archives = [];
for (const [name, files] of recipes) archives.push({ name, files: files.map((f) => ({ ...f, data: Buffer.isBuffer(f.data) ? { base64: b64(f.data) } : f.data })) });
add("a long name", craft([{ path: "@@repeat:x:1001", data: compressible }], null));
add("a name of exactly a thousand", craft([{ path: "@@repeat:x:1000", data: compressible }], null));
for (const item of raw) archives.push(item);
const args = [];
const argsFor = (item) => item.b64 ?? b64(build(item.files));
const results = [];
for (const item of archives) results.push({ ...item, out: await upload({ filename: "bundle.zip", data: argsFor(item) }) });

// the same archives with other names, replacements and bots
const some = archives.filter((item) => ["one skill", "a folder", "two skills", "a name from the header at the root", "a root skill without a name", "a skill within a skill", "a pack with an inner skill"].includes(item.name));
const named = [];
for (const item of some)
  for (const filename of ["My Skill.zip", "---.zip", "UPPER.ZIP", "a.b.zip", ".zip", "x.Zip"])
    named.push({ name: item.name, filename, out: await upload({ filename, data: argsFor(item), replace: ["old-one"], bots: ["b1", "b2"] }) });

const uploads = [];
const send = async (what, value) => uploads.push({ what, args: value, out: await upload(expandDeep(value)) });
const mdData = b64(Buffer.from(md));
for (const filename of ["skill.md", "My Skill.md", "UPPER.MD", "a.b.md", ".md", "..md", "x.mD", "notes.txt", "a/b.md", "a\\b.md", "dir/", "", " .md", "x .md", "x.md ", "con.md", "aux", "x.zip.md", "md", ".zip.md", "a:b.md", "..", ".", "@@repeat:x:1000|.md", "@@repeat:x:997|.md", "ünï.md", "\u0001.md"]) await send("filename " + JSON.stringify(filename), { filename, data: mdData });
for (const filename of [undefined, null, 5, ["a.md"], {}]) await send("filename " + JSON.stringify(filename), { filename, data: mdData });
for (const data of [undefined, null, 5, "", "!!!", "aGk", "aGk=", "aGk==", "a GVsbG8=", "aGVsbG8=\n", "aGVs-G8=", "aGVs_G8=", "====", "aGVsbG8", "YQ==", "YR==", "@@repeat:x:4194304", "@@repeat:x:4194305", "@@repeat:A:4194304", "@@repeat:QUJD:1048576", ["x"]]) await send("data " + JSON.stringify(data), { filename: "x.md", data });
for (const replace of [undefined, null, [], ["a", "b"], "a", [1], ["a", 1], Array.from({ length: 24 }, (_, i) => "s" + i), Array.from({ length: 25 }, (_, i) => "s" + i), {}, [[]]]) await send("replace " + JSON.stringify(replace)?.slice(0, 60), { filename: "x.md", data: mdData, replace });
for (const bots of [undefined, null, "all", ["b1"], 5, [], { a: 1 }]) await send("bots " + JSON.stringify(bots), { filename: "x.md", data: mdData, bots });
for (const source of ["no header", "---\nname: Header\n---\nx", "---\nname: \n---\n", "", "\ufeff---\nname: Bom\n---\nx", "caf\u00e9", "---\nname: ---\n---\n", "x\u0000y"]) for (const filename of ["x.md", "---.md", "a.b.md", ".md"]) await send("markdown " + JSON.stringify(source) + " as " + filename, { filename, data: b64(Buffer.from(source)) });
for (const value of [undefined, null, 5, "x", [], {}, { data: mdData }, { filename: "x.md" }]) await send("whole " + JSON.stringify(value), value);

write("skill-import", { archives: results, named, uploads }, "zipping");

// ---- what the writer and the reader say about the same files, and the writer's refusals
const files = [
  [FILE({ path: "a.txt", data: "hello hello hello hello hello hello hello hello" }), { path: "b/c.bin", data: Buffer.from([1, 2, 3, 250]) }, { path: "d.txt", data: "" }, { path: "\u00e9/\u2603.txt", data: "snow \ud83d\ude00" }],
  [{ path: "\\x\\y.txt", data: "backslashes" }, { path: "/lead/slashes.txt", data: "leading" }, { path: "///three.txt", data: "three" }],
  [{ path: "a", data: "1" }, { path: "a", data: "2" }],
  [{ path: "a/../b", data: "1" }],
  [{ path: "..", data: "1" }],
  [{ path: "", data: "1" }],
  [{ path: "/", data: "1" }],
  [{ path: "a/./b", data: "1" }],
  [{ path: "a\\..\\b", data: "1" }],
  [{ path: "a/", data: "" }],
  [{ path: "@@repeat:x:70000", data: "1" }],
  Array.from({ length: 3 }, (_, i) => ({ path: "f" + i, data: "@@repeat:abc:" + 100 * (i + 1) })),
  [{ path: "t", data: "x", time: new Date(1975, 0, 1, 0, 0, 0) }],
  [{ path: "t", data: "x", time: new Date(2099, 11, 31, 23, 59, 59) }],
  [{ path: "t", data: "@@repeat:q:300" }, { path: "u", data: "@@repeat:r:2" }],
];
const writing = [];
for (const list of files) {
  const input = list.map((f) => ({ time: when, ...f, data: Buffer.isBuffer(f.data) ? { base64: b64(f.data) } : f.data, time: ((t) => [t.getFullYear(), t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds()])(f.time ?? when) }));
  let out;
  try {
    const bytes = zip(list.map((f) => ({ time: when, ...f, path: expandDeep(f.path), data: typeof f.data === "string" ? expandDeep(f.data) : f.data })));
    const entries = [];
    // read back by the importer's own reader through yauzl
    const { fromBufferPromise } = yauzl;
    const archive = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
    for await (const entry of archive.eachEntry()) {
      const chunks = [];
      for await (const chunk of await archive.openReadStreamPromise(entry)) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      entries.push({ name: entry.fileName, size: entry.uncompressedSize, method: entry.compressionMethod, attrs: entry.externalFileAttributes, flags: entry.generalPurposeBitFlag, crc: entry.crc32, date: entry.lastModFileDate, time: entry.lastModFileTime, data: data.length > 300 ? { n: data.length, sha: createHash("sha256").update(data).digest("hex") } : { base64: b64(data) } });
    }
    archive.close();
    out = { ok: entries };
  } catch (error) {
    out = { error: String(error.message) };
  }
  writing.push({ files: input, out });
}
write("zip-writer", { cases: writing }, "zipping");

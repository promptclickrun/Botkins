// Archives, hostile ones first: what the real reader of memory-import-zip-worker.mjs makes of each.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { buildZip, mod, save } from "../lib.mjs";

const T = Date.parse("2026-11-12T10:00:00Z") / 1000;
const json = (value) => JSON.stringify(value);

const chatgptConversations = json([
  {
    title: "Austin work setup",
    create_time: T,
    mapping: {
      n1: { message: { author: { role: "user" }, create_time: T + 1, content: { parts: ["I live in Austin and work with Jordan Park on local-first developer tools."] } } },
      n2: { message: { author: { role: "assistant" }, create_time: T + 2, content: { parts: ["Nice."] } } },
      n3: { message: { author: { role: "user" }, create_time: T + 3, content: { parts: ["Remember that my sister Ann lives in Lisbon.", { text: "second part" }] } } },
    },
  },
  { title: "Empty", create_time: T - 5, mapping: {} },
  { title: "Project Atlas", create_time: T + 100, mapping: { n9: { message: { author: { role: "user" }, create_time: T + 101, content: { parts: ["Project Atlas offline sync design notes."] } } } } },
]);
const claudeConversations = json([
  { uuid: "c-1", name: "Rust workspace", created_at: "2026-11-12T10:00:00Z", chat_messages: [{ sender: "human", text: "Help me structure my Cargo workspace for Solar Grid." }, { sender: "assistant", text: "Sure." }] },
  { uuid: "c-2", name: "Second", created_at: "2026-11-13T10:00:00Z", chat_messages: [{ sender: "human", content: [{ type: "text", text: "Block content form." }] }] },
]);
const claudeFiles = [
  { name: "users.json", data: json([{ uuid: "u-1", full_name: "Sam Rivera" }]) },
  { name: "memories.json", data: json([{ conversations_memory: "Writes Rust services and prefers Neovim." }]) },
  { name: "projects.json", data: json([{ uuid: "p-1", name: "Solar Grid", description: "Home solar monitor", created_at: "2026-11-01T00:00:00Z", docs: [] }]) },
  { name: "conversations.json", deflate: true, data: claudeConversations },
];
const gemini = [
  { name: "Takeout/My Activity/Gemini Apps/MyActivity.json", deflate: true, data: json([{ header: "Gemini Apps", title: "Prompted Plan a weekend hiking route near Bend, Oregon", time: "2026-11-20T15:00:00.000Z" }, { header: "Search", title: "Prompted not gemini", time: "2026-11-20T15:00:00.000Z" }]) },
  { name: "Takeout/My Activity/Gemini Apps/MyActivity.html", data: "<html><body><div>Prompted Compare trail running shoes for wet gravel</div><div>Other &amp; &lt;b&gt;</div></body></html>" },
];

function nested(depth) {
  return Array.from({ length: depth }, () => "d").join("/");
}

/** A zip64 archive that says it has `count` entries and has none. */
function zip64Liar(count) {
  const eocd64 = Buffer.alloc(56);
  eocd64.writeUInt32LE(0x06064b50, 0);
  eocd64.writeBigUInt64LE(44n, 4);
  eocd64.writeUInt16LE(45, 12);
  eocd64.writeUInt16LE(45, 14);
  eocd64.writeBigUInt64LE(BigInt(count), 24);
  eocd64.writeBigUInt64LE(BigInt(count), 32);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(0n, 8);
  locator.writeUInt32LE(1, 16);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([eocd64, locator, eocd]);
}

export default async function () {
  const zip = await mod("memory-import-zip-worker.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bk-zips-"));
  const cases = [];
  const run = (name, bytes, { provider = "auto", limits = {}, loose = false } = {}) => {
    const path = join(dir, "case.zip");
    writeFileSync(path, bytes);
    const given = { zip: bytes.toString("base64"), provider, limits };
    return zip.parseZipArchive(path, { provider, limits }).then(
      (r) => cases.push({ f: name, a: [given], r: JSON.parse(JSON.stringify(r)) }),
      (error) => cases.push({ f: name, a: [given], err: String(error?.message ?? error), ...(loose ? { loose: true } : {}) }),
    );
  };

  // What is read
  await run("good chatgpt", buildZip([{ name: "user.json", data: json({ id: "u", chatgpt_plus_user: true }) }, { name: "memories.json", data: json(["Prefers dark mode.", "Has a dog named Rex."]) }, { name: "conversations.json", deflate: true, data: chatgptConversations }, { name: "images/photo.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]) }]));
  await run("good chatgpt wrapped", buildZip([{ name: "export/", data: "" }, { name: "export/conversations.json", deflate: true, data: chatgptConversations }, { name: "__MACOSX/export/._conversations.json", data: "x" }, { name: "export/.DS_Store", data: "x" }]));
  await run("good claude", buildZip(claudeFiles));
  await run("good claude asked as chatgpt", buildZip(claudeFiles), { provider: "chatgpt" });
  await run("good claude asked as gemini", buildZip(claudeFiles), { provider: "gemini" });
  await run("good gemini", buildZip(gemini));
  await run("good gemini asked", buildZip(gemini), { provider: "gemini" });
  await run("gemini html only", buildZip([gemini[1]]));
  await run("mixed takeout", buildZip([...gemini, { name: "Takeout/Drive/notes.md", data: "private" }, { name: "Takeout/My Activity/Search/MyActivity.json", data: "[]" }, { name: "Takeout/Mail/All mail.mbox", data: "From x" }]));
  await run("chatgpt and claude tie", buildZip([{ name: "conversations.json", data: chatgptConversations }, { name: "users.json", data: "[]" }, { name: "projects.json", data: "[]" }]));
  await run("nothing known", buildZip([{ name: "readme.txt", data: "hi" }, { name: "data.csv", data: "a,b" }]));
  await run("no entries", buildZip([]));
  await run("jsonl", buildZip([{ name: "conversations.jsonl", deflate: true, data: [json({ title: "One", create_time: T, mapping: { a: { message: { author: { role: "user" }, content: { parts: ["Line one fact."] } } } } }), "not json", "", json({ uuid: "c", name: "Two", chat_messages: [{ sender: "human", text: "Two says hi." }] })].join("\n") }, { name: "memories.jsonl", data: [json("Prefers tea."), json({ text: "Object memory." })].join("\n") }]));
  await run("jsonl binary", buildZip([{ name: "conversations.jsonl", data: Buffer.from([0, 1, 2, 3, 0x7b, 0x7d, 10]) }]));
  await run("jsonl long line", buildZip([{ name: "conversations.jsonl", deflate: true, data: Buffer.from("[" + "1,".repeat(2_100_000) + "1]") }]));
  await run("jsonl crlf and bom", buildZip([{ name: "memories.jsonl", data: "\ufeff" + [json("First."), json("Second.")].join("\r\n") + "\r\n" }]));
  await run("chat html fallback", buildZip([{ name: "chat.html", data: "<html><body><div>Hello there</div><script>var x=1</script><p>I like tea &amp; scones</p></body></html>" }]));
  await run("chat html ignored", buildZip([{ name: "chat.html", data: "<p>ignored</p>" }, { name: "conversations.json", data: chatgptConversations }]));
  await run("chat html ignored with jsonl", buildZip([{ name: "chat.html", data: "<p>ignored</p>" }, { name: "conversations.jsonl", data: json({ title: "t", create_time: T, mapping: {} }) }]));
  await run("bad json files", buildZip([{ name: "conversations.json", data: "{not json" }, { name: "memories.json", data: "[1,2" }]));
  await run("many segments", buildZip([{ name: "memories.json", deflate: true, data: json(Array.from({ length: 80 }, (_, i) => `Memory number ${i} about a thing.`)) }]), { limits: { maxBufferedSegments: 10 } });
  await run("normalized chars", buildZip([{ name: "memories.json", deflate: true, data: json(Array.from({ length: 80 }, (_, i) => `Memory number ${i} about a thing.`)) }]), { limits: { maxNormalizedChars: 400 } });
  await run("provider skips claude files", buildZip(claudeFiles), { provider: "claude" });
  await run("duplicate names", buildZip([{ name: "memories.json", data: json(["a"]) }, { name: "memories.json", data: json(["b"]) }]));
  await run("odd values", buildZip([{ name: "memories.json", data: json([null, 5, "", "   ", { x: 1 }, ["nested"], "ok one", "sk-live-abcdefghijklmnopqrstuvwx", "I take metformin"]) }, { name: "user.json", data: "null" }]));
  await run("conversation shapes", buildZip([{ name: "conversations.json", data: json([null, "s", {}, { mapping: null }, { mapping: { a: null, b: { message: null }, c: { message: { author: { role: "system" }, content: { parts: ["system text"] } } }, d: { message: { author: { role: "user" }, create_time: "bad", content: { parts: [null, 5, "ok"] } } } } }, { title: "T", create_time: 4e12, mapping: { e: { message: { author: { role: "user" }, create_time: 4e12, content: { text: "alt" } } } } }]) }]));

  // What is refused
  await run("slip dotdot", buildZip([{ name: "../escape.json", data: "{}" }]));
  await run("slip nested", buildZip([{ name: "a/../../escape.json", data: "{}" }]));
  await run("slip absolute", buildZip([{ name: "/etc/passwd", data: "root" }]));
  await run("slip drive", buildZip([{ name: "C:/Windows/win.ini", data: "x" }]));
  await run("slip backslash", buildZip([{ name: "a\\..\\evil.json", data: "{}" }]));
  await run("reserved name", buildZip([{ name: "folder/CON.txt", data: "x" }]));
  await run("control name", buildZip([{ name: "a\u0001b.json", data: "x" }]));
  await run("deep path", buildZip([{ name: nested(33) + "/x.json", data: "x" }]));
  await run("deep path ok", buildZip([{ name: nested(31) + "/memories.json", data: json(["deep"]) }]));
  await run("long path", buildZip([{ name: "x".repeat(600), data: "x" }]));
  await run("symlink", buildZip([{ name: "photo.png", data: "/etc/passwd", unixMode: 0o120777 }]));
  await run("fifo", buildZip([{ name: "pipe.txt", data: "", unixMode: 0o010644 }]));
  await run("device", buildZip([{ name: "dev", data: "", unixMode: 0o060644 }]));
  await run("dos volume", buildZip([{ name: "vol.txt", data: "x", versionMadeBy: 0, externalAttr: 0x08 }]));
  await run("ntfs reparse", buildZip([{ name: "link.txt", data: "x", versionMadeBy: 10 << 8, externalAttr: 0x400 }]));
  await run("encrypted", buildZip([{ name: "conversations.json", data: "[]", deflate: true, flags: 0x1 | 0x800 }]));
  await run("strong encryption", buildZip([{ name: "conversations.json", data: "[]", flags: 0x40 | 0x800 }]));
  await run("bad utf8 flagged", buildZip([{ name: Buffer.from([0x61, 0xff, 0x2e, 0x6a]), data: "x", flags: 0x800 }]));
  await run("latin1 name", buildZip([{ name: Buffer.from([0x6d, 0xe9, 0x6d, 0x6f, 0x69, 0x72, 0x65, 0x73, 0x2e, 0x6a, 0x73, 0x6f, 0x6e]), data: "x", flags: 0 }]));
  await run("bom name", buildZip([{ name: Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("memories.json")]), data: json(["bom named"]) }]));
  await run("utf8 name", buildZip([{ name: "日本/memories.json", data: json(["utf8 named"]) }, { name: "é.txt", data: "x" }]));
  await run("bomb ratio", buildZip([{ name: "conversations.json", data: Buffer.alloc(6 * 1024 * 1024, 0x41), deflate: true }]));
  await run("bomb ratio lowered", buildZip([{ name: "memories.json", data: json(["x ".repeat(40000)]), deflate: true }]), { limits: { bombRatioMinBytes: 1000, maxInflateRatio: 5 } });
  await run("entry too big", buildZip([{ name: "memories.json", data: json(["hello world ".repeat(5000)]), deflate: true }]), { limits: { maxEntryBytes: 16 * 1024 } });
  await run("total too big", buildZip([{ name: "memories.json", data: json(["a".repeat(3000)]) }, { name: "user.json", data: json({ x: "b".repeat(3000) }) }]), { limits: { maxTotalBytes: 4000 } });
  await run("too many entries", buildZip(Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.txt`, data: "ok" }))), { limits: { maxEntries: 10 } });
  await run("entries at the cap", buildZip(Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.txt`, data: "ok" }))), { limits: { maxEntries: 10 } });
  await run("many small entries", buildZip(Array.from({ length: 300 }, (_, i) => ({ name: `d${i % 7}/f${i}.txt`, data: "" }))));
  await run("entry count lies high", buildZip([{ name: "a.txt", data: "x" }, { name: "b.txt", data: "y" }], { count: 5 }));
  await run("entry count lies max", buildZip([{ name: "a.txt", data: "x" }], { count: 0xfffe }));
  await run("entry count lies low", buildZip([{ name: "a.txt", data: "x" }, { name: "memories.json", data: json(["hidden"]) }], { count: 1 }));
  await run("a million entries (zip64)", zip64Liar(1_000_000));
  await run("zip64 within the cap", zip64Liar(3));
  await run("stored size lies", buildZip([{ name: "memories.json", data: json(["abc"]), declaredUncompressed: 3 }]));
  await run("deflated size lies small", buildZip([{ name: "memories.json", deflate: true, data: json(["abc ".repeat(50)]), declaredUncompressed: 10 }]));
  await run("deflated size lies big", buildZip([{ name: "memories.json", deflate: true, data: json(["abc"]), declaredUncompressed: 100000 }]));
  await run("unsupported method", buildZip([{ name: "memories.json", data: json(["abc"]), method: 9 }]));
  await run("nested archive", buildZip([{ name: "inner.zip", data: buildZip([{ name: "memories.json", data: json(["inside"]) }]) }, { name: "memories.json", data: json(["outside"]) }]));
  await run("comment ok", buildZip([{ name: "memories.json", data: json(["with comment"]) }], { commentLength: 40 }));
  const longComment = buildZip([{ name: "memories.json", data: json(["x"]) }], { commentLength: 40 });
  await run("comment shorter than said", longComment.subarray(0, longComment.length - 30));
  await run("comment longer than said", Buffer.concat([buildZip([{ name: "memories.json", data: json(["x"]) }]), Buffer.alloc(30)]));
  await run("empty file", Buffer.alloc(0));
  await run("garbage", Buffer.from("this is not a zip archive at all, just text".repeat(4)));
  await run("tiny", Buffer.from("PK"));
  const good = buildZip([{ name: "memories.json", data: json(["abc"]) }]);
  await run("truncated", good.subarray(0, good.length - 10));
  await run("half", good.subarray(0, Math.floor(good.length / 2)));
  const corrupt = Buffer.from(good);
  corrupt.writeUInt32LE(0xdeadbeef, 0);
  await run("local header signature broken", corrupt);
  const crc = buildZip([{ name: "memories.json", data: json(["abc"]) }]);
  crc.writeUInt32LE(0, 14);
  await run("crc is not checked", crc);
  const broken = buildZip([{ name: "memories.json", data: Buffer.from("xx"), deflate: false, method: 8, declaredUncompressed: 2 }]);
  await run("deflate data broken", broken, { loose: true });
  const cut = buildZip([{ name: "memories.json", deflate: true, data: json(["abc ".repeat(200)]) }]);
  const cutAt = cut.indexOf(Buffer.from("memories.json")) + 13 + 8;
  const damaged = Buffer.concat([cut.subarray(0, cutAt), Buffer.alloc(12, 0xff), cut.subarray(cutAt + 12)]);
  await run("deflate data damaged", damaged, { loose: true });
  await run("size limit", buildZip([{ name: "memories.json", data: json(["abc"]) }]), { limits: { maxZipBytes: 100 } });
  await run("size limit big", buildZip([{ name: "memories.json", data: json(["abc"]) }]), { limits: { maxZipBytes: 2 * 1024 * 1024 } });
  void deflateRawSync;

  rmSync(dir, { recursive: true, force: true });
  save("zips", cases);
}

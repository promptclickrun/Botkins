// Writes the golden vectors of bk-voice (tests/golden/*.json) by running the real JavaScript modules.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-voice/tests/generate.mjs
//
// Each file is `{ group: [ { in, out } ] }` in compact JSON; `out.error` is the message of a throw. Nothing
// here uses the network, a microphone, a key store or anything outside a temporary folder.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const js = join(here, "../../../../desktop/desktop");
const golden = join(here, "golden");
mkdirSync(golden, { recursive: true });

const wav = await import(pathToFileURL(join(js, "link/wav.mjs")).href);
const voiceMod = await import(pathToFileURL(join(js, "link/voice.mjs")).href);
const citations = await import(pathToFileURL(join(js, "link/voice-citations.mjs")).href);
const desk = await import(pathToFileURL(join(js, "voicedesk.mjs")).href);
const context = await import(pathToFileURL(join(js, "voice-context.mjs")).href);
const hold = await import(pathToFileURL(join(js, "hold-dictate.mjs")).href);

export const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const run = (fn) => {
  try {
    return { value: fn() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const write = (name, data) => writeFileSync(join(golden, name + ".json"), JSON.stringify(data));
// Floats cross as numbers: a Float32Array becomes an array of its (exact) values.
// A Float32Array crosses as the base64 of its bytes (little endian): exact, and small.
const floats = (array) => Buffer.from(Float32Array.from(array).buffer).toString("base64");
// `{ repeat: [text, count] }` stands for a long text, made the same way by the Rust test.
const expand = (value) => (value && typeof value === "object" && "repeat" in value ? value.repeat[0].repeat(value.repeat[1]) : value);
const long = (text, count) => ({ repeat: [text, count] });
// `expand` anywhere inside a value.
const deep = (value) => (Array.isArray(value) ? value.map(deep) : value && typeof value === "object" ? ("repeat" in value ? expand(value) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)]))) : value);

// ── WAV ──
{
  const tone = (count, rate, amp = 0.5) => Float32Array.from({ length: count }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / rate));
  const samples = [
    [],
    [0],
    [0.25, -0.25, 1, -1, 2, -2, NaN, Infinity],
    Array.from(tone(64, 16000)),
    Array.from(tone(300, 24000, 0.9)),
    Array.from(tone(120, 16000, 0.3)),
  ];
  const cases = { encode: [], decode: [], resample: [], pcm: [], normalize: [], stt: [], fromPcm: [], speech: [] };
  for (const list of samples) {
    for (const rate of [16000, 44100]) cases.encode.push({ in: { samples: floats(list), rate }, out: b64(wav.encodeWav(Float32Array.from(list), rate)) });
  }
  const files = [];
  for (const list of samples.slice(2)) for (const rate of [16000, 48000]) files.push(wav.encodeWav(Float32Array.from(list), rate));
  // Formats the writer doesn't make: 8, 24 and 32 bit PCM, 32 bit float, stereo, a chunk before `fmt `, a header that lies.
  const header = (format, channels, rate, bits, body, { extra = Buffer.alloc(0), dataSize } = {}) => {
    const fmt = Buffer.alloc(24);
    fmt.write("fmt ", 0, "latin1");
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(format, 8);
    fmt.writeUInt16LE(channels, 10);
    fmt.writeUInt32LE(rate, 12);
    fmt.writeUInt32LE((rate * channels * bits) / 8, 16);
    fmt.writeUInt16LE((channels * bits) / 8, 20);
    fmt.writeUInt16LE(bits, 22);
    const data = Buffer.alloc(8);
    data.write("data", 0, "latin1");
    data.writeUInt32LE(dataSize ?? body.length, 4);
    const riff = Buffer.alloc(12);
    riff.write("RIFF", 0, "latin1");
    riff.writeUInt32LE(4 + extra.length + fmt.length + data.length + body.length, 4);
    riff.write("WAVE", 8, "latin1");
    return Buffer.concat([riff, extra, fmt, data, body]);
  };
  const u8 = Buffer.from([0, 64, 128, 192, 255, 128]);
  const i16 = Buffer.alloc(16);
  [0, 1000, -1000, 32767, -32768, 12345, -12345, 0].forEach((v, i) => i16.writeInt16LE(v, i * 2));
  const i24 = Buffer.from([0, 0, 0, 0xff, 0xff, 0x7f, 0x00, 0x00, 0x80, 0x01, 0x02, 0x03]);
  const i32 = Buffer.alloc(8);
  i32.writeInt32LE(2147483647, 0);
  i32.writeInt32LE(-2147483648, 4);
  const f32 = Buffer.alloc(12);
  [0.5, -0.5, 2].forEach((v, i) => f32.writeFloatLE(v, i * 4));
  const pad = Buffer.from([0x4c, 0x49, 0x53, 0x54, 3, 0, 0, 0, 1, 2, 3, 0]);
  files.push(
    header(1, 1, 8000, 8, u8),
    header(1, 2, 16000, 16, i16),
    header(1, 1, 44100, 24, i24),
    header(1, 1, 16000, 32, i32),
    header(3, 1, 22050, 32, f32),
    header(1, 1, 16000, 16, i16, { extra: pad }),
    header(1, 1, 16000, 16, i16, { dataSize: 4000 }),
    header(1, 1, 3000, 16, i16),
    header(1, 9, 16000, 16, i16),
    header(2, 1, 16000, 16, i16),
    header(1, 1, 16000, 12, i16),
    Buffer.from("RIFFxxxxWAVE"),
    Buffer.from("not a wav file at all"),
    Buffer.alloc(0),
    i16,
  );
  for (const file of files) {
    const run1 = run(() => {
      const { samples, rate } = wav.decodeWav(file);
      return { samples: floats(samples), rate };
    });
    cases.decode.push({ in: b64(file), out: run1 });
    cases.normalize.push({ in: b64(file), out: run(() => b64(wav.normalizeWav(file))) });
    cases.stt.push({ in: b64(file), out: wav.isSttWav(file) });
    cases.speech.push({ in: b64(file), out: wavHasSpeech(file) });
  }
  for (const [list, from, to] of [[samples[3], 16000, 8000], [samples[3], 16000, 16000], [samples[4], 24000, 16000], [samples[5], 16000, 44100], [[], 8000, 16000], [[0.5], 8000, 16000], [samples[2], 22050, 16000]]) {
    cases.resample.push({ in: { samples: floats(list), from, to }, out: floats(wav.resample(Float32Array.from(list), from, to)) });
  }
  for (const [bytes, channels] of [[i16, 1], [i16, 2], [i16, 3], [Buffer.alloc(0), 1], [Buffer.from([1, 2, 3]), 1], [i16.subarray(0, 15), 2]]) {
    cases.pcm.push({ in: { pcm: b64(bytes), channels }, out: floats(wav.pcm16ToMono(bytes, channels)) });
  }
  for (const [pcm, rate] of [[i16, 24000], [Buffer.alloc(0), 16000], [i16, 8000]]) cases.fromPcm.push({ in: { pcm: b64(pcm), rate }, out: b64(voiceMod.wavFromPcm(pcm, rate)) });
  // Speech and silence at the edge of the rules (250 ms, and a quiet room): a square wave, made from a recipe.
  const square = ({ count, amp, from = 0, to = count }) => Buffer.from(Int16Array.from({ length: count }, (_, i) => (i >= from && i < to ? (i % 40 < 20 ? amp : -amp) : 0)).buffer);
  for (const recipe of [{ count: 8000, amp: 16000 }, { count: 8000, amp: 160 }, { count: 3000, amp: 16000 }, { count: 8000, amp: 12000, from: 6000, to: 6400 }, { count: 0, amp: 0 }, { count: 4000, amp: 16000 }, { count: 4000, amp: 330 }, { count: 4000, amp: 328 }]) {
    const file = voiceMod.wavFromPcm(square(recipe), 16000);
    cases.speech.push({ in: recipe, out: wavHasSpeech(file) });
  }
  write("wav", cases);
}

function wavHasSpeech(file) {
  return voiceMod.wavHasSpeech(Buffer.from(file));
}

// ── Citations, speakable text, sentences ──
const markdowns = [
  "",
  "Plain words.",
  "A fact [1](https://example.com/a) and another ([Source](https://example.org/b)).",
  "See [the docs](https://docs.example.com/page?x=1) for more.",
  "Cited by [OpenAI](https://openai.com/index/x?utm_source=chatgpt.com) and (https://example.com/c).",
  "Text ([example.com](https://example.com)) end",
  "```js\nconst x = 1;\n```\nAfter the code.",
  "Inline `code` and **bold** and _italic_ and ~~gone~~.",
  "# Heading\n\n- item one\n- item two\n\n1. first\n2. second\n\n> quote",
  "![alt text](https://example.com/p.png) picture",
  "A [link](https://example.com) and [another](<https://example.com/a b>).",
  "Footnote[^1] here.\n\n[^1]: The note.",
  "[ref]: https://example.com\nA [reference][ref] link.",
  "Line one\r\nLine two\rLine three",
  "Two  spaces\t\ttab and\n\n\n\nmany lines",
  "Emoji 😀 and 𝒳 and accents é, and a zero\u200bwidth space.",
  "| a | b |\n|---|---|\n| 1 | 2 |",
  "Unclosed ``` fence stays",
  "Mixed [one](https://a.example) [two](https://b.example/path_(x)) end.",
  "Raw https://example.com/very/long/url?with=query&and=more text",
  "<b>html</b> & <i>tags</i> &amp; entities",
  "A".repeat(50) + ". " + "B".repeat(30) + "! " + "C".repeat(20) + "? " + "D".repeat(40),
];
{
  const strip = markdowns.map((m) => ({ in: m, out: citations.stripCitationLinks(m) }));
  const speakable = markdowns.map((m) => ({ in: m, out: desk.speakable(m) }));
  const sentences = Array.from({ length: 40 }, (_, i) => "Sentence number " + i + " is here.").join(" ");
  const texts = [...markdowns.map((m) => desk.speakable(m)), sentences, "One. Two. Three.", "No end"];
  const bigTexts = [long("x", 9000), long("Word ", 1500)];
  const split = [];
  for (const text of texts) for (const max of [40, 200, 4000]) split.push({ in: { text, max }, out: desk.splitSentences(text, max) });
  for (const text of bigTexts) split.push({ in: { text, max: 4000 }, out: desk.splitSentences(expand(text), 4000) });
  const cutFor = [];
  for (const text of texts) for (const max of [20, 300, 2000]) cutFor.push({ in: { text, max }, out: desk.cutForSpeech(text, max) });
  for (const text of bigTexts) cutFor.push({ in: { text, max: 2000 }, out: desk.cutForSpeech(expand(text), 2000) });
  write("speech", { strip, speakable, split, cut: cutFor });
}

const expandDeep = (value) => {
  if (value && typeof value === "object" && "repeat" in value) return expand(value);
  if (Array.isArray(value)) return value.map(expandDeep);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandDeep(item)]));
  return value;
};

// ── Live instructions ──
{
  // A long text crosses as its length (in UTF-16 units) and the SHA-256 of its UTF-8 bytes.
  const digestOf = (text) => (text.length > 3000 ? { len: text.length, sha: createHash("sha256").update(text).digest("hex") } : text);
  const bots = [{ id: "b1", name: "Alfie" }, { id: "b2", name: "  Rex   the\nSecond " }];
  const base = [
    { role: "user", text: "Hello there" },
    { role: "assistant", text: "Hi! I found [it](https://example.com).", botId: "b1" },
    { role: "assistant", text: "Working...", interim: true, botId: "b1" },
    { role: "assistant", text: "```js\nlet a=1\n```\nDone", botId: "b2" },
    { role: "user", text: "   " },
    { role: "tool", text: "ignored" },
    { role: "user", text: "Where am I?\nNear 1600 Pennsylvania Avenue." },
  ];
  const many = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "Message " + i + " " + "word ".repeat(9), botId: "b1" }));
  const botsOf = [{ name: "Alfie", role: "Helper", instructions: "Be kind.\nAlways." }, { name: "", role: "", instructions: "" }, { name: long("N", 100), role: "R  R", instructions: long("I", 2000) }, {}];
  const notesOf = [
    {},
    { userName: "  Sam  Smith ", digest: "## Who\nLikes tea\nLives at 12 Oak Street, Springfield" },
    { identity: "Identity line\n123 Main St, Town", user: "User line", personality: "Cheerful" },
    { digest: long("d", 7000), identity: "ignored", user: "ignored" },
    { userName: "X", personality: "p\nlat 40.71, -74.00" },
  ];
  const locations = [undefined, { place: "Paris" }, { latitude: 1.23, longitude: 4.56 }, { place: "Paris", latitude: 48.86, longitude: 2.35 }];
  const instructions = [];
  for (const bot of botsOf) {
    for (const [at, notes] of notesOf.entries()) {
      const messages = at % 2 ? many : base;
      const location = locations[at % locations.length];
      const real = { ...bot, name: expand(bot.name), instructions: expand(bot.instructions) };
      const realNotes = { ...notes, digest: expand(notes.digest) };
      instructions.push({ in: { bot, messages: at % 2 ? "many" : "base", bots, notes, location }, out: digestOf(voiceMod.liveInstructions({ bot: real, messages, bots, notes: realNotes, location })) });
    }
  }
  const transcripts = [];
  for (const budget of [100, 400, 8000]) {
    transcripts.push({ in: { messages: "base", botName: "Alfie", bots, userName: "Sam", budget }, out: voiceMod.liveTranscript(base, { botName: "Alfie", bots, userName: "Sam", budget }) });
    transcripts.push({ in: { messages: "many", botName: "", bots, userName: "", budget }, out: voiceMod.liveTranscript(many, { botName: "", bots, userName: "", budget }) });
  }
  const contexts = [undefined, null, {}, { location: { place: "  Berlin\n Mitte " } }, { location: { latitude: 52.5206, longitude: 13.4094 } }, { location: { place: "P", latitude: 1.005, longitude: -0.004 } }, { location: { latitude: 91, longitude: 0 } }, { location: { latitude: 1 } }, { location: { place: "" } }, { location: { place: long("x", 121) } }, { location: { place: 3 } }, { location: [] }, { location: {} }, [], "text", { location: { latitude: "1", longitude: "2" } }, { other: 1 }, { location: { latitude: NaN, longitude: 0 } }];
  const liveContext = contexts.map((context) => ({ in: context === undefined ? "undefined" : context, out: run(() => voiceMod.liveContextOf(expandDeep(context))) }));
  const ack = ["Alfie", "the bot", ""].map((name) => ({ in: name, out: voiceMod.ackFirstRule(name || undefined) }));
  const deskInstructions = [];
  for (const bot of [{ name: "Alfie", role: "Helper", instructions: "Be kind." }, { name: "", role: "", instructions: "" }, { name: "A", role: "R" }, undefined]) {
    for (const profile of ["", "Profile text", "  padded  "]) deskInstructions.push({ in: { bot: bot ?? null, profile }, out: desk.liveInstructions(bot, profile) });
  }
  write("live", { fixtures: { base, many }, instructions, transcripts, contexts: liveContext, ack, desk: deskInstructions, ask: { description: voiceMod.ASK_BOT_DESCRIPTION, tool: desk.ASK_BOT } });
}

// ── The rules for a bot's voice and the choices that win ──
{
  const values = [
    undefined,
    null,
    {},
    { tts: { provider: "openai", voice: "alloy" } },
    { tts: { provider: "openai", voice: "nope" } },
    { tts: { provider: "device" } },
    { tts: { provider: "elevenlabs", voice: "abcDEF123", model: "eleven_multilingual_v2" } },
    { tts: { provider: "azure", voice: "alloy", model: "MAI-Voice-2.1" } },
    { tts: { provider: "gemini", voice: "Kore" } },
    { tts: { provider: "custom", voice: "alloy", model: "tts-1" } },
    { tts: { provider: "local", voice: "x" } },
    { tts: { provider: "unknown" } },
    { tts: "text" },
    { tts: { speed: 1.5 } },
    { tts: { provider: "openai", speed: 9 } },
    { live: { provider: "codex", voice: "marin" } },
    { live: { provider: "openai", voice: "marin", model: "gpt-realtime-2.1" } },
    { live: { provider: "gemini", voice: "Kore" } },
    { live: { provider: "elevenlabs", voice: "abc123" } },
    { live: { provider: "azure", voice: "marin" } },
    { live: { provider: "device" } },
    { live: { provider: "openai", voice: "../etc" } },
    { working: "subtle" },
    { working: "loud" },
    { tts: { provider: "openai", voice: "alloy" }, live: { provider: "openai", voice: "marin" }, working: "off" },
    { extra: 1 },
    [],
    "x",
    { tts: {}, live: {} },
    { tts: { provider: "openai", voice: long("a", 200) } },
  ];
  const check = values.map((value) => ({ in: value === undefined ? "undefined" : value, out: run(() => voiceMod.checkBotVoice(expandDeep(value))) }));
  const clean = values.map((value) => ({ in: value === undefined ? "undefined" : value, out: voiceMod.cleanBotVoice(expandDeep(value)) ?? null }));
  const field = values.map((value) => ({ in: value === undefined ? "undefined" : value, out: run(() => voiceMod.botVoiceField(expandDeep(value)) ?? null) }));
  const shared = [{}, { provider: "openai", voice: "alloy", speed: 1 }, { provider: "device" }, { provider: "elevenlabs", voice: "v", model: "m", speed: 0.8 }, { provider: "local", model: "phonon-31m-en", voice: "af" }];
  const overrides = [undefined, {}, { provider: "gemini", voice: "Kore" }, { voice: "echo" }, { provider: "openai", speed: 2 }, { provider: "device" }];
  const tts = [];
  for (const s of shared) for (const o of overrides) tts.push({ in: { shared: s, override: o ?? null }, out: voiceMod.effectiveTts(s, o) });
  const working = [];
  for (const s of [undefined, "off", "subtle", "normal", "weird"]) for (const own of [undefined, "off", "normal", "weird"]) working.push({ in: { shared: s === undefined ? null : { level: s }, own: own ?? null }, out: voiceMod.effectiveWorking(s === undefined ? undefined : { level: s }, own) });
  const live = [];
  const lives = [{}, { provider: "codex" }, { provider: "openai", voice: "marin", model: "gpt-realtime-2.1" }, { provider: "gemini", voice: "Kore" }, { provider: "device" }];
  for (const s of lives) for (const o of [undefined, { provider: "openai", voice: "ash" }, { voice: "cedar" }]) for (const asked of [undefined, "gemini", "codex", "bogus"]) live.push({ in: { shared: s, override: o ?? null, asked: asked ?? null }, out: voiceMod.effectiveLive(s, o, asked) });
  write("rules", { check, clean, field, tts, working, live });
}

// ── The digest text of the voice context ──
{
  const lines = [
    "",
    "   ",
    "Likes tea in the morning.",
    "My password: hunter2",
    "key sk-abcdefghijklmnop1234",
    "ghp_abcdefghijklmnopqrstuvwx",
    "AKIAABCDEFGHIJKLMNOP",
    "https://user:pass@example.com/x",
    "SSN 123-45-6789",
    "Card 4111 1111 1111 1111",
    "Takes 20mg of something daily",
    "Salary is $120,000",
    "She is a Christian",
    "Her lawsuit is pending",
    "Lives at 221 Baker Street, London",
    "Home at 40.7128, -74.0060",
    "My daughter's school is Lincoln Elementary",
    "My son Max",
    "[sensitive] do not use",
    "Marked #sensitive here",
    "Plain line about coffee",
    "pin is 4321",
    "passcode: 99887",
    "Met the cardiologist yesterday",
    "I'm near Springfield (IL)",
    "Go to the https://example.com site",
    "Votes for the green party",
    "The kid's birthday is in May",
  ];
  const sensitive = lines.map((line) => ({ in: line, out: context.findSensitiveMatch(line) ?? null }));
  const sources = [
    "",
    "# Notes\nLikes tea.\nSecond line.",
    "---\nsensitive: true\n---\nEverything here is secret.",
    "---\ntitle: x\ntags: [a, sensitive]\n---\nBody",
    "---\nkind: \"sensitive\"\n---\nBody",
    "---\ntitle: fine\n---\n# Public\nText line\n## Health\nDiagnosis here\n### Sub\nStill inside\n## Other\nBack again",
    "# One\nline\n\n\n\n\nmany blanks\n\t tab\r\nwindows\rold mac",
    "# Credentials\napi key: abc\n# Fine\nok line\n# Sensitive things [sensitive]\nhidden\n## Deeper\nhidden too\n# After\nvisible",
    "Zero\u200bwidth and \u202e bidi and soft\u00adhyphen and control \u0007 bell",
    "---\nunclosed frontmatter\nBody",
    "---\nsensitive: yes\n---",
    "Mixed: password = abc123\nnormal text\nBearer tokenvalue123456 here",
    "Line with email me@example.com and phone 555-1234",
    long("x", 300),
  ];
  const filter = sources.map((source) => ({ in: source, out: context.filterSensitiveSource(expand(source)) }));
  const hidden = sources.map((source) => ({ in: source, out: context.stripHiddenChars(expand(source)) }));
  const outputs = [
    "## Who I am\nA helper.\n\n## Preferences\nTea.",
    "```markdown\n## Fenced\nBody line\n```",
    "```\nplain fence\n```",
    "---\nfront: matter\n---\nbody",
    "",
    "   \n  ",
    "## Heading\npassword: hunter2",
    "## Heading\nhas [sensitive] marker",
    "## A\n\n\n\n\nB",
    "Line with token ghp_abcdefghijklmnopqrstuvwx inside",
    "## Fine\nBearer abcdefghijkl1234",
    "## Fine\nZero\u200bwidth in text",
    "```md\n## Wrapped\nnot closed",
    long("A", 100),
  ];
  const sanitize = outputs.map((output) => ({ in: output, out: run(() => context.sanitizeAndValidateDigestBody(expand(output))) }));
  const truncate = [];
  for (const [body, max] of [["short", 100], ["a\nb\nc\nd", 5], ["a\nb\nc\nd", 3], ["abcdefghij", 4], ["héllo wörld", 5], ["日本語のテキスト", 7], ["😀😀😀", 6], ["😀😀😀", 3], ["x\ny", 0], ["line one\nline two\nline three", 12], ["", 5]]) truncate.push({ in: { body, max }, out: context.truncateUtf8Body(body, max) });
  const sha = (n) => String(n).repeat(64).slice(0, 64);
  const hashSets = [{}, { "IDENTITY.md": sha(1) }, { "USER.md": sha(2), "IDENTITY.md": sha(1), "alignment/SYNTHESIS.md": sha(3) }, { "weird key": sha(4), "a'b": sha(5), "q\"uote": sha(6) }];
  const format = [];
  for (const hashes of hashSets) for (const body of ["## Body\nText", "multi\nline\nbody ".repeat(5), long("é", 5000), long("x", 7000), long("line\n", 2000)]) {
    // A long body is tried with one set of hashes only; the answer's `body` is what follows the frontmatter.
    if (typeof body === "object" && hashes !== hashSets[2]) continue;
    const made = run(() => {
      const { full, bytes } = context.formatVoiceDigest({ generatedAt: "2026-05-01T12:00:00.000Z", sourceHashes: hashes, body: expand(body) });
      return { full, bytes };
    });
    format.push({ in: { generatedAt: "2026-05-01T12:00:00.000Z", sourceHashes: hashes, body }, out: made });
  }
  const files = [
    ...format.filter((entry) => entry.out.value && entry.out.value.full.length < 600).map((entry) => entry.out.value.full),
    "",
    "no frontmatter\njust text",
    "---\nformat_version: 1\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes: {}\n---\nBody here\n",
    "---\nformat_version: 1\ngenerated_at: '2026-05-01T12:00:00.000Z'\nsource_hashes:\n  USER.md: '" + sha(2) + "'\n---\nBody\n",
    "---\nformat_version: 2\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes:\n  \"a b\": \"" + sha(7) + "\"\n---\n## Body\n",
    "---\nformat_version: 0\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes: {}\n---\nBody",
    "---\nformat_version: x\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes: {}\n---\nBody",
    "---\nformat_version: 1\ngenerated_at: \"not a date\"\nsource_hashes: {}\n---\nBody",
    "---\nformat_version: 1\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes:\n  USER.md: \"short\"\n---\nBody",
    "---\nformat_version: 1\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nunknown: 1\nsource_hashes: {}\n---\nBody",
    "---\nformat_version: 1\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes: {}\n---\n   \n",
    "---\nformat_version: 1\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\nsource_hashes: {}\n---\npassword: hunter2\n",
    "---\r\nformat_version: 1\r\ngenerated_at: \"2026-05-01T12:00:00.000Z\"\r\nsource_hashes: {}\r\n---\r\nCRLF body\r\n",
    "---\n# comment\nformat_version: 1\n\ngenerated_at: \"2026-05-01\"\nsource_hashes:\n---\nBody",
    "---\nformat_version: 1\ngenerated_at: 2026-05-01T12:00:00Z\nsource_hashes:\n  IDENTITY.md: " + sha(8) + "\n  IDENTITY.md: " + sha(9) + "\n---\nBody",
    long("x", 7000),
  ];
  const parse = files.map((file) => ({ in: file, out: context.parseVoiceDigest(expand(file)) ?? null }));
  const equal = [];
  for (const [a, b] of [[{}, {}], [{ a: sha(1) }, { a: sha(1) }], [{ a: sha(1) }, { a: sha(2) }], [{ a: sha(1), b: sha(2) }, { b: sha(2), a: sha(1) }], [{ a: sha(1) }, { a: sha(1), b: sha(2) }], [null, {}], [{}, null]]) equal.push({ in: { a, b }, out: context.hashesEqual(a, b) });
  write("digest", { sensitive, filter, hidden, sanitize, truncate, format, parse, equal });
}

// ── Hold to dictate ──
{
  const patches = [undefined, {}, { enabled: true }, { enabled: false, key: "fn" }, { key: "f5" }, { holdKey: "left-option" }, { key: "nope" }, { enabled: "yes" }, { extra: 1 }, null, [], "x", 3, { enabled: null }, { key: null }, { key: "option-space", enabled: true }, { holdKey: "fn", key: "f5" }];
  const currents = [undefined, { enabled: true, key: "fn" }, { holdKey: "f5" }, { enabled: "x", key: "zzz" }, null];
  const field = [];
  for (const patch of patches) for (const current of currents) field.push({ in: { patch: patch === undefined ? "undefined" : patch, current: current === undefined ? "undefined" : current }, out: run(() => (current === undefined ? hold.holdDictateField(patch) : hold.holdDictateField(patch, current))) });
  write("hold", { field, choices: hold.HOLD_KEY_CHOICES, script: hold.MAC_HOLD_MONITOR_SCRIPT, prompts: hold.PERMISSION_PROMPTS, urls: hold.SYSTEM_SETTINGS_URLS });
}

// ── Which turn an event belongs to ──
{
  const history = await import(pathToFileURL(join(js, "link/voice-history.mjs")).href);
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const sequences = [];
  for (let k = 0; k < 24; k++) {
    const turns = new history.VoiceTurns("s" + k);
    const ops = [];
    for (let step = 0; step < 14; step++) {
      const op = ["input", "start", "claim", "output", "finish", "output", "tell"][random(7)];
      const item = "i" + random(3);
      const output = () => {
        const { afterVoiceId, runId } = turns.output(item);
        return { afterVoiceId: afterVoiceId ?? null, runId: runId ?? null };
      };
      const out = op === "claim" ? turns.claim() : op === "output" ? output() : op === "input" ? turns.input(item) : op === "start" ? (turns.start(item), null) : op === "tell" ? (turns.tell("run-" + item), null) : (turns.finishOutput(item), null);
      ops.push({ op, item, out });
    }
    sequences.push({ in: "s" + k, out: ops });
  }
  write("history", { sequences });
}

// ── Language names ──
{
  const tags = ["en", "en-US", "en-GB", "pt-BR", "pt-PT", "zh-Hans", "zh-Hant", "zh-TW", "zh-CN", "es-419", "es-MX", "fr-CA", "de", "ja", "ja-JP", "sr-Latn", "sr-Latn-RS", "ko-KR", "ar-EG", "xx", "qqq", "und", "en-us", "EN-gb", "nl-BE", "it", "ru-RU", "hi-IN", "tr", "sv-FI", "zz-ZZ", "en-Latn-US", "de-CH", "en-US-x-twain", "i-klingon", "e", "english"];
  write("languages", { names: tags.map((tag) => ({ in: tag, out: (() => { try { return new Intl.DisplayNames(["en"], { type: "language" }).of(tag) || tag; } catch { return tag; } })() })) });
}

// ── What is sent to each provider, and what is made of the answer ──
{
  const { readFileSync } = await import("node:fs");
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const tone = (count, rate, amp = 0.5) => Float32Array.from({ length: count }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / rate));
  const loud = Buffer.from(wav.encodeWav(tone(2400, 8000), 8000));
  const quiet = Buffer.from(wav.encodeWav(new Float32Array(2400), 8000));
  // Every audio is kept once, by name.
  const blobs = {};
  const blob = (buffer) => {
    const name = sha(buffer).slice(0, 10);
    blobs[name] = buffer.toString("base64");
    return name;
  };
  const small = Buffer.from(wav.encodeWav(tone(40, 24000), 24000));
  const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5])]);
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 255, 127, 7]);
  const KEYS = { openai: "sk-openai-test-1", azure: "az-test-key-22", elevenlabs: "el-test-key-33", gemini: "gm-test-key-44", custom: "cu-test-key-55" };
  const ok = (text) => ({ text });
  const bytes = (buffer, status = 200) => ({ blob: blob(buffer), status });
  const jsonReply = (value, status = 200) => ({ text: JSON.stringify(value), status });
  const fail = (status, text) => ({ status, text });
  const DEAD = { throw: true };
  const rec = (buffer, format, more = {}) => ({ audio: blob(buffer), format, ...more });
  const geminiAnswer = (buffer) => ({ steps: [{ type: "model_output", content: [{ type: "audio", data: buffer.toString("base64") }] }] });
  const openai = { providers: { openai: { baseUrl: "https://api.openai.com/v1" } } };
  const custom = { providers: { custom: { baseUrl: "https://speech.example.test/v1" } } };
  const azureOpenai = { providers: { azure: { kind: "openai", endpoint: "https://res.openai.azure.com", sttDeployment: "stt-dep", ttsDeployment: "tts-dep", apiVersion: "2025-04-01-preview" } } };
  const azureSpeech = { providers: { azure: { kind: "speech", region: "eastus" } } };
  const stt = (provider, more = {}) => ({ stt: { provider, ...more } });
  const tts = (provider, more = {}) => ({ tts: { provider, ...more } });
  const scenarios = [
    { name: "openai stt wav", patches: [openai, stt("openai")], keys: { openai: 1 }, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [ok('{"text":"  hello there \\n"}')] }] },
    { name: "openai stt formats and language", patches: [openai, stt("openai", { model: "gpt-4o-mini-transcribe", language: "de-DE" })], keys: { openai: 1 }, calls: ["m4a", "mp3", "webm"].map((format) => ({ op: "transcribe", args: rec(Buffer.from("raw " + format), format, { language: "fr" }), replies: [jsonReply({ text: "x" })] })) },
    { name: "openai gpt-transcribe languages", patches: [openai, stt("openai", { model: "gpt-transcribe", language: "pt-BR" })], keys: { openai: 1 }, calls: [{ op: "transcribe", args: rec(Buffer.from("raw"), "mp3"), replies: [jsonReply({ text: "ok" })] }] },
    { name: "openai stt silence is not sent", patches: [openai, stt("openai")], keys: { openai: 1 }, calls: [{ op: "transcribe", args: rec(quiet, "wav"), replies: [] }] },
    { name: "openai stt errors", patches: [openai, stt("openai")], keys: { openai: 1 }, calls: [
      { op: "transcribe", args: rec(loud, "wav"), replies: [fail(401, JSON.stringify({ error: { message: "Incorrect API key provided: sk-openai-test-1. Find it at https://platform.openai.com" } }))] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [fail(500, "<html>" + "bad ".repeat(100) + "</html>")] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [fail(429, "")] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [DEAD] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [ok("not json")] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ nope: 1 })] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ text: 3 })] },
    ] },
    { name: "stt checks", patches: [openai, stt("openai")], keys: {}, calls: [
      { op: "transcribe", args: rec(loud, "wav"), replies: [] },
      { op: "transcribe", args: rec(Buffer.alloc(0), "wav"), replies: [] },
      { op: "transcribe", args: rec(loud, "ogg"), replies: [] },
      { op: "transcribe", args: rec(loud, "wav", { language: "not a language!" }), replies: [] },
      { op: "transcribe", args: rec(loud, "wav", { language: 5 }), replies: [] },
    ] },
    { name: "device stt", patches: [], keys: {}, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [] }, { op: "transcribe", args: rec(loud, "wav", { fallbackLocal: true }), replies: [] }, { op: "destination", args: {}, replies: [] }, { op: "destination", args: { fallbackLocal: true }, replies: [] }] },
    { name: "custom stt", patches: [custom, stt("custom", { model: "whisper-1", language: "en" })], keys: { custom: 1 }, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ text: "from custom" })] }, { op: "transcribe", args: rec(loud, "wav", { language: "es" }), replies: [jsonReply({ text: " otra " })] }] },
    { name: "custom stt without a key or address", patches: [stt("custom")], keys: {}, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [] }] },
    { name: "custom stt without a key", patches: [custom, stt("custom")], keys: {}, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ text: "no key" })] }] },
    { name: "azure openai stt", patches: [azureOpenai, stt("azure", { language: "en-US" })], keys: { azure: 1 }, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ text: "azure said" })] }, { op: "transcribe", args: rec(Buffer.from("x"), "mp3"), replies: [jsonReply({ text: "b" })] }] },
    { name: "azure speech stt", patches: [azureSpeech, stt("azure", { language: "en-US" })], keys: { azure: 1 }, calls: [
      { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ combinedPhrases: [{ text: "one" }, { text: "two" }, { nope: 1 }] })] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ phrases: [{ text: "a" }, { text: "" }, { text: "b" }] })] },
      { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({})] },
      { op: "transcribe", args: rec(loud, "wav", { language: "ja-JP" }), replies: [jsonReply({ combinedPhrases: [{ text: "x" }] })] },
    ] },
    { name: "azure speech stt with a model", patches: [azureSpeech, stt("azure", { model: "MAI-Transcribe-2" })], keys: { azure: 1 }, calls: [{ op: "transcribe", args: rec(loud, "wav", { language: "en-GB" }), replies: [jsonReply({ combinedPhrases: [{ text: "m" }] })] }, { op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ combinedPhrases: [{ text: "n" }] })] }] },
    { name: "elevenlabs stt", patches: [stt("elevenlabs", { model: "scribe_v2", language: "en" })], keys: { elevenlabs: 1 }, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [jsonReply({ text: " eleven " })] }, { op: "transcribe", args: rec(loud, "webm", { language: "de" }), replies: [fail(422, JSON.stringify({ detail: { message: "bad audio el-test-key-33" } }))] }] },
    { name: "stt without a key", patches: [stt("elevenlabs")], keys: {}, calls: [{ op: "transcribe", args: rec(loud, "wav"), replies: [] }] },
    { name: "stt destinations", patches: [openai, stt("openai")], keys: { openai: 1 }, calls: [{ op: "destination", args: {}, replies: [] }, { op: "set", args: stt("elevenlabs"), replies: [] }, { op: "destination", args: {}, replies: [] }, { op: "set", args: stt("device"), replies: [] }, { op: "destination", args: {}, replies: [] }] },
    { name: "tts openai", patches: [openai, tts("openai", { model: "gpt-4o-mini-tts", voice: "coral", speed: 1.25 })], keys: { openai: 1 }, calls: [
      { op: "speak", args: { text: "Hello there." }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "Hello there.", voice: "nova", speed: 1, samples: true }, replies: [bytes(small)] },
      { op: "speak", args: { text: "Hi", override: { provider: "openai", voice: "echo", model: "tts-1" } }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "x" }, replies: [bytes(Buffer.from([9, 9, 9]))] },
      { op: "speak", args: { text: "x" }, replies: [fail(400, JSON.stringify({ error: { message: "Voice sk-openai-test-1 is bad", code: "x" } }))] },
      { op: "speak", args: { text: "x" }, replies: [bytes(Buffer.alloc(0))] },
    ] },
    { name: "tts checks", patches: [openai, tts("openai")], keys: { openai: 1 }, calls: [
      { op: "speak", args: { text: "" }, replies: [] },
      { op: "speak", args: { text: "   " }, replies: [] },
      { op: "speak", args: { text: 5 }, replies: [] },
      { op: "speak", args: { text: long("x", 4001) }, replies: [] },
      { op: "speak", args: { text: "x", speed: 3 }, replies: [] },
      { op: "speak", args: { text: "x", speed: 0.4 }, replies: [] },
      { op: "speak", args: { text: "x", speed: "fast" }, replies: [] },
      { op: "speak", args: { text: "x", voice: "bad voice!" }, replies: [] },
      { op: "speak", args: { text: "x", voice: 3 }, replies: [] },
      { op: "speak", args: { text: long("x", 4000) }, replies: [bytes(mp3)] },
    ] },
    { name: "tts device and key", patches: [], keys: {}, calls: [{ op: "speak", args: { text: "x" }, replies: [] }, { op: "set", args: tts("openai"), replies: [] }, { op: "speak", args: { text: "x" }, replies: [] }] },
    { name: "tts custom", patches: [custom, tts("custom", { model: "kokoro", voice: "af_sky" })], keys: { custom: 1 }, calls: [
      { op: "speak", args: { text: "From my server" }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "wav please", samples: true, speed: 0.8 }, replies: [bytes(small)] },
      { op: "speak", args: { text: "x" }, replies: [bytes(Buffer.from("unknown audio"))] },
    ] },
    { name: "tts azure openai", patches: [azureOpenai, tts("azure", { voice: "alloy", speed: 1.5 })], keys: { azure: 1 }, calls: [
      { op: "speak", args: { text: "Azure openai" }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "Azure wav", samples: true, speed: 1 }, replies: [bytes(small)] },
      { op: "speak", args: { text: "Azure odd" }, replies: [bytes(Buffer.from("zzz"))] },
    ] },
    { name: "tts azure speech", patches: [azureSpeech, stt("openai"), tts("azure", { voice: "en-US-AvaNeural" })], keys: { azure: 1 }, calls: [
      { op: "speak", args: { text: "Tom & Jerry <say> \"hi\" 'there'" }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "Faster", speed: 1.5, samples: true }, replies: [bytes(small)] },
      { op: "speak", args: { text: "x", voice: "de-DE-KatjaNeural" }, replies: [fail(429, "")] },
      { op: "speak", args: { text: "x", voice: "en-US-Ava:MAI-Voice-1" }, replies: [fail(429, "")] },
      { op: "speak", args: { text: "x", voice: "Ava" }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "x", override: { provider: "azure", model: "bad model!" } }, replies: [] },
    ] },
    { name: "tts azure speech with a model", patches: [azureSpeech, tts("azure", { model: "MAI-Voice-1" })], keys: { azure: 1 }, calls: [{ op: "speak", args: { text: "mai" }, replies: [bytes(mp3)] }, { op: "speak", args: { text: "mai", voice: "Jasper" }, replies: [bytes(mp3)] }] },
    { name: "tts elevenlabs", patches: [tts("elevenlabs", { voice: "voice_1", model: "eleven_flash_v2_5", speed: 1.1 })], keys: { elevenlabs: 1 }, calls: [
      { op: "speak", args: { text: "Eleven" }, replies: [bytes(mp3)] },
      { op: "speak", args: { text: "Eleven samples", samples: true }, replies: [bytes(pcm)] },
      { op: "speak", args: { text: "Eleven samples", samples: true }, replies: [bytes(small)] },
      { op: "speak", args: { text: "Eleven id", voice: "a/b" }, replies: [] },
      { op: "speak", args: { text: "x" }, replies: [bytes(Buffer.from("ID3zz"))] },
    ] },
    { name: "tts elevenlabs picks the first voice", patches: [tts("elevenlabs")], keys: { elevenlabs: 1 }, calls: [
      { op: "speak", args: { text: "first" }, replies: [jsonReply({ voices: [{ voice_id: "v_first", name: "First" }] }), bytes(mp3)] },
      { op: "speak", args: { text: "none" }, replies: [jsonReply({ voices: [] })] },
    ] },
    { name: "tts gemini", patches: [tts("gemini", { voice: "Puck", model: "gemini-3.1-flash-tts-preview", speed: 1.5 })], keys: { gemini: 1 }, calls: [
      { op: "speak", args: { text: "Gemini" }, replies: [jsonReply(geminiAnswer(small))] },
      { op: "speak", args: { text: "Gemini raw" }, replies: [jsonReply(geminiAnswer(pcm))] },
      { op: "speak", args: { text: "x" }, replies: [jsonReply({ steps: [] })] },
      { op: "speak", args: { text: "x" }, replies: [jsonReply({ steps: [{ type: "model_output", content: [{ type: "audio", data: "" }] }] })] },
      { op: "speak", args: { text: "x" }, replies: [fail(403, JSON.stringify({ error: { message: "gm-test-key-44 is not allowed" } }))] },
    ] },
    { name: "tts gemini default", patches: [tts("gemini")], keys: { gemini: 1 }, calls: [{ op: "speak", args: { text: "defaults" }, replies: [jsonReply(geminiAnswer(small))] }] },
    { name: "options without a request", patches: [openai], keys: {}, calls: ["stt", "tts", "live"].flatMap((kind) => ["device", "openai", "gemini", "codex", "local"].map((provider) => ({ op: "options", args: { kind, provider }, replies: [] }))).concat([{ op: "options", args: { kind: "bad", provider: "openai" }, replies: [] }, { op: "options", args: { kind: "stt", provider: "gemini" }, replies: [] }, { op: "options", args: { kind: "live", provider: "custom" }, replies: [] }]) },
    { name: "options azure", patches: [azureOpenai], keys: { azure: 1 }, calls: ["stt", "tts", "live"].map((kind) => ({ op: "options", args: { kind, provider: "azure" }, replies: [] })).concat([{ op: "options", args: { kind: "live", provider: "azure", model: "MAI-Voice-1" }, replies: [] }, { op: "options", args: { kind: "tts", provider: "azure", model: "no good!" }, replies: [] }]) },
    { name: "options azure speech", patches: [azureSpeech], keys: { azure: 1 }, calls: [
      { op: "options", args: { kind: "stt", provider: "azure" }, replies: [] },
      { op: "options", args: { kind: "tts", provider: "azure" }, replies: [jsonReply([{ ShortName: "en-US-AvaNeural", DisplayName: "Ava", Gender: "Female", Locale: "en-US" }, { ShortName: "en-US-Ava:MAI-Voice-1", LocalName: "Ava MAI", Locale: "en-US" }, { ShortName: "de-DE-KatjaNeural" }, { nope: 1 }, null])] },
      { op: "options", args: { kind: "tts", provider: "azure" }, replies: [] },
      { op: "options", args: { kind: "tts", provider: "azure", model: "MAI-Voice-1" }, replies: [jsonReply([{ ShortName: "en-US-Ava:MAI-Voice-1", DisplayName: "Ava", Locale: "en-US" }])] },
      { op: "options", args: { kind: "tts", provider: "azure", model: "MAI-Voice-2" }, replies: [jsonReply([])] },
      { op: "options", args: { kind: "tts", provider: "azure", model: "Other" }, replies: [jsonReply({ not: "a list" })] },
    ] },
    { name: "options elevenlabs", patches: [], keys: { elevenlabs: 1 }, calls: [
      { op: "options", args: { kind: "stt", provider: "elevenlabs" }, replies: [] },
      { op: "options", args: { kind: "tts", provider: "elevenlabs" }, replies: [
        jsonReply({ voices: [{ voice_id: "v1", name: "One\u0007 voice", labels: { language: "en" }, preview_url: "https://p.example/1.mp3" }, { voice_id: "v2", verified_languages: [{ language: "fr" }], preview_url: "http://insecure/2.mp3" }, { nope: 1 }], has_more: true, next_page_token: "tok en" }),
        jsonReply({ voices: [{ voice_id: "v3" }], has_more: true, next_page_token: "t2" }),
        jsonReply({ voices: [{ voice_id: "v4", name: "Four" }], has_more: true, next_page_token: "t3" }),
        jsonReply([{ model_id: "eleven_flash_v2_5", name: "Flash", can_do_text_to_speech: true }, { model_id: "eleven_stt", can_do_text_to_speech: false }, { name: "x" }]),
      ] },
      { op: "options", args: { kind: "live", provider: "elevenlabs" }, replies: [jsonReply({ voices: [{ voice_id: "live1", name: "Live" }] })] },
      { op: "options", args: { kind: "live", provider: "elevenlabs" }, replies: [] },
    ] },
    { name: "options elevenlabs fails", patches: [], keys: { elevenlabs: 1 }, calls: [{ op: "options", args: { kind: "tts", provider: "elevenlabs" }, replies: [fail(401, "")] }, { op: "options", args: { kind: "tts", provider: "elevenlabs" }, replies: [DEAD] }] },
    { name: "options custom", patches: [custom], keys: { custom: 1 }, calls: [
      { op: "options", args: { kind: "stt", provider: "custom" }, replies: [jsonReply({ data: [{ id: "m1" }, { id: 4 }, null] })] },
      { op: "options", args: { kind: "tts", provider: "custom" }, replies: [jsonReply({ data: [{ id: "kokoro" }] }), jsonReply({ voices: [{ id: "af" }, "bf", { voice_id: "cf", name: "Cee" }, { name: "df" }, 3] })] },
      { op: "options", args: { kind: "tts", provider: "custom", model: "x" }, replies: [] },
    ] },
    { name: "options custom without a voice route", patches: [custom], keys: {}, calls: [{ op: "options", args: { kind: "tts", provider: "custom" }, replies: [jsonReply({ data: [] }), fail(404, "")] }, { op: "set", args: { providers: { custom: { baseUrl: "https://other.example.test/v1" } } }, replies: [] }, { op: "options", args: { kind: "tts", provider: "custom" }, replies: [jsonReply({ data: [{ id: "n" }] }), jsonReply([{ id: "z" }])] }] },
    { name: "options without an address", patches: [], keys: {}, calls: [{ op: "options", args: { kind: "tts", provider: "custom" }, replies: [] }, { op: "options", args: { kind: "tts", provider: "azure" }, replies: [] }] },

    // ── live sessions ──
    { name: "live checks", patches: [openai, { live: { provider: "openai" } }], keys: { openai: 1 }, calls: [
      { op: "live", args: { instructions: 5 }, replies: [] },
      { op: "live", args: { firstMessage: long("x", 1001) }, replies: [] },
      { op: "live", args: { voice: "bad voice!" }, replies: [] },
      { op: "live", args: { sdp: "hello" }, replies: [] },
      { op: "live", args: { sdp: long("v=0" + "x".repeat(99), 1010) }, replies: [] },
      { op: "live", args: { provider: "device" }, replies: [] },
      { op: "live", args: { tools: "x" }, replies: [] },
      { op: "live", args: { tools: Array.from({ length: 65 }, (_, i) => ({ name: "t" + i })) }, replies: [] },
      { op: "live", args: { tools: [{ name: "bad name" }] }, replies: [] },
      { op: "live", args: { tools: [{ name: "a" }, { name: "a" }] }, replies: [] },
      { op: "live", args: { tools: [{ name: "a", description: long("d", 2001) }] }, replies: [] },
      { op: "live", args: { tools: [{ name: "a", parameters: [] }] }, replies: [] },
      { op: "live", args: { tools: [{ name: "a", parameters: { type: "object", description: long("p", 50000) } }] }, replies: [] },
      { op: "live", args: { provider: "gemini" }, replies: [] },
    ] },
    { name: "live without a choice", patches: [], keys: {}, calls: [{ op: "live", args: {}, replies: [] }, { op: "live", args: { provider: "elevenlabs" }, replies: [] }, { op: "live", args: { provider: "openai" }, replies: [] }] },
    { name: "live openai by socket", patches: [openai, { live: { provider: "openai", model: "gpt-realtime-mini", voice: "marin" } }, stt("device", { language: "en-US" })], keys: { openai: 1 }, calls: [
      { op: "live", args: { instructions: "Be brief.", tools: [{ name: "ask_bot", description: "Ask the bot", parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false } }, { name: "plain" }] }, replies: [jsonReply({ value: "ek_secret_1", expires_at: 1700000600 })] },
      { op: "live", args: { voice: "alloy" }, replies: [jsonReply({ value: "ek_secret_2", expires_at: 1700000600 })] },
      { op: "live", args: {}, replies: [jsonReply({ value: "", expires_at: 1 })] },
      { op: "live", args: {}, replies: [jsonReply({ value: "x", expires_at: "soon" })] },
      { op: "live", args: {}, replies: [fail(401, JSON.stringify({ error: { message: "bad key sk-openai-test-1" } }))] },
      { op: "live", args: { override: { provider: "openai", model: "gpt-realtime", voice: "cedar" } }, replies: [jsonReply({ value: "ek_3", expires_at: 5 })] },
    ] },
    { name: "live openai by webrtc", patches: [openai, { live: { provider: "openai" } }, stt("device", { language: "pt-BR" })], keys: { openai: 1 }, calls: [
      { op: "live", args: { sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n", instructions: "Hi" }, replies: [{ text: "v=0\r\nanswer\r\n", headers: { location: "https://api.openai.com/v1/realtime/calls/rtc_abc123?x=1" } }] },
      { op: "live", args: { sdp: "v=0\r\n" }, replies: [{ text: "v=0\r\nanswer\r\n" }] },
      { op: "live", args: { sdp: "v=0\r\n" }, replies: [{ text: "v=0\r\nanswer\r\n", headers: { location: "/calls/bad id!" } }] },
      { op: "live", args: { sdp: "v=0\r\n" }, replies: [{ text: "nope" }] },
      { op: "live", args: { sdp: "v=0\r\n" }, replies: [fail(500, "")] },
    ] },
    { name: "live azure", patches: [azureOpenai, { live: { provider: "azure", model: "gpt-realtime-deploy" } }], keys: { azure: 1 }, calls: [
      { op: "live", args: { sdp: "v=0\r\n", instructions: "Azure" }, replies: [{ text: "v=0\r\nanswer\r\n", headers: { location: "https://res.openai.azure.com/openai/v1/realtime/calls/rtc_az9" } }] },
      { op: "live", args: {}, replies: [jsonReply({ value: "az_secret", expires_at: 1700000900 })] },
      { op: "live", args: { override: { provider: "azure", model: "MAI-Realtime-1" } }, replies: [jsonReply({ value: "az_secret", expires_at: 1700000900 })] },
      { op: "live", args: {}, replies: [fail(400, JSON.stringify({ error: { code: "OperationNotSupported", message: "nope" } }))] },
      { op: "live", args: {}, replies: [fail(400, JSON.stringify({ error: { message: "The realtime operation does not work with the specified model gpt-x" } }))] },
      { op: "live", args: {}, replies: [fail(404, JSON.stringify({ error: { code: "DeploymentNotFound", message: "gone" } }))] },
      { op: "live", args: {}, replies: [fail(404, JSON.stringify({ error: { message: "The API deployment for this resource does not exist." } }))] },
      { op: "live", args: {}, replies: [fail(404, JSON.stringify({ error: { message: "API Not Found" } }))] },
      { op: "live", args: {}, replies: [fail(403, JSON.stringify({ error: { message: "Forbidden" } }))] },
      { op: "live", args: { override: { provider: "azure", model: "bad model!" } }, replies: [] },
    ] },
    { name: "live azure without an address", patches: [{ live: { provider: "azure" } }], keys: { azure: 1 }, calls: [{ op: "live", args: {}, replies: [] }] },
    { name: "live gemini", patches: [{ live: { provider: "gemini", voice: "Kore" } }, stt("device", { language: "es-MX" })], keys: { gemini: 1 }, calls: [
      { op: "live", args: { instructions: "Be Gemini.", tools: [{ name: "ask_bot", description: "Ask", parameters: { $schema: "x", type: "object", properties: { message: { type: "string", additionalProperties: false } }, additionalProperties: false } }, { name: "empty", description: "", parameters: { type: "object", properties: {} } }, { name: "bare" }] }, replies: [jsonReply({ name: "auth_tokens/abc 123" })] },
      { op: "live", args: {}, replies: [jsonReply({ name: "" })] },
      { op: "live", args: { voice: "Puck" }, replies: [jsonReply({ nope: 1 })] },
      { op: "live", args: { override: { provider: "gemini", model: "models/gemini-live-x" } }, replies: [jsonReply({ name: "t2" })] },
      { op: "live", args: {}, replies: [fail(400, JSON.stringify({ error: { message: "gm-test-key-44 expired" } }))] },
    ] },
    { name: "live elevenlabs creates a tool and an agent", patches: [{ live: { provider: "elevenlabs", voice: "voice_9" } }], keys: { elevenlabs: 1 }, calls: [
      { op: "live", args: { instructions: "Be Eleven.", firstMessage: "Hello!", tools: [{ name: "ask_bot", description: "Ask", parameters: { type: "object", properties: { message: { type: "string" } }, additionalProperties: false } }, { name: "plain" }] }, replies: [jsonReply({ id: "tool_1" }), jsonReply({ id: "tool_2" }), jsonReply({ agent_id: "agent_77" }), jsonReply({ signed_url: "wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_77&conversation_signature=sig" })] },
      { op: "live", args: { tools: [{ name: "ask_bot", description: "Ask", parameters: { type: "object", properties: { message: { type: "string" } }, additionalProperties: false } }, { name: "plain" }], voice: "other" }, replies: [jsonReply({ signed_url: "wss://x.example/y" })] },
      { op: "live", args: { firstMessage: "" }, replies: [jsonReply({ signed_url: "https://not-wss.example/y" })] },
      { op: "live", args: {}, replies: [jsonReply({})] },
      { op: "live", args: { override: { provider: "elevenlabs" } }, replies: [jsonReply({ signed_url: "wss://x.example/z" })] },
    ] },
    { name: "live elevenlabs with an agent", patches: [{ live: { provider: "elevenlabs" } }, { providers: { elevenlabs: { agentId: "agent_own" } } }], keys: { elevenlabs: 1 }, calls: [
      { op: "live", args: { tools: [{ name: "t", description: "D" }] }, replies: [jsonReply({ id: "tool/bad" })] },
      { op: "live", args: { instructions: "I" }, replies: [jsonReply({ signed_url: "wss://x.example/own" })] },
    ] },
    { name: "live elevenlabs agent errors", patches: [{ live: { provider: "elevenlabs" } }], keys: { elevenlabs: 1 }, calls: [
      { op: "live", args: {}, replies: [fail(402, JSON.stringify({ detail: { message: "plan needed" } }))] },
      { op: "live", args: {}, replies: [jsonReply({ agent_id: "bad id!" })] },
      { op: "live", args: {}, replies: [DEAD] },
    ] },
    { name: "live previews", patches: [openai, { live: { provider: "openai", voice: "marin" } }], keys: { openai: 1, elevenlabs: 1, gemini: 1 }, calls: [
      { op: "previewLive", args: {}, replies: [bytes(mp3)] },
      { op: "previewLive", args: {}, replies: [] },
      { op: "previewLive", args: { text: "  Custom sample  ", voice: "cedar" }, replies: [bytes(mp3)] },
      { op: "previewLive", args: { provider: "gemini" }, replies: [jsonReply(geminiAnswer(small))] },
      { op: "previewLive", args: { provider: "elevenlabs", voice: "v_1" }, replies: [bytes(mp3)] },
      { op: "previewLive", args: { provider: "elevenlabs" }, replies: [jsonReply({ voices: [{ voice_id: "v_first" }] }), bytes(mp3)] },
      { op: "previewLive", args: { provider: "azure" }, replies: [] },
      { op: "previewLive", args: { voice: "bad voice!" }, replies: [] },
      { op: "previewLive", args: { text: long("x", 301) }, replies: [] },
      { op: "previewLive", args: { stop: true, id: "none" }, replies: [] },
      { op: "previewLive", args: { say: "hi", id: "none" }, replies: [] },
      { op: "previewLive", args: { provider: "codex", sdp: "v=0\r\n" }, replies: [] },
    ] },
    { name: "live preview without a choice", patches: [], keys: {}, calls: [{ op: "previewLive", args: {}, replies: [] }] },
    { name: "settings", patches: [], keys: {}, calls: [
      { op: "set", args: { stt: { provider: "openai", model: "whisper-1", language: "en" } }, replies: [] },
      { op: "set", args: { stt: { provider: "elevenlabs" } }, replies: [] },
      { op: "set", args: { tts: { provider: "openai", speed: 1.234, auto: true, voice: "alloy" } }, replies: [] },
      { op: "set", args: { tts: { speed: null } }, replies: [] },
      { op: "set", args: { tts: { speed: 5 } }, replies: [] },
      { op: "set", args: { tts: { auto: "yes" } }, replies: [] },
      { op: "set", args: { stt: { provider: "gemini" } }, replies: [] },
      { op: "set", args: { live: { provider: "openai" } }, replies: [] },
      { op: "set", args: { live: { provider: null } }, replies: [] },
      { op: "set", args: { live: { provider: "device" } }, replies: [] },
      { op: "set", args: { live: 4 }, replies: [] },
      { op: "set", args: { working: { level: "subtle" } }, replies: [] },
      { op: "set", args: { working: { level: null } }, replies: [] },
      { op: "set", args: { working: { level: "loud" } }, replies: [] },
      { op: "set", args: { providers: { openai: { baseUrl: "https://example.test/v1/" } } }, replies: [] },
      { op: "set", args: { providers: { openai: { baseUrl: "http://example.test/v1" } } }, replies: [] },
      { op: "set", args: { providers: { openai: { baseUrl: "" } } }, replies: [] },
      { op: "set", args: { providers: { azure: { kind: "other" } } }, replies: [] },
      { op: "set", args: { providers: { azure: { kind: "speech", region: "westus2", ttsDeployment: "a b" } } }, replies: [] },
      { op: "set", args: { providers: { azure: { kind: "speech", region: "westus2" } } }, replies: [] },
      { op: "set", args: { providers: { elevenlabs: { agentId: "agent_1" } } }, replies: [] },
      { op: "set", args: { providers: { elevenlabs: { agentId: "no good" } } }, replies: [] },
      { op: "set", args: { providers: { custom: { baseUrl: "http://localhost:8080/v1" } } }, replies: [] },
      { op: "set", args: { providers: { custom: { baseUrl: "http://example.test/v1" } } }, replies: [] },
      { op: "set", args: { providers: { nothing: { x: 1 }, local: { x: 1 } } }, replies: [] },
      { op: "set", args: { providers: { openai: 4 } }, replies: [] },
      { op: "set", args: "x", replies: [] },
      { op: "setKey", args: { provider: "openai", key: "  sk-abcd  " }, replies: [] },
      { op: "setKey", args: { provider: "openai", key: "ab" }, replies: [] },
      { op: "setKey", args: { provider: "openai", key: "a b c d" }, replies: [] },
      { op: "setKey", args: { provider: "local", key: "abcd" }, replies: [] },
      { op: "setKey", args: { provider: "gemini", key: "abcd" }, replies: [] },
      { op: "set", args: { providers: { openai: { baseUrl: "https://moved.example.test/v1" } } }, replies: [] },
      { op: "setKey", args: { provider: "gemini", key: null }, replies: [] },
      { op: "setKey", args: { provider: "gemini", key: 5 }, replies: [] },
    ] },
  ];
  const cases = [];
  for (const scenario of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), "bk-voice-prov-"));
    const queue = [];
    let seen = [];
    const fetch = async (url, init = {}) => {
      const body = init.body;
      let shown;
      if (typeof body === "string") shown = { text: body };
      else if (body instanceof FormData) {
        const parts = [];
        for (const [name, value] of body.entries()) {
          if (typeof value === "string") parts.push({ name, value });
          else parts.push({ name, file: value.name, type: value.type, size: value.size, sha: sha(Buffer.from(await value.arrayBuffer())) });
        }
        shown = { form: parts };
      } else shown = "empty";
      seen.push({ method: init.method ?? "GET", url, headers: Object.entries(init.headers ?? {}), body: shown });
      const reply = queue.shift();
      if (!reply || reply.throw) throw new Error("unreachable");
      const data = reply.blob !== undefined ? Buffer.from(blobs[reply.blob], "base64") : reply.text ?? "";
      return new Response(data.length === 0 ? null : data, { status: reply.status ?? 200, headers: reply.headers ?? {} });
    };
    const voice = new voiceMod.Voice({ dir, protect: (text) => text, reveal: (text) => text, fetch, now: () => 1_700_000_000_000 });
    const setup = [];
    for (const patch of scenario.patches) voice.set(patch);
    for (const [provider] of Object.entries(scenario.keys)) voice.setKey(provider, KEYS[provider]);
    const calls = [];
    for (const call of scenario.calls) {
      queue.length = 0;
      queue.push(...call.replies);
      seen = [];
      const a = deep(call.args);
      const outcome = await (async () => {
        try {
          if (call.op === "transcribe") {
            const done = await voice.transcribe({ audio: new Uint8Array(Buffer.from(blobs[a.audio], "base64")), format: a.format, language: a.language, fallbackLocal: a.fallbackLocal, expect: a.expect });
            return { value: done };
          }
          if (call.op === "speak") {
            const done = await voice.speak({ text: a.text, voice: a.voice, speed: a.speed, override: a.override, samples: a.samples });
            return { value: { format: done.format, size: done.audio.length, sha: sha(done.audio) } };
          }
          if (call.op === "options") return { value: await voice.options(a.kind, a.provider, a.model) };
          if (call.op === "live") {
            const done = await voice.live({ provider: a.provider, sdp: a.sdp, instructions: a.instructions, voice: a.voice, tools: a.tools, firstMessage: a.firstMessage, override: a.override });
            return { value: { ...done, id: /^live-[\w-]{12}$/.test(done.id) ? "live-*" : done.id } };
          }
          if (call.op === "previewLive") {
            const done = await voice.previewLive({ provider: a.provider, voice: a.voice, text: a.text, say: a.say, id: a.id, stop: a.stop, sdp: a.sdp, override: a.override });
            return { value: done.audio ? { kind: done.kind, format: done.format, size: done.audio.length, sha: sha(done.audio) } : done };
          }
          if (call.op === "destination") {
            const done = voice.sttDestination({ fallbackLocal: a.fallbackLocal });
            return { value: { provider: done.provider, target: done.target.startsWith("sha256:") ? "sha256:*" : done.target } };
          }
          if (call.op === "set") {
            voice.set(a);
            return { value: voice.settings() };
          }
          if (call.op === "setKey") {
            voice.setKey(a.provider, a.key);
            return { value: voice.settings() };
          }
          throw new Error("unknown op");
        } catch (error) {
          return { error: String(error?.message ?? error) };
        }
      })();
      calls.push({ op: call.op, args: call.args, replies: call.replies, out: { ...outcome, requests: seen } });
    }
    let file = null;
    try {
      file = JSON.parse(readFileSync(join(dir, "voice.json"), "utf8"));
    } catch {
      file = null;
    }
    voice.close();
    rmSync(dir, { recursive: true, force: true });
    cases.push({ in: { name: scenario.name, patches: scenario.patches, keys: Object.keys(scenario.keys), calls: calls.map(({ op, args, replies }) => ({ op, args, replies })) }, out: { calls: calls.map((call) => call.out), file } });
  }
  write("providers", { scenarios: cases, keys: KEYS, blobs });
}

rmSync(mkdtempSync(join(tmpdir(), "bk-voice-gen-")), { recursive: true, force: true });

// Whether the guard says the same in both languages, and before and after a change to how its patterns
// run. Makes a large set of texts from the guard's own patterns: what each one matches, the same with
// something small changed, other alphabets, curly quotes, emoji, and long texts. Then writes them down
// with JavaScript's answers. No text of it is kept in the repository: many look like real secrets.
//
//   node same.mjs <folder>
//   BOTKINS_SAME_DIR=<folder> cargo test --release -p bk-memory --test cost -- --ignored the_guard
//   node same.mjs <folder> compare javascript rust
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mod } from "./lib.mjs";

const [dir, command, one, two] = process.argv.slice(2);
const FIELDS = ["secret or id", "sensitive", "instruction", "scrubbed", "scrubbed before disk", "feed", "places left out", "import", "addresses", "verdict"];
if (command === "compare") {
  const lines = (name) => readFileSync(join(dir, name), "utf8").trimEnd().split("\n");
  const [texts, a, b] = [lines("texts.jsonl"), lines(`${one}.jsonl`), lines(`${two}.jsonl`)];
  if (a.length !== texts.length || b.length !== texts.length) throw new Error("not the same number of answers");
  const differ = {};
  let shown = 0;
  let count = 0;
  for (const [at, text] of texts.entries()) {
    if (a[at] === b[at]) continue;
    count++;
    const [x, y] = [JSON.parse(a[at]), JSON.parse(b[at])];
    for (const [i, name] of FIELDS.entries()) {
      if (JSON.stringify(x[i]) === JSON.stringify(y[i])) continue;
      differ[name] = (differ[name] ?? 0) + 1;
      if (shown++ < 200) console.log(name, text.slice(0, 160), "|", JSON.stringify(x[i])?.slice(0, 120), "|", JSON.stringify(y[i])?.slice(0, 120));
    }
  }
  console.log(`${one} and ${two}: ${count} of ${texts.length} texts differ`, differ);
  process.exit(0);
}

const guard = await mod("continuity-guard.mjs");
const { scrub } = await mod("hill-climber.mjs");
const answers = (text) => {
  const urls = new Set();
  guard.extractUrls(text, urls);
  const verdict = guard.continuityGuard(text);
  return [
    guard.findSecretOrId(text) ?? null,
    guard.detectSensitiveKind(text).categories,
    guard.findInstructionInjection(text, { singleLine: false }) ?? null,
    guard.scrubText(text, { multiline: true }),
    scrub(text),
    guard.isSensitiveText(text),
    guard.stripPreciseLocationLines(text),
    guard.sanitizeOutboundImportText(text),
    [...urls],
    [verdict.ok, verdict.reason ?? null, verdict.text ?? null],
  ];
};

// Every pattern the guard runs over a text that none of them matches.
const patterns = new Map();
const ways = ["test", "exec", Symbol.replace, Symbol.match, Symbol.matchAll];
const own = ways.map((name) => RegExp.prototype[name]);
for (const [i, name] of ways.entries())
  RegExp.prototype[name] = function (...args) {
    patterns.set(String(this), this.source);
    return own[i].apply(this, args);
  };
answers("Tea is nice.");
for (const [i, name] of ways.entries()) RegExp.prototype[name] = own[i];

let seed = 20261224;
const random = (n) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};
const pick = (list) => list[random(list.length)];
const ANY = [..."abcXYZ019 _-.,:;!?/@#$%&()[]{}<>'\"\t\nséÄßЖ中😀\u00a0’“"];

/** A text that a pattern matches, or nearly: what stands beside a match is left out. */
function sample(source) {
  let at = 0;
  const chars = [...source];
  const escape = (c, inClass) => {
    if (c === "d") return pick([..."0123456789"]);
    if (c === "w") return pick([..."abzAZ09_"]);
    if (c === "s") return pick([" ", " ", " ", "\t", "\n", "\u00a0"]);
    if (c === "S") return pick([..."aZ0.=é"]);
    if (c === "D" || c === "W") return pick([..." -.é"]);
    if (c === "b" || c === "B") return "";
    if (c === "p" || c === "P") {
      while (chars[at - 1] !== "}") at++;
      return "a";
    }
    if (c === "n") return "\n";
    if (c === "r") return "\r";
    if (c === "t") return "\t";
    if (c === "u" || c === "x") {
      const size = c === "u" ? 4 : 2;
      const hex = chars.slice(at, at + size).join("");
      at += size;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    return inClass || c;
  };
  const set = () => {
    const negated = chars[at] === "^" && ++at > 0;
    const parts = [];
    while (chars[at] !== "]") {
      const from = chars[at] === "\\" ? ((at += 2), escape(chars[at - 1]) || chars[at - 1]) : chars[at++];
      if (chars[at] === "-" && chars[at + 1] !== "]") {
        at++;
        const to = chars[at] === "\\" ? ((at += 2), escape(chars[at - 1])) : chars[at++];
        const [low, high] = [from.codePointAt(0), to.codePointAt(0)];
        parts.push(String.fromCodePoint(low + random(high - low + 1)), String.fromCodePoint(low), String.fromCodePoint(high));
      } else parts.push(from);
    }
    at++;
    if (!negated) return pick(parts);
    return pick(ANY.filter((c) => !parts.includes(c)));
  };
  const all = () => {
    const ways = [""];
    while (at < chars.length && chars[at] !== ")") {
      if (chars[at] === "|") {
        at++;
        ways.push("");
        continue;
      }
      const begun = at;
      let made = atom();
      let [low, high] = [1, 1];
      if (chars[at] === "*") [low, high] = [0, 6];
      else if (chars[at] === "+") [low, high] = [1, 6];
      else if (chars[at] === "?") [low, high] = [0, 1];
      else if (chars[at] === "{" && /^\{\d/.test(chars.slice(at, at + 2).join(""))) {
        const [whole, a, comma, b] = /^\{(\d+)(,?)(\d*)\}/.exec(chars.slice(at).join(""));
        low = Number(a);
        high = b ? Number(b) : comma ? low + 6 : low;
        at += whole.length - 1;
      } else at--;
      at++;
      if (low !== 1 || high !== 1) {
        if (chars[at] === "?") at++;
        const end = at;
        // One less or one more than the pattern takes, now and then.
        const times = Math.max(0, low + random(high - low + 1) + (random(12) === 0 ? pick([-1, 1]) : 0));
        made = "";
        for (let i = 0; i < times; i++) {
          at = begun;
          made += atom();
        }
        at = end;
      }
      ways[ways.length - 1] += made;
    }
    return pick(ways);
  };
  const atom = () => {
    const c = chars[at++];
    if (c === "\\") return escape(chars[at++]);
    if (c === "[") return set();
    if (c === "(") {
      const kind = /^\?(?:[:=!]|<[=!]|<\w+>)/.exec(chars.slice(at, at + 24).join(""))?.[0] ?? "";
      at += kind.length;
      const inside = all();
      at++;
      return /[=!]$/.test(kind) && random(6) > 0 ? "" : inside;
    }
    if (c === "^" || c === "$") return "";
    if (c === ".") return pick([..."aZ0 é"]);
    return c;
  };
  return all();
}

const BESIDE = ["", "", "", " ", "\n", "a", "Z", "0", "_", "-", ".", "'", "’", "“", "(", "é", "Ж", "中", "😀", "\u00a0", "\u0301", "İ", "=", ":", "/", "\r\n"];
const WORDS = "the quick brown fox likes tea with Ada on Monday at 9:30 über naïve чай 茶 ☕ and don’t “forget” 12 cups of it; see notes/plan.md (v2) 3.14 e-mail".split(" ");
const filler = (size) => {
  let out = "";
  while (out.length < size) out += pick(WORDS) + pick([" ", " ", " ", ", ", ". ", "\n"]);
  return out;
};
const changed = (text) => {
  const chars = [...text];
  const where = random(chars.length || 1);
  switch (random(12)) {
    case 0:
      chars.splice(where, 1);
      break;
    case 1:
      chars.splice(where, 0, chars[where] ?? "");
      break;
    case 2:
      chars[where] = pick(ANY);
      break;
    case 3:
      chars.splice(where, 0, pick(ANY));
      break;
    case 4:
      return text.toUpperCase();
    case 5:
      return text.toLowerCase();
    case 6:
      return text.replaceAll("'", "’").replaceAll('"', "“").replaceAll("-", "–");
    case 7:
      return text.replaceAll(" ", pick(["\u00a0", "  ", "\n", "\t", "\u2003"]));
    case 8:
      return text.replace(/\d/, (digit) => String.fromCharCode(0x0660 + Number(digit)));
    case 9:
      return text.replace(/[aeo]/, (letter) => ({ a: "а", e: "é", o: "о" })[letter]);
    case 10:
      return chars.slice(0, where).join("") + "\n" + chars.slice(where).join("");
    default:
      break;
  }
  return chars.join("");
};

const texts = new Set(["", " ", "\n"]);
const put = (text) => text.isWellFormed() && texts.add(text);
for (const source of patterns.values()) {
  for (let round = 0; round < 60; round++) {
    const made = sample(source);
    put(made);
    put(pick(BESIDE) + made + pick(BESIDE));
    for (let i = 0; i < 5; i++) put(pick(BESIDE) + changed(made) + pick(BESIDE));
    put(`${filler(random(120))}${changed(made)}${pick(BESIDE)}${filler(random(120))}`);
    if (round % 12 === 0) put(`${filler(8_000 + random(56_000))}${pick(BESIDE)}${made}${pick(BESIDE)}${filler(random(4_000))}`);
  }
}
for (const word of ["a", "a.", "you must ", "1 ", "12.3456, ", "- ", "token", "\n", "{{", "ignore ", "https://a.b/?", "street 1 ", "é", "😀"]) put(word.repeat(Math.ceil(4_000 / word.length)));
for (let i = 0; i < 1_000; i++) put(filler(1 + random(400)));
// Numbers as long as a card's, half of them with the last digit a real card would have.
for (let i = 0; i < 600; i++) {
  const digits = Array.from({ length: 12 + random(8) }, () => random(10));
  const sum = digits.toReversed().reduce((total, digit, at) => total + (at % 2 ? digit : digit * 2 - (digit > 4 ? 9 : 0)), 0);
  const between = pick(["", " ", "-", "  "]);
  const card = [...digits, i % 2 ? random(10) : (10 - (sum % 10)) % 10].map((digit, at) => (at && at % 4 === 0 ? between : "") + digit).join("");
  put(`${filler(random(40))}${pick(BESIDE)}${card}${pick(BESIDE)}${filler(random(40))}`);
}

mkdirSync(dir, { recursive: true });
const list = [...texts];
writeFileSync(join(dir, "texts.jsonl"), list.map((text) => JSON.stringify(text)).join("\n") + "\n");
const found = new Map();
const lines = list.map((text) => {
  const said = answers(text);
  for (const what of [said[0], said[2], ...said[1], said[5] ? "feed" : null, said[9][0] ? "kept" : null]) if (what) found.set(what, (found.get(what) ?? 0) + 1);
  return JSON.stringify(said);
});
writeFileSync(join(dir, "javascript.jsonl"), lines.join("\n") + "\n");
console.log(`${patterns.size} patterns, ${list.length} texts, the longest ${Math.max(...list.map((text) => text.length))}`);
console.log(Object.fromEntries([...found].sort()));

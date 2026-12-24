// Runs the steps of compare-script.json on the JavaScript host's engine against a page server that the
// Rust test started, and writes what each step answered (made comparable) to stdout as one JSON list.
// The Rust test runs the same steps on its engine and compares. Usage: node compare.mjs <base url> <out file>
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const { NativeBrowserEngine } = await import(join(root, "desktop/desktop/browser/native-engine.mjs"));
const { findChromiumExecutable } = await import(join(root, "desktop/desktop/browser/chromium.mjs"));
const [base, outFile] = process.argv.slice(2);
const script = JSON.parse(readFileSync(join(here, "compare-script.json"), "utf8"));
const exe = findChromiumExecutable();
if (!exe) {
  writeFileSync(outFile, "null");
  process.exit(0);
}
const shots = mkdtempSync(join(tmpdir(), "botkins-compare-"));
const engine = new NativeBrowserEngine({
  executable: exe,
  displayMode: "headless",
  persist: false,
  allowPrivate: true,
  idleMs: 120_000,
  saveScreenshot: async (bytes) => {
    const file = join(shots, "shot.jpg");
    writeFileSync(file, bytes);
    return file;
  },
});

// What changes from one run to the next, or from one engine to the other, is left out: the numbers of tabs
// and refs are what the steps made, and times and paths belong to the run.
const VOLATILE = new Set(["elapsedMs", "durationMs", "ms", "waitedMs", "path", "bytes", "at", "ts", "time"]);
function normal(value) {
  if (typeof value === "string") return value.split(base).join("{base}");
  if (Array.isArray(value)) return value.map(normal);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, held] of Object.entries(value)) {
      if (held === undefined || VOLATILE.has(key)) continue;
      out[key] = normal(held);
    }
    return out;
  }
  return value;
}

let tab = null;
let elements = [];
const resolveArg = (value) => {
  if (typeof value === "string") {
    if (value === "{tab}") return tab;
    if (value.startsWith("@")) {
      const [role, name] = value.slice(1).split("|");
      return elements.find((element) => element.role === role && element.name === name)?.ref ?? "e-missing";
    }
    return value.split("{base}").join(base);
  }
  if (Array.isArray(value)) return value.map(resolveArg);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, resolveArg(held)]));
  return value;
};

const results = [];
try {
  for (const step of script.steps) {
    const args = resolveArg(step.args);
    let out;
    try {
      out = { ok: await engine.call(step.name, args, { chatId: "chat-1" }) };
    } catch (error) {
      out = { error: String(error?.message ?? error) };
    }
    if (step.tab && out.ok?.tabId) tab = out.ok.tabId;
    if (step.refs) elements = out.ok?.elements ?? elements;
    results.push(normal(JSON.parse(JSON.stringify(out))));
  }
} finally {
  await engine.close();
  rmSync(shots, { recursive: true, force: true });
}
writeFileSync(outFile, JSON.stringify(results));

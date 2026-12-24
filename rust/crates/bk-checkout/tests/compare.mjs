// Runs the steps of compare-script.json on the JavaScript host's engine against the pages that the Rust test serves, and writes what each step
// answered (made comparable) to a file as one JSON list. The Rust test runs the same steps on its engine and compares.
// Usage: node compare.mjs <base url> <out file>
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

// What changes from one run to the next, or from one engine to the other, is left out. The revision of a checkout holds the random
// identities that the page script gives its nodes, so it is never the same twice.
const VOLATILE = new Set(["elapsedMs", "durationMs", "ms", "waitedMs", "path", "bytes", "at", "ts", "time", "checkoutRevision"]);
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

const kept = {};
let tab = null;
const at = (value, path) => (path ? path.split(".").reduce((held, key) => held?.[key], value) : value);
const resolveArg = (value) => {
  if (typeof value === "string") return value === "{tab}" ? tab : value.split("{base}").join(base);
  if (Array.isArray(value)) return value.map(resolveArg);
  if (value && typeof value === "object") {
    if ("$kept" in value) return structuredClone(at(kept[value.$kept], value.path));
    return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, resolveArg(held)]));
  }
  return value;
};

const entry = {
  payment_inspect: (args) => engine.paymentInspect(args),
  payment_card_fill: (args) => engine.paymentCardFill(args),
  payment_lpt_fill: (args) => engine.paymentLptFill(args),
  payment_shop_checkout: (args) => engine.paymentShopCheckout(args),
  payment_profile_fill: (args) => engine.paymentProfileFill(args),
  engine_close: async () => { await engine.close(); return { closed: true }; },
};

const results = [];
try {
  for (const step of script.steps) {
    const args = resolveArg(step.args ?? {});
    let out;
    try {
      const run = entry[step.name];
      out = { ok: run ? await run(args) : await engine.call(step.name, args, { chatId: "chat-1" }) };
    } catch (error) {
      out = { error: { message: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}) } };
    }
    if (step.tab && out.ok?.id) tab = out.ok.id;
    if (step.tab && out.ok?.tabId) tab = out.ok.tabId;
    if (step.keep) kept[step.keep] = out.ok;
    results.push(normal(JSON.parse(JSON.stringify(out))));
  }
} finally {
  await engine.close();
  rmSync(shots, { recursive: true, force: true });
}
writeFileSync(outFile, JSON.stringify(results));

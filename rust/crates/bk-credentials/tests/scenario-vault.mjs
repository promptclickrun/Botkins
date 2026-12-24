// Scenarios for the credential vault (desktop/desktop/vault.mjs): steps run against the real
// JavaScript with a fake keychain, and what each answered. The keychain wraps by reversing text, so
// the file shows which one opened it. Timestamps are left out of lists; ids are numbered.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ids } from "./scenario-credentials.mjs";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const reverse = (text) => [...text].reverse().join("");
/** The fake keychains a step may name. `old` is what only the earlier keychain entry opens. */
export function keychain(name) {
  if (name === "none") return undefined;
  if (name === "dead") return { wrap: (text) => "wrapped:" + reverse(text), unwrap: () => null };
  if (name === "failing") return { wrap: () => { throw new Error("keychain is locked"); }, unwrap: () => null };
  const open = (data) => (data.startsWith("wrapped:") ? reverse(data.slice(8)) : data.startsWith("old:") ? reverse(data.slice(4)) : null);
  return { wrap: (text) => "wrapped:" + reverse(text), unwrap: open, ...(name === "earlier" && { earlier: (data) => data.startsWith("old:") }) };
}

export async function runVault(Vault, scenario) {
  const root = mkdtempSync(join(tmpdir(), "botkins-vault-gen-"));
  const ids = new Ids(UUID);
  const file = join(root, "vault.json");
  let vault = new Vault(root, keychain(scenario.keychain ?? "none"));
  const quiet = console.error;
  console.error = () => {};
  const results = [];
  try {
    for (const raw of scenario.steps) {
      const step = ids.into(raw);
      let result;
      try {
        const value = (() => {
          switch (step.op) {
            case "put": return vault.put(step.secret, step.meta, step.id);
            case "get": return vault.get(step.ref);
            case "has": return vault.has(step.ref);
            case "remove": return vault.remove(step.ref);
            case "prune": return vault.prune(step.owner, new Set(step.keep));
            case "list": return vault.list().map(({ createdAt, updatedAt, ...rest }) => ({ ...rest, createdAt: typeof createdAt, updatedAt: typeof updatedAt, newer: updatedAt >= createdAt }));
            case "reset": return vault.reset();
            case "state": return { locked: vault.locked, reason: vault.reason ?? null, protection: vault.protection };
            case "reopen": vault = new Vault(root, keychain(step.keychain ?? scenario.keychain ?? "none")); return null;
            case "file": writeFileSync(file, step.text); return null;
            case "fileText": return readFileSync(file, "utf8").replace(/"(iv|tag|data)":"[^"]*"/g, '"$1":"…"').replace(/"createdAt":\d+/g, '"createdAt":0').replace(/"updatedAt":\d+/g, '"updatedAt":0');
            case "fileHas": return readFileSync(file, "utf8").includes(step.text);
            case "key": return Object.fromEntries(Object.entries(JSON.parse(readFileSync(file, "utf8")).key).map(([k, v]) => [k, typeof v === "string" ? v.replace(/:.*/s, ":…") + "/" + v.length : v]));
            case "keyFile": return existsSync(join(root, "vault.key"));
            case "mode": return (statSync(file).mode & 0o777).toString(8);
            case "retag": { const saved = JSON.parse(readFileSync(file, "utf8")); saved.key.data = saved.key.data.replace("wrapped:", "old:"); delete saved.key.botkins; writeFileSync(file, JSON.stringify(saved)); return null; }
            case "swap": { const saved = JSON.parse(readFileSync(file, "utf8")); [saved.entries[step.a], saved.entries[step.b]] = [saved.entries[step.b], saved.entries[step.a]]; writeFileSync(file, JSON.stringify(saved)); return null; }
            case "flip": { const saved = JSON.parse(readFileSync(file, "utf8")); const data = Buffer.from(saved.entries[step.id].data, "base64"); data[0] ^= 1; saved.entries[step.id].data = data.toString("base64"); writeFileSync(file, JSON.stringify(saved)); return null; }
            case "unreadable": return readdirSync(root).some((name) => /^vault\.unreadable-\d+\.json$/.test(name));
            default: throw new Error("unknown step " + step.op);
          }
        })();
        result = { value: ids.out(value) };
      } catch (error) {
        result = { error: ids.out(String(error?.message ?? error)) };
      }
      results.push(result);
    }
  } finally {
    console.error = quiet;
    rmSync(root, { recursive: true, force: true });
  }
  return { ...scenario, results };
}

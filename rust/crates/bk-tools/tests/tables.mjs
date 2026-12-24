// Writes src/tables.rs: the lists of desktop/desktop/tool-policy.mjs and link/device.mjs as Rust data.
// Run: node tests/tables.mjs > src/tables.rs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as policy from "../../../../desktop/desktop/tool-policy.mjs";
import { DEVICE_TOOLS } from "../../../../desktop/desktop/link/device.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../../../desktop/desktop/tool-policy.mjs"), "utf8");
const q = (s) => JSON.stringify(s);
const list = (name, items, doc) => `/// ${doc ?? `The ${name} of tool-policy.mjs.`}\n${""}pub const ${name}: &[&str] = &[${items.map(q).join(", ")}];\n`;
const hidden = (name) => {
  const m = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(source);
  return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
};
let out = "//! The lists of tool-policy.mjs and link/device.mjs, as data. Written by tests/tables.mjs: change it there.\n\n";
out += "/// A tool family: its id, label, description and the other names it goes by.\npub struct Family {\n    pub id: &'static str,\n    pub label: &'static str,\n    pub description: &'static str,\n    pub aliases: &'static [&'static str],\n}\n\n";
out += "/// The families in display order.\npub const TOOL_FAMILIES: &[Family] = &[\n";
for (const f of policy.TOOL_FAMILIES) out += `    Family { id: ${q(f.id)}, label: ${q(f.label)}, description: ${q(f.description)}, aliases: &[${(f.aliases ?? []).map(q).join(", ")}] },\n`;
out += "];\n\n";
out += "/// The family of each known tool, in the order tool-policy.mjs lists them.\npub const KNOWN_TOOL_FAMILIES: &[(&str, &str)] = &[\n";
for (const [k, v] of policy.KNOWN_TOOL_FAMILIES) out += `    (${q(k)}, ${q(v)}),\n`;
out += "];\n\n";
out += list("DEFAULT_ALWAYS_TOOLS", [...policy.DEFAULT_ALWAYS_TOOLS], "Core tools that default to \"always\".");
out += "\n" + list("VERIFIED_READ_ONLY_TOOLS", [...policy.VERIFIED_READ_ONLY_TOOLS].filter((n) => !DEVICE_TOOLS.some((t) => t.name === n && t.level === "read")), "Built-in tools verified as read-only (the phone's read tools are added by their level).");
out += "\n" + list("DEFAULT_OFF_FAMILIES", [...policy.DEFAULT_OFF_FAMILIES]);
for (const name of ["HELPER_RECORD_FAMILIES", "DISPATCH_CONTEXT_READS", "UNATTENDED_DENIED_TOOLS", "UNATTENDED_DENIED_FAMILIES", "NON_INTERACTIVE_DENIED_FAMILIES", "PANEL_REFRESH_DENIED_FAMILIES", "PANEL_REFRESH_DENIED_TOOLS", "OWNER_ONLY_FAMILIES", "OWNER_ONLY_TOOLS", "INBOX_TURN_TOOLS", "EXTERNAL_AGENT_TOOLS"]) {
  out += "\n" + list(name, hidden(name));
}
out += "\n/// What the phone's tools are: name, source and level (\"read\" or \"interact\").\npub const DEVICE_TOOLS: &[(&str, &str, &str)] = &[\n";
for (const t of DEVICE_TOOLS) out += `    (${q(t.name)}, ${q(t.source)}, ${q(t.level)}),\n`;
out += "];\n";
process.stdout.write(out);

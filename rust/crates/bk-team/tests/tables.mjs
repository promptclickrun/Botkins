// Writes src/tables.rs from the JavaScript tables:  node tests/tables.mjs > src/tables.rs
// The two tables are long and have no logic, so they are copied by this script and not by hand.
import { TEAM_METHODS, OWNER_DEVICE_ONLY } from "../../../../mobile/link-host/team.mjs";

const quote = (text) => JSON.stringify(text);
const lines = [];
lines.push("//! The tables of `authorize`: what each call needs, and which calls only an owner's own device makes.");
lines.push("//!");
lines.push("//! Written by `tests/tables.mjs` from the JavaScript tables (`TEAM_METHODS` and `OWNER_DEVICE_ONLY` in team.mjs).");
lines.push("");
lines.push("use crate::Policy::{self, Owner, Scope};");
lines.push("");
lines.push("/// What each call needs, in the order the JavaScript lists them.");
lines.push("pub(crate) static POLICY: &[(&str, Policy)] = &[");
for (const [name, value] of Object.entries(TEAM_METHODS)) {
  lines.push(value === "owner" ? `    (${quote(name)}, Owner),` : `    (${quote(name)}, Scope(${quote(value[0])}, ${quote(value[1])})),`);
}
lines.push("];");
lines.push("");
lines.push("/// Calls only an owner's own phone or computer makes, never a gadget.");
lines.push("pub(crate) static OWNER_DEVICE_ONLY: &[&str] = &[");
for (const name of OWNER_DEVICE_ONLY) lines.push(`    ${quote(name)},`);
lines.push("];");
process.stdout.write(lines.join("\n") + "\n");

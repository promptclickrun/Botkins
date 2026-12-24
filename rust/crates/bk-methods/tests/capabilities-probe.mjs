// Prints what runtime.mjs tells a device for the calls it is given on standard input: null for the link's own list, a list, or { each } for what each call missing takes away.
// It runs in a process of its own because runtime.mjs reads its switches from the environment when it loads.
import { readFileSync } from "node:fs";
const runtime = await import("../../../../desktop/desktop/runtime.mjs");
const { REMOTE_METHODS } = await import("../../../../mobile/link-host/methods.mjs");
const input = JSON.parse(readFileSync(0, "utf8"));
const answer = (methods) => runtime.linkCapabilities(methods === null ? REMOTE_METHODS : new Set(methods));
if (input && !Array.isArray(input)) {
  const out = {};
  const full = answer(null);
  for (const method of input.each) {
    const left = answer([...REMOTE_METHODS].filter((name) => name !== method));
    const lost = full.filter((name) => !left.includes(name));
    if (lost.length) out[method] = lost;
  }
  console.log(JSON.stringify(out));
} else {
  console.log(JSON.stringify({ link: answer(input), all: runtime.CAPABILITIES, spaceCalls: runtime.SPACE_CALLS, panelSqliteCalls: runtime.PANEL_SQLITE_CALLS }));
}
process.exit(0);

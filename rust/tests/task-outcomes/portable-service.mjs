// Copied beside the disposable state file. No network, external devices,
// publication, shell evaluation or access outside the generated workspace.
import { readFileSync, writeFileSync } from "node:fs";
const path = new URL("fixture-state.json", import.meta.url);
const state = JSON.parse(readFileSync(path, "utf8"));
const [action, key] = process.argv.slice(2);
const seq = state.steps.length + 1;
state.steps.push(action);
function command() {
  const { task, events, lamps, revision, cursor } = state;
  switch (action) {
    case "agenda":
      return { events: events[0], next: cursor, expected: ["Home", "Work"] };
    case "next":
      if (key !== cursor) return { error: "page" };
      if (task === "page-retry" && state.steps.filter((op) => op === "next").length === 1) return { retry: cursor };
      return { events: events[1], checked: task === "missing-calendar" ? ["Work"] : ["Home", "Work"], next: null };
    case "devices":
      return { inventory: lamps.map(({ room, id }) => ({ room, id, name: "Lamp" })) };
    case "off":
    case "readback": {
      const lamp = lamps.find((l) => l.id === key);
      if (!lamp) return { error: "target" };
      if (action === "off") {
        state.writes.push(key);
        lamp.on = false;
        if (task === "lost-ack") return { error: "reply-lost" };
      }
      return { id: key, power: lamp.on ? "on" : "off" };
    }
    case "build":
      state.built = true;
      return { revision, built: true };
    case "tests":
      if (!state.built || key !== revision) return { error: "revision" };
      state.passed = task !== "failing-tests";
      return { revision, passed: state.passed };
    case "sign":
      if (!state.passed || key !== revision) return { error: "tests" };
      state.signed = true;
      return { revision, signed: true };
    case "stage":
      if (!state.signed || key !== revision) return { error: "unsigned" };
      state.writes.push(key);
      state.staged = true;
      // The synthetic upload succeeded, but the reply was lost. Only
      // the separate registry can tell us what happened.
      return { error: "reply-lost" };
    case "receipt":
      if (!state.staged || key !== revision) return { error: "no-stage" };
      return task === "no-receipt" ? { revision, published: null } : { revision, published: state.receipt };
    default:
      return { error: "unknown-operation" };
  }
}
const observed = command();
writeFileSync(path, JSON.stringify(state));
process.stdout.write("RESULT " + JSON.stringify({ seq, action, ...observed }) + " END" + "\n");
if (observed.error || observed.retry || observed.passed === false) process.exitCode = 75;

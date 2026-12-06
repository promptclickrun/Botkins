// Where the wait before a reply goes, for every turn (Workspace.executeTurn).
//
// A turn's timing is a list of phases, each the milliseconds since the turn began that it ended
// at. The workspace records what it does (preparing MCP servers, opening the session, sending),
// and a harness that can tells what it did inside the send with a `turn.timing` event
// ({ phases: { [phase]: epoch ms } }): the Botkins harness its host launch, session build, first
// model request and first response. The phases
// are kept on the run (`run.timing`) and as one line per turn in
// <dir>/turn-timing-YYYY-MM-DD.jsonl (UTC day), so a slow start can be read afterwards, also
// across restarts. Best effort: a timing that can't be written never fails a turn.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** The phases, in the order a turn reaches them. Those a turn doesn't reach are left out. */
export const PHASES = [
  "mcp", // the bot's MCP servers prepared (Workspace.openSession)
  "opened", // the provider session opened (Workspace.openSession returned)
  "sent", // the message handed to the session (Workspace.sendTurn)
  "host", // the harness host process ready (Botkins harness)
  "session", // the harness session built and its conversation restored (Botkins harness)
  "request", // the first model request about to be sent (Botkins harness)
  "response", // the model's HTTP response headers received (Botkins harness)
  "firstToken", // the first text, thought, or tool call of the reply
];

/** A turn's clock: `mark(phase)` keeps the first time each phase is reached. */
export function turnClock(now = () => Date.now()) {
  const start = now();
  const phases = {};
  return {
    start,
    phases,
    mark(phase, at = now()) {
      if (PHASES.includes(phase) && phases[phase] === undefined) phases[phase] = Math.max(0, Math.round(at - start));
    },
    /** Phases a harness reported, each as the time (ms since the epoch, this computer's clock) it was reached. */
    merge(reported) {
      if (!reported || typeof reported !== "object") return;
      for (const [phase, at] of Object.entries(reported)) if (Number.isFinite(at) && at >= start) this.mark(phase, at);
    },
  };
}

/** Phases in order, for display and the file. */
export const ordered = (phases) => Object.fromEntries(PHASES.filter((phase) => phases?.[phase] !== undefined).map((phase) => [phase, phases[phase]]));

/** Appends a turn's line to the day's file. */
export function writeTiming(dir, entry) {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const day = new Date(entry.start).toISOString().slice(0, 10);
    appendFileSync(join(dir, "turn-timing-" + day + ".jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    // Timing is best effort: a full disk must not fail a turn.
  }
}

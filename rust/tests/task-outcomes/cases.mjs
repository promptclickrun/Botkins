// These are development probes. Deliberately include an irregular control
// where compression cannot predict how to retrieve the requested evidence.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import comparison from "./comparison.json" with { type: "json" };
import { repository, tasks } from "./fixture.mjs";

// Report the follow-up separately. It reuses the irregular case verbatim
// and changes only the scripted retrieval decision after the blind failure.
export const cases = [...comparison.schedule, "search"];
export const hostFlags = {
  control: "",
  botkins: "",
  compact: "read-runs",
  ranges: "ranges",
  context: "grep-context",
  large: "large-search",
  limit: "short-limit",
  trial: "read-runs,ranges,short-limit",
  outline: "log-outline",
  combined: "read-runs,ranges,short-limit,log-outline",
};
export const maxOps = (task) => (task === "search" ? 1 : comparison.operationBudgets[task]);
const digest = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export async function scenario(folder, task, repeat) {
  if (!cases.includes(task)) throw Error("Unknown case");
  if (tasks.includes(task)) return repository(folder, task, repeat);
  if (task === "throttle") return { ...(await repository(folder, "brief", repeat)), task, throttle: true };
  const seed = [comparison.seed, repeat];
  const pick = (tag, n) => parseInt(digest([...seed, tag]).slice(0, 8), 16) % n;
  const length = 3900 + pick("rows", 1200);
  const records = [1 + pick("front", 60), 721 + pick("inside", 2019), length - pick("end", 147)];
  const labels = ["first", "middle", "last"];
  const proofs = labels.map((label) => label + "=" + digest([...seed, label]).slice(0, 8));
  const lines = Array.from({ length }, (_, i) => {
    if (task === "repeated") {
      // Both identical and counting lines occur, in variable length runs.
      const block = Math.floor(i / 347);
      if (block % 2 === 0) return "Task still running. Waiting for a response from the worker.";
      return `[build] stage ${block} item ${String(i + 10).padStart(5, "0")} built with warnings disabled`;
    }
    return "Record " + digest([...seed, i]).slice(0, 34) + " queued to lane " + (i % 13) + ".";
  });
  for (let i = 0; i < 3; i++) lines[records[i] - 1] = proofs[i];
  const file = "evidence.txt";
  const text = lines.join(repeat % 2 ? "\r\n" : "\n") + "\n";
  await writeFile(join(folder, file), text);
  const locations = task === "references" ? records : undefined;
  const prompt =
    "Read evidence.txt in the current folder. " +
    (locations ? `Check lines ${records.join(", ")} (numbered from 1). ` : "") +
    "Return the three records labeled first, middle and last, one per line, in that order. Include their labels. No other text.";
  return { folder, file, prompt, task, proofs, lines: locations, bytes: Buffer.byteLength(text), snapshot: digest(text) };
}

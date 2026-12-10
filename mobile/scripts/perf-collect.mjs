#!/usr/bin/env node
// Collects what the app's measuring probe posts (src/dev/PerfProbe.tsx) and sums it by step.
//   node scripts/perf-collect.mjs [--port 8097] [--out perf.ndjson]
// scripts/perf-drive.sh is the script that drives the simulator through the run.
// The app posts one line a second to /perf. The script that drives the simulator posts
// /mark?name=<step> when a step begins and /mark?name=end when the run is over; the summary then
// prints, for each step, the share of late frames on the JS and UI threads, the longest gap, and
// (from a development bundle) how many React commits there were and their time.
// Start Metro with EXPO_PUBLIC_BOTKINS_PERF=1 so the probe is in the bundle.
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const arg = (name, fallback) => {
  const at = process.argv.indexOf("--" + name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const port = Number(arg("port", 8097));
const out = arg("out", "perf.ndjson");
writeFileSync(out, "");
const lines = [];
let step = "idle";
/** When each step began, in order: a step lasts until the next mark. */
const marks = [];

/** One step's numbers from its lines. */
export function summarize(rows, wallMs = 0) {
  const sum = (pick) => rows.reduce((total, row) => total + pick(row), 0);
  const max = (pick) => rows.reduce((worst, row) => Math.max(worst, pick(row)), 0);
  const pct = (late, frames) => (frames ? Math.round((1000 * late) / frames) / 10 : 0);
  const jsFrames = sum((r) => r.js.frames);
  const uiFrames = sum((r) => r.ui.frames);
  // A blocked JS thread posts late, so a step's length is taken from the clock, not from its line count.
  const seconds = wallMs ? wallMs / 1000 : rows.length;
  return {
    bundle: rows.length ? (rows.every((r) => r.dev === false) ? "release" : "development") : "",
    seconds: Math.round(seconds * 10) / 10,
    jsLatePct: pct(sum((r) => r.js.late), jsFrames),
    jsWorstMs: Math.round(max((r) => r.js.worst)),
    jsBlockedMs: Math.round(sum((r) => r.js.blocked ?? 0)),
    jsFps: seconds ? Math.round(jsFrames / seconds) : 0,
    uiLatePct: pct(sum((r) => r.ui.late), uiFrames),
    uiWorstMs: Math.round(max((r) => r.ui.worst)),
    uiBlockedMs: Math.round(sum((r) => r.ui.blocked ?? 0)),
    uiFps: seconds ? Math.round(uiFrames / seconds) : 0,
    commits: sum((r) => r.react.commits),
    commitMs: Math.round(sum((r) => r.react.ms)),
    worstCommitMs: Math.round(max((r) => r.react.worst)),
  };
}

function report() {
  const table = {};
  marks.forEach((mark, at) => {
    if (mark.name === "idle" || mark.name === "end") return;
    const until = marks[at + 1]?.t ?? Date.now();
    table[mark.name] = summarize(lines.filter((line) => line.step === mark.name), until - mark.t);
  });
  console.log(JSON.stringify(table, null, 2));
  return table;
}

const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (url.pathname === "/mark") {
      step = url.searchParams.get("name") ?? "idle";
      marks.push({ name: step, t: Date.now() });
      response.writeHead(200).end("ok");
      if (step === "end") {
        const table = report();
        writeFileSync(out.replace(/\.ndjson$/, "") + ".summary.json", JSON.stringify(table, null, 2));
        server.close();
      }
      return;
    }
    if (url.pathname === "/perf") {
      try {
        const line = { step, ...JSON.parse(body) };
        lines.push(line);
        appendFileSync(out, JSON.stringify(line) + "\n");
      } catch {}
      return void response.writeHead(204).end();
    }
    if (url.pathname === "/seen") return void response.writeHead(200).end(String(lines.length));
    // The route the app last said it was on, so the driver can tell that a tap took.
    if (url.pathname === "/where") return void response.writeHead(200).end(lines.at(-1)?.where ?? "");
    // "1" once the app has drawn at full rate for `need` seconds in a row (the last line is fresh): the
    // driver waits on this between steps, and how long it waited is that step's length.
    if (url.pathname === "/quiet") {
      const need = Number(url.searchParams.get("need")) || 3;
      const last = lines.slice(-need);
      const quiet = last.length === need && Date.now() - last[need - 1].t < 2500 && last.every((line) => line.step === step && line.js.frames >= 50 && line.ui.frames >= 50);
      return void response.writeHead(200).end(quiet ? "1" : "0");
    }
    response.writeHead(404).end();
  });
});
server.listen(port, "127.0.0.1", () => console.error("perf collector on " + port + ", writing " + out));

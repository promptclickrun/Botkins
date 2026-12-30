// What a rehearsal found: the pauses and who caused them, how long answers took, what didn't work,
// and the proof that nothing left the copy. Only names of methods, places in the code, counts and
// times are kept: nothing of what the copy holds.

/** Other work must not wait longer than this. The host's log names every hold of this length. */
export const PAUSE_MS = 250;
/** A request of a phone or a tablet must be answered within this. */
export const SLOW_ANSWER_MS = 2000;
/** A probe that waited less than this wasn't kept waiting. */
const WAITED_MS = 10;

const HELD = /(\d{4}-\d\d-\d\dT[\d:.]+Z).*?\[slow\] the state was held for (\d+) ms at (\S+) \(after a wait of (\d+) ms\)/;
const PARTS = /\[slow\] the parts took (\d+ ms: [\w .,;]+)/;
/** The host's own line for threads that did nothing else for long (from 2 s): no lock need be held. */
const STALL = /\[stall\] event loop blocked (\d+) ms/;

/** The holds, the breakdowns and the stalls a host's log has. */
export function readLog(lines) {
  const holds = [];
  const parts = [];
  const stalls = [];
  for (const line of lines) {
    const stalled = STALL.exec(line);
    if (stalled) stalls.push(Number(stalled[1]));
    const held = HELD.exec(line);
    if (held) holds.push({ end: Date.parse(held[1]), ms: Number(held[2]), at: held[3].replace(/^.*?crates\//, ""), waited: Number(held[4]) });
    const made = PARTS.exec(line);
    if (made) parts.push(made[1]);
  }
  return { holds, parts, stalls };
}

/**
 * The pauses: every hold of PAUSE_MS or more during which a probe waited, and every probe that
 * waited longer than that with no such hold to blame. `samples` are `[start, ms]` in time order,
 * `starved` `[when, ms]` of waits for a processor. A wait with no hold to blame in which the host
 * waited for a processor most of the time is `busy`: the computer's doing, not the host's.
 */
export function pausesOf(holds, samples, starved = []) {
  const pauses = [];
  const processor = (from, to) => Math.round(Math.min(to - from, starved.reduce((sum, [when, ms]) => (when > from && when <= to + 100 ? sum + ms : sum), 0)));
  const long = holds.filter((hold) => hold.ms >= PAUSE_MS).sort((a, b) => a.end - a.ms - (b.end - b.ms));
  const covered = new Set();
  let first = 0;
  for (const hold of long) {
    const [from, to] = [hold.end - hold.ms, hold.end];
    while (first < samples.length && samples[first][0] + samples[first][1] < from - 1000) first++;
    let waited = 0;
    for (let n = first; n < samples.length && samples[n][0] < to; n++) {
      const [start, ms] = samples[n];
      const overlap = Math.min(to, start + ms) - Math.max(from, start);
      if (overlap <= 0) continue;
      covered.add(n);
      waited = Math.max(waited, overlap);
    }
    if (waited >= WAITED_MS) pauses.push({ start: from, ms: hold.ms, at: hold.at, waited: Math.round(waited), processor: processor(from, to) });
  }
  samples.forEach(([start, ms], n) => {
    if (ms <= PAUSE_MS || covered.has(n)) return;
    const lost = processor(start, start + ms);
    pauses.push({ start, ms: Math.round(ms), at: "no single hold of " + PAUSE_MS + " ms", waited: Math.round(ms), processor: lost, busy: lost >= ms / 2 });
  });
  return pauses;
}

export function percentile(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;
}

const byTime = (values) => values.slice().sort((a, b) => a - b);
const seconds = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms) + " ms");
const table = (head, rows) => ["| " + head.join(" | ") + " |", "|" + head.map(() => "---").join("|") + "|", ...rows.map((row) => "| " + row.join(" | ") + " |")].join("\n");

/**
 * The verdict and the report of one rehearsal. `found`: { version, minutes, limit, data, loadStarted,
 * hosts: [{ name, log: [lines], samples, probeFailed }], answers: [{ what, ms, error }], checks:
 * [{ name, ok, said }], sealed: [...checks], cost: [[what, value]] }.
 */
export function judge(found) {
  const hosts = found.hosts.map((host) => {
    const { holds, parts, stalls } = readLog(host.log);
    return { ...host, parts, stalls, pauses: pausesOf(holds, host.samples, host.starved) };
  });
  const all = hosts.flatMap((host) => host.pauses.map((pause) => ({ ...pause, host: host.name, phase: pause.start < found.loadStarted ? "start" : "load" })));
  const pauses = all.filter((pause) => !pause.busy);
  const busy = all.length - pauses.length;
  const failed = [...found.checks, ...found.sealed].filter((check) => !check.ok);
  for (const host of hosts) {
    if (host.probeFailed || !host.samples.length) failed.push({ name: "Lock waits of the " + host.name + " host were measured", ok: false, said: host.probeFailed ?? "no probe answered" });
  }
  const broken = found.answers.filter((answer) => answer.error);
  const slow = found.answers.filter((answer) => !answer.error && /^(phone|tablet):/.test(answer.what) && answer.ms > SLOW_ANSWER_MS);
  for (const host of hosts.filter((host) => host.stalls.length)) {
    failed.push({ name: "The " + host.name + " host never stopped", ok: false, said: host.stalls.length + " [stall] lines, longest " + seconds(Math.max(...host.stalls)) });
  }
  const passed = !pauses.length && !failed.length && !broken.length && !slow.length;

  const holders = new Map();
  for (const pause of pauses) {
    const key = pause.host + " " + pause.at;
    const held = holders.get(key) ?? { host: pause.host, at: pause.at, start: 0, load: 0, longest: 0, waited: 0, processor: 0 };
    held[pause.phase]++;
    if (pause.ms > held.longest) held.processor = pause.processor;
    held.longest = Math.max(held.longest, pause.ms);
    held.waited = Math.max(held.waited, pause.waited);
    holders.set(key, held);
  }
  const ranked = [...holders.values()].sort((a, b) => b.longest - a.longest);

  const kinds = new Map();
  for (const answer of found.answers) {
    const kind = kinds.get(answer.what) ?? { times: [], errors: [] };
    if (answer.error) kind.errors.push(answer.error);
    else kind.times.push(answer.ms);
    kinds.set(answer.what, kind);
  }

  const out = ["# Release rehearsal: Botkins " + found.version + ": " + (passed ? "PASS" : "FAIL"), ""];
  out.push(found.data, "", "Load: " + found.minutes + " min. " + found.limit, "");
  out.push("## Pauses over " + PAUSE_MS + " ms in which other work waited", "");
  if (!ranked.length) out.push("None.");
  else {
    out.push(table(["Held by", "Host", "At start", "Under load", "Longest", "Other work waited", "Of the longest, waiting for a processor"], ranked.map((held) => ["`" + held.at + "`", held.host, held.start, held.load, seconds(held.longest), "up to " + seconds(held.waited), seconds(held.processor)])));
    for (const host of hosts.filter((host) => host.parts.length)) {
      const worst = host.parts.slice().sort((a, b) => parseInt(b) - parseInt(a)).slice(0, 3);
      out.push("", "What the longest holds for parts were spent on (" + host.name + " host):", "", ...worst.map((line) => "- " + line));
    }
  }
  if (busy) out.push("", busy + " more waits over " + PAUSE_MS + " ms had no single hold to blame while the host waited for a processor for most of them: the computer was busy. They don't fail the rehearsal.");
  out.push("", "## Waits for the workspace lock", "");
  out.push(table(["Host", "Probes", "p50", "p95", "p99", "Longest", "Over " + PAUSE_MS + " ms", "Time waited under load"], hosts.map((host) => {
    const load = host.samples.filter(([start]) => start >= found.loadStarted);
    const times = byTime(load.map(([, ms]) => ms));
    const lost = times.reduce((sum, ms) => sum + (ms > 50 ? ms : 0), 0);
    return [host.name, times.length, seconds(percentile(times, 50)), seconds(percentile(times, 95)), seconds(percentile(times, 99)), seconds(times.at(-1) ?? 0), times.filter((ms) => ms > PAUSE_MS).length, seconds(lost) + " in waits over 50 ms"];
  })));
  out.push("", "## Answer times", "");
  out.push(table(["What", "Times", "p50", "p95", "Longest", "Failed"], [...kinds].map(([what, kind]) => {
    const times = byTime(kind.times);
    const shown = (value) => (times.length ? seconds(value) : "-");
    return [what, times.length + kind.errors.length, shown(percentile(times, 50)), shown(percentile(times, 95)), shown(times.at(-1)), kind.errors.length];
  })));
  out.push("", "## Answers to a phone that took over " + seconds(SLOW_ANSWER_MS), "");
  const late = [...new Set(slow.map((answer) => answer.what))].map((what) => {
    const times = slow.filter((answer) => answer.what === what).map((answer) => answer.ms);
    return "- " + what + ": " + times.length + " times, longest " + seconds(Math.max(...times));
  });
  out.push(...(late.length ? late : ["None."]));
  const errors = [...kinds].flatMap(([what, kind]) => [...new Set(kind.errors)].slice(0, 3).map((error) => "- " + what + ": " + error));
  if (errors.length) out.push("", "What failed:", "", ...errors);
  const checks = (list) => list.map((check) => "- " + (check.ok ? "OK" : "FAIL") + ": " + check.name + (check.said ? " (" + check.said + ")" : ""));
  out.push("", "## Did it work", "", ...checks([...found.checks, ...failed.filter((check) => !found.checks.includes(check) && !found.sealed.includes(check))]));
  out.push("", "## Nothing left the copy", "", ...checks(found.sealed));
  if (found.cost?.length) out.push("", "## What the rehearsal cost this computer and the live host", "", ...found.cost.map(([what, value]) => "- " + what + ": " + value));
  return { passed, pauses, failed, broken: broken.length, holders: ranked, text: out.join("\n") + "\n" };
}

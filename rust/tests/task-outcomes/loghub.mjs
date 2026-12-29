// A separate transfer check. The scripted provider makes a fixed read, then
// acknowledges it. The scorer only sees the text actually returned to it.
// Never print, execute, upload or preserve the text of any source or error.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runHost } from "./botkins.mjs";
import { runCLI } from "./competitors.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import { suppliedText } from "./synthesis.mjs";
import { capture, fingerprint, protocol } from "./provenance.mjs";
import sources from "./loghub.json" with { type: "json" };

const base = ["control", "botkins", "oppi", "pi", "hermes", "codex", "openclaw"];
export const arms = { preview: [...base, "compact", "outline", "both"], positions: [...base, "ranges"] };
const host = { control: "", botkins: "", compact: "read-runs", outline: "log-outline", both: "read-runs,log-outline", ranges: "ranges" };
const files = Object.keys(sources).filter((name) => name !== "LICENSE");
const off = { gained: null, lost: null };
const success = (row) => row.status === "ok";

export function indexLines(text) {
  const rows = text.split(/\r?\n/);
  if (rows.at(-1) === "") rows.pop();
  const count = new Map();
  for (const s of rows) if (s.trim()) count.set(s, 1 + (count.get(s) ?? 0));
  const targets = [1, 5, 9].map((n) => Math.ceil((n * rows.length) / 10));
  const sample = targets.map((n) => rows[n - 1]);
  return {
    lines: rows.length,
    distinct: [...count.keys()],
    targets,
    sample,
    unambiguous: sample.every((s) => count.get(s) === 1) && new Set(sample).size === 3,
  };
}

export function observed(source, text) {
  const seen = new Set(source.distinct.filter((line) => text.includes(line)));
  return { seen, found: seen.size, hits: source.sample.filter((line) => seen.has(line)).length, unambiguous: source.unambiguous };
}
export function compareAvailability(before, after) {
  if (!before || !after) return off;
  return { gained: after.seen.difference(before.seen).size, lost: before.seen.difference(after.seen).size };
}

async function verified(root, file) {
  const body = await readFile(join(root, file));
  assert(createHash("sha256").update(body).digest("hex") === sources[file], "Unexpected Loghub source or license");
  return body;
}

async function run(source, body, mode, name, license) {
  const home = await mkdtemp(join(tmpdir(), "read-check-"));
  let server,
    status = "program",
    text = "";
  const located = mode === "positions";
  try {
    const folder = join(home, "work");
    // The license accompanies the collection. Each process sees only one
    // file of data and the license. No source content enters a prompt.
    const job = {
      folder,
      file: "evidence.txt",
      switches: host[name],
      task: located ? "references" : "wide",
      lines: located ? source.targets : undefined,
      prompt: located
        ? "Read the following lines of evidence.txt and acknowledge receipt. Lines " + source.targets.join(", ")
        : "Read evidence.txt once with the default options and acknowledge receipt.",
      synthesize: (_prompt, results) => {
        text = suppliedText(results);
        return { text: "Received." };
      },
    };
    await mkdir(folder);
    await writeFile(join(folder, "LICENSE"), license);
    await writeFile(join(folder, job.file), body);
    server = await fixture(job);
    const result = Object.hasOwn(host, name) ? await runHost(name, job, server, false) : await runCLI(name, home, job, server, false);
    if (result.timedOut) status = "timeout";
    else if (!result.code) status = "ok";
  } catch {
    status = "program";
  } finally {
    server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
  const all = server?.requests ?? [];
  const main = all.filter((r) => r.main);
  const calls = main.filter((r) => r.action).length,
    results = main.at(-1)?.results ?? 0;
  if (status === "ok") {
    if (server.error || !main.every((r) => r.model === model && r.effort === effort)) status = "provider";
    else if (!text || main.length !== calls + 1 || !calls || calls > (located ? 3 : 1) || results !== calls) status = "retrieval";
  }
  return { status, requests: all.length, bytes: all.reduce((sum, r) => sum + r.bytes, 0), calls, results, ...observed(source, text) };
}

const programFor = (name) => (name === "control" ? "control" : Object.hasOwn(host, name) ? "candidate" : name);

async function runnerDigest() {
  const inputs = await Promise.all([
    protocol(),
    ...["loghub.mjs", "loghub.json", "synthesis.mjs"].map((path) => fingerprint(fileURLToPath(new URL(path, import.meta.url)))),
  ]);
  return createHash("sha256").update(inputs.join("")).digest("hex");
}

async function replay(root) {
  assert(process.env.OUTCOMES_CONTROL && process.env.OUTCOMES_BOTKINS, "Supply both release builds");
  assert(!process.env.KEEP && !process.env.OUTCOMES_REFERENCE, "Use a temporary, unpriced workspace");
  const identify = () => capture([{ name: "rivals", script: "compare" }]);
  const { programs } = await identify(),
    scripts = await runnerDigest();
  const license = await verified(root, "LICENSE");
  for (const [i, file] of files.entries()) {
    const body = await verified(root, file);
    const source = indexLines(new TextDecoder("utf-8", { fatal: true }).decode(body));
    assert.equal(source.lines, 2000);
    for (const [mode, names] of Object.entries(arms)) {
      const at = i % names.length,
        batch = new Map();
      for (const name of [...names.slice(at), ...names.slice(0, at)]) batch.set(name, await run(source, body, mode, name, license));
      if (i === files.length - 1) {
        assert.deepEqual((await identify()).programs, programs);
        assert.equal(await runnerDigest(), scripts);
      }
      const original = batch.get("botkins");
      for (const [name, observation] of batch) {
        const { seen, ...row } = observation;
        const changes = success(original) && success(row) ? compareAvailability(original, observation) : off;
        console.log(
          JSON.stringify({
            file,
            digest: sources[file],
            mode,
            name,
            program: programs[programFor(name)],
            scripts,
            lines: source.lines,
            distinct: source.distinct.length,
            ...row,
            ...changes,
          }),
        );
      }
    }
  }
}

const integer = (v) => Number.isSafeInteger(v) && v >= 0;
export function report(rows) {
  const result = { programs: {}, scripts: rows[0]?.scripts },
    seen = new Set();
  const hash = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
  assert(hash(result.scripts), "missing runner identity");
  assert.equal(rows.length, files.length * Object.values(arms).reduce((n, s) => n + s.length, 0));
  for (const mode of Object.keys(arms)) {
    result[mode] = {};
    for (const name of arms[mode]) {
      const group = rows.filter((r) => r.mode === mode && r.name === name);
      assert.equal(group.length, files.length);
      const counts = {
        files: group.length,
        failures: {},
        compared: 0,
        more: 0,
        less: 0,
        linesGained: 0,
        linesLost: 0,
        observed: 0,
        available: 0,
        calls: 0,
        bytes: 0,
      };
      if (mode === "positions") Object.assign(counts, { complete: 0, ambiguous: 0, completeUnambiguous: 0 });
      result[mode][name] = counts;
      for (const r of group) {
        const id = JSON.stringify([mode, name, r.file]);
        assert(!seen.has(id) && files.includes(r.file) && r.digest === sources[r.file]);
        seen.add(id);
        assert.equal(r.scripts, result.scripts, "mixed test implementations");
        const program = programFor(r.name);
        assert(hash(r.program), "missing build");
        result.programs[program] ??= r.program;
        assert.equal(r.program, result.programs[program], "mixed builds");
        const reference = rows.find((x) => x.mode === mode && x.name === "botkins" && x.file === r.file);
        assert(reference && reference.unambiguous === r.unambiguous && reference.distinct === r.distinct);
        assert(r.lines === 2000 && typeof r.unambiguous === "boolean");
        assert([r.requests, r.calls, r.results, r.bytes, r.distinct, r.hits, r.found].every(integer));
        assert(r.distinct > 0 && r.distinct <= r.lines && r.found <= r.distinct && r.hits <= 3 && (!r.unambiguous || r.hits <= r.found));
        assert(["ok", "timeout", "program", "provider", "retrieval"].includes(r.status));
        counts.available += r.distinct;
        counts.bytes += r.bytes;
        counts.calls += r.calls;
        if (mode === "positions" && !r.unambiguous) counts.ambiguous++;
        if (success(r)) {
          assert(r.bytes > 0 && r.calls && r.results === r.calls && r.requests > r.calls && r.calls <= (mode === "positions" ? 3 : 1));
          counts.observed += r.found;
          if (mode === "positions" && r.hits === 3) {
            counts.complete++;
            if (r.unambiguous) counts.completeUnambiguous++;
          }
        } else counts.failures[r.status] = 1 + (counts.failures[r.status] ?? 0);
        if (!success(reference) || !success(r)) {
          assert(r.lost === null && r.gained === null);
          continue;
        }
        assert(integer(r.gained) && integer(r.lost) && r.lost <= reference.found && r.gained <= r.distinct - reference.found);
        assert.equal(r.found, reference.found - r.lost + r.gained);
        if (name === "botkins") assert.equal(r.gained + r.lost, 0);
        counts.compared++;
        counts.more += Number(r.gained > 0);
        counts.less += Number(r.lost > 0);
        counts.linesGained += r.gained;
        counts.linesLost += r.lost;
      }
    }
  }
  assert.notEqual(result.programs.control, result.programs.candidate);
  return result;
}

export async function readLogs(path) {
  const result = report(
    (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s)),
  );
  assert.equal(result.scripts, await runnerDigest(), "different log study implementation");
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, path, ...other] = process.argv.slice(2);
  assert(!other.length && command, "Supply a local Loghub folder or --report rows.jsonl");
  if (command === "--report" && path) console.log(JSON.stringify(await readLogs(path), null, 2));
  else {
    assert(!path && command !== "--report");
    await replay(command);
  }
}

// Replay first replies through the existing command and Link interfaces.
// Keep prompt and answer in memory. Never forward a tool call or log errors
// returned by a CLI, which could contain some of the conversation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHost } from "./botkins.mjs";
import { runCLI } from "./competitors.mjs";
import { effort, fixture, model } from "./fixture.mjs";
import { finite, quantile } from "./metrics.mjs";
import { capture, fingerprint, protocol } from "./provenance.mjs";
import { collectCases, plan } from "./transfer.mjs";

const arms = ["control", "botkins", "oppi", "pi", "hermes", "codex", "openclaw"];
const program = (arm) => (arm === "botkins" ? "candidate" : arm);
const file = fileURLToPath(import.meta.url);
const scripts = async () =>
  createHash("sha256")
    .update(await protocol())
    .update(await fingerprint(file))
    .update(await fingerprint(fileURLToPath(new URL("transfer.mjs", import.meta.url))))
    .digest("hex");

export function order() {
  const questions = plan().filter((row) => row.arm === "original" && row.mode === "reference");
  return questions.flatMap(({ id, domain }, i) => {
    const direction = Math.floor(i / arms.length) % 2 ? -1 : 1;
    return arms.map((_, position) => ({ id, domain, position, arm: arms[(i + arms.length + direction * position) % arms.length] }));
  });
}

export function carries(body, question) {
  return (body.messages ?? body.input).some(
    ({ role, content }) =>
      role === "user" && (Array.isArray(content) ? content.map((p) => p.text ?? "").join("") : String(content)).includes(question),
  );
}
const normalize = (s) => s.replaceAll("\r\n", "\n").trim();
const ms = (n) => (finite(n) ? Math.round(10 * n) / 10 : null);

export function observe(answer, prompt, result, server) {
  const calls = server?.requests ?? [];
  const main = calls.filter((r) => r.main);
  const first = main[0];
  const begin = result?.start - result?.setup;
  return {
    main: main.length,
    other: calls.length - main.length,
    bytes: calls.reduce((n, c) => n + c.bytes, 0),
    full: prompt,
    clean: !server?.error && calls.every((r) => finite(r.finished) && !r.action && !r.results),
    aligned: !!first && main.every((r) => r.model === model && r.effort === effort),
    exact: !!result && normalize(result.text) === normalize(answer),
    exit: result?.timedOut ? "timeout" : result?.code === 0 ? "ok" : "failed",
    totalMs: ms(result?.end - begin),
    firstMs: ms(first?.received - begin),
  };
}

export function outcome(row) {
  if (row.exit !== "ok") return row.exit;
  if (!row.clean || row.main !== 1 || !row.aligned || !row.full) return "request";
  return row.exact ? "delivered" : "text";
}

async function exercise({ arm }, { question, expected }) {
  const home = await mkdtemp(join(tmpdir(), "ordinary-"));
  let result,
    server,
    full = false;
  try {
    const folder = join(home, "work");
    await mkdir(folder);
    const job = {
      folder,
      prompt: question,
      switches: "",
      reply: (body) => {
        full = carries(body, question);
        return { text: expected[0] };
      },
    };
    server = await fixture(job);
    result = arm === "control" || arm === "botkins" ? await runHost(arm, job, server, false) : await runCLI(arm, home, job, server, false);
  } catch {
    // Count the failed launch even if no request reached the fixture.
  } finally {
    server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
  return observe(expected[0], full, result, server);
}

const integer = (x) => Number.isSafeInteger(x) && x >= 0;
export function summarize(rows) {
  const schedule = order();
  assert.equal(rows.length, schedule.length);
  const report = { scripts: rows[0].scripts, programs: {}, arms: {} };
  assert.match(report.scripts, /^[a-f0-9]{64}$/);
  for (const [i, row] of rows.entries()) {
    const { id, domain, position, arm } = row;
    assert.deepEqual({ id, domain, position, arm }, schedule[i]);
    assert.equal(row.scripts, report.scripts);
    report.programs[program(arm)] ??= row.program;
    assert.match(row.program, /^[a-f0-9]{64}$/);
    assert.equal(row.program, report.programs[program(arm)]);
    assert(["ok", "failed", "timeout"].includes(row.exit));
    assert([row.main, row.other, row.bytes].every(integer));
    assert([row.full, row.clean, row.aligned, row.exact].every((value) => typeof value === "boolean"));
    assert(row.main + row.other === 0 ? row.bytes === 0 : row.bytes > 0);
    assert([row.firstMs, row.totalMs].every((v) => v === null || finite(v)));
    if (outcome(row) === "delivered") assert(finite(row.firstMs) && finite(row.totalMs) && row.firstMs <= row.totalMs);
  }
  assert.notEqual(report.programs.control, report.programs.candidate);
  for (const arm of arms) {
    const all = rows.filter((r) => r.arm === arm);
    const pass = all.filter((r) => outcome(r) === "delivered");
    const statistics = (key) => {
      const xs = pass.map((row) => row[key]);
      return { median: quantile(xs, 0.5), p90: quantile(xs, 0.9) };
    };
    const failures = {};
    for (const row of all) {
      const status = outcome(row);
      if (status !== "delivered") failures[status] = (failures[status] ?? 0) + 1;
    }
    const sum = (k) => all.reduce((n, r) => n + r[k], 0);
    report.arms[arm] = {
      questions: all.length,
      delivered: pass.length,
      failures,
      main: sum("main"),
      other: sum("other"),
      requestBytes: sum("bytes"),
      totalMs: statistics("totalMs"),
      firstMs: statistics("firstMs"),
      bytes: statistics("bytes"),
    };
  }
  return report;
}

export async function readOrdinary(path) {
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  const report = summarize(lines.map((line) => JSON.parse(line)));
  assert.equal(report.scripts, await scripts(), "different first-reply implementation");
  return report;
}

if (process.argv[1] === file) {
  const [q, r] = process.argv.slice(2);
  if (q === "--report") {
    const report = await readOrdinary(r);
    console.log(JSON.stringify(report, null, 2));
  } else {
    const stamp = await scripts();
    const smoke = q === "--smoke";
    const lookup = smoke
      ? () => [{ question: "Could you send me the outline?", expected: ["Section one.\n\nSection two."] }]
      : await collectCases(q, r);
    const { programs } = await capture([{ name: "rivals", script: "ordinary" }]);
    for (const row of order().slice(0, smoke ? arms.length : undefined)) {
      const result = await exercise(row, lookup({ ...row, mode: "reference" })[0]);
      console.log(JSON.stringify({ ...row, ...(smoke && { id: 0 }), scripts: stamp, program: programs[program(row.arm)], ...result }));
    }
  }
}

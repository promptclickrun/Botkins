// A dry first request from each installed harness. The harness is gone
// before the model proposes anything. Only closed labels and counts leave.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, rename, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runHost } from "./botkins.mjs";
import { runCLI } from "./competitors.mjs";
import { fixture, model, effort, repository } from "./fixture.mjs";
import { dayWindow, prepareCalendar, prompts } from "./calendar-request.mjs";
import { envelope, propose, scoreFirst } from "./first-action.mjs";
import { firstProgress, firstKey } from "./first-report.mjs";
import { localServer } from "./local-model.mjs";
import spec from "./first-action.json" with { type: "json" };
import contract from "./contract.json" with { type: "json" };

process.env.TZ = contract.zone;
const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    resume: { type: "string" },
    area: { type: "string", multiple: true },
    harness: { type: "string", multiple: true },
    only: { type: "string", multiple: true },
  },
});
const areas = values.area ?? ["repository", "phone"];
const arms = values.harness ?? spec.harnesses;
assert(areas.every((k) => ["repository", "phone"].includes(k)));
assert(arms.every((k) => spec.harnesses.includes(k)));
assert(!values.resume || !values.check, "cannot resume a dry capture");
const previous = values.resume ? (await readFile(values.resume, "utf8")).trim() : "";
const { remaining, day } = firstProgress(previous ? previous.split("\n").map((line) => JSON.parse(line)) : []);
let selected = 0;
const solver = values.check ? null : await localServer(Number(process.env.OUTCOMES_FIRST_PORT ?? 16440), spec, 1800000);

async function capture(harness, task) {
  const home = await mkdtemp(join(tmpdir(), "first-choice-"));
  const folder = join(home, "work");
  let source, server;
  try {
    await mkdir(folder);
    const job = { folder, prompt: task.prompt, switches: task.variant === "hint" ? "tool-hint" : "" };
    if (task.kind === "calendar") {
      job.prepare = prepareCalendar(task.mode);
      job.title = "Calendar check";
    } else if (task.file) {
      const fixture = await repository(folder, "brief", task.index + 701);
      await rename(join(folder, fixture.file), join(folder, task.file));
    }
    job.reply = (body, results) => {
      assert.equal(results.length, 0, "unexpected previous tool use");
      if (!source) source = envelope(body);
      return { text: "Ready" };
    };
    server = await fixture(job);
    const result = ["control", "botkins"].includes(harness)
      ? await runHost(harness, job, server, false)
      : await runCLI(harness, home, job, server, false);
    const main = server.requests.filter((r) => r.main);
    if (values.check && server.error) console.error(server.error);
    assert(!server.error && !result.code && !result.timedOut && main.length === 1 && source, "capture failed for " + harness + "/" + task.key);
    const { wire, bytes, model: name, effort: level, action } = main[0];
    assert(!action && name === model && level === effort);
    if (task.kind === "calendar") {
      const names = source.tools.map((t) => t.function.name);
      assert.equal(
        names.some((n) => n === "execute" || n.endsWith("_execute")),
        task.mode === "code",
        "unexpected tool surface",
      );
    }
    return { source, folder, wire, bytes, auxiliary: server.requests.length - 1 };
  } finally {
    server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function trial(harness, task) {
  if (values.only && !values.only.includes(task.key)) return;
  selected++;
  const area = task.kind === "calendar" ? "phone" : "repository";
  const id = firstKey({ harness, area, key: task.key, mode: task.mode, variant: task.variant });
  if (!remaining.delete(id)) return;
  const { source, folder, wire, bytes, auxiliary } = await capture(harness, task);
  if (values.check) {
    console.log(
      JSON.stringify({
        harness,
        key: task.key,
        variant: task.variant,
        mode: task.mode,
        wire,
        bytes,
        auxiliary,
        hint: source.hint,
        functions: source.tools.length,
        inlineCatalog: source.inlineCatalog,
        shellAdapter: source.shellAdapter,
      }),
    );
    return;
  }
  const result = await propose(solver, source);
  const score = scoreFirst(result, source, { ...task, folder });
  console.log(
    JSON.stringify({
      harness,
      area,
      key: task.key,
      variant: task.variant,
      mode: task.mode,
      day: task.args?.from,
      wire,
      bytes,
      auxiliary,
      executed: 0,
      ...score,
    }),
  );
}
if (areas.includes("repository")) {
  const cases = [
    ...spec.read.map(([file, prompt], index) => ({ file, prompt, index, key: "read-" + (index + 1), kind: "read" })),
    ...spec.controls.map(([expected, prompt], index) => ({ expected, prompt, key: "control-" + (index + 1), kind: "read" })),
  ];
  for (const [i, task] of cases.entries()) {
    const at = i % arms.length;
    for (const arm of [...arms.slice(at), ...arms.slice(0, at)]) await trial(arm, task);
  }
}
if (areas.includes("phone")) {
  assert(arms.includes("botkins"));
  const { args } = dayWindow();
  if (day) assert.equal(args.from, day, "cannot mix calendar days on resume");
  for (const mode of spec.phone.modes) {
    for (const [i, key] of spec.phone.tasks.entries()) {
      const variants = i % 2 ? spec.phone.arms.slice().reverse() : spec.phone.arms;
      for (const variant of variants)
        await trial("botkins", {
          key,
          kind: "calendar",
          mode,
          variant,
          prompt: prompts[key],
          args,
          expected: key === "control" ? "Ready" : undefined,
        });
    }
  }
}
assert(selected > 0, "no matching first-action tasks");

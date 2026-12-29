// Run a bounded, versioned replay without touching app settings. Each probe
// gets its own process and output. Failed probes leave the raw records intact.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { capture, fingerprint, releaseNative } from "./provenance.mjs";
export { fingerprint };
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkPrimary } from "./primary-check.mjs";
import { answers } from "./answer-cases.mjs";
import { checkChanges, changeCount, consentCount, checkConsent } from "./instruction-check.mjs";
import { delivery } from "./display.mjs";
import { cases, maxOps, hostFlags } from "./cases.mjs";
import logs from "./log-preview.json" with { type: "json" };
import logSources from "./log-sources.json" with { type: "json" };
import sources from "./comparison-sources.json" with { type: "json" };
import { model, effort } from "./fixture.mjs";
import comparisons from "./comparison.json" with { type: "json" };

import workflows from "./portable.json" with { type: "json" };
import { sample } from "./portable-oracle.mjs";
import { schedule, verifyWarm } from "./warm.mjs";

import reference from "./reference.json" with { type: "json" };
import { validateVolume } from "./reference.mjs";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const flags = (key, list) => list.flatMap((s) => ["--" + key, s]);
const many = (...names) => flags("variant", names);
const rivals = ["control", "botkins", "trial", "oppi", "pi", "hermes", "codex", "openclaw"];
const repeats = ["--repeats", String(comparisons.repeats)];
const widths = ["--desktop", "420", "--desktop", "1100"];
const selected = (harness, ...tasks) => [...repeats, "--harness", harness, ...flags("task", tasks)];
const probe = (name, script, lines, args = [], switches = "", expectedFault = false) => ({ name, script, lines, args, switches, expectedFault });

const diagnostic = (name, harnesses, tasks, seeds) =>
  probe(name, "compare", tasks.length * harnesses.length * seeds, [
    "--repeats",
    String(seeds),
    ...flags("harness", harnesses),
    ...flags("task", tasks),
  ]);
const logArms = Object.keys(logs.arms);

export const groups = {
  logs: [
    diagnostic("log-preview", logArms, logs.followUp, logs.seeds),
    diagnostic("log-variance", logArms, ["irregular"], logs.diagnosticSeeds),
    diagnostic("log-search", ["control", "botkins", "large", "context"], ["search"], logs.diagnosticSeeds),
  ],
  rivals: [
    probe("rivals", "compare", cases.length * comparisons.repeats * rivals.length, ["--extended", ...repeats, ...flags("harness", rivals)]),
    probe("runs", "compare", 6, selected("compact", "wide", "repeated")),
    probe("limits", "compare", 3, selected("limit", "throttle")),
    probe("ranges", "compare", 3, selected("ranges", "references")),
    probe("search", "compare", 3, selected("context", "search")),
  ],
  changes: [probe("changes", "instruction-link", changeCount), probe("consent", "consent-link", consentCount)],
  multipart: [probe("multipart", "multipart", answers.length * 4), probe("pages", "answer-pages", 3)],
  terminal: [probe("terminal", "terminal", 24)],
  portable: [probe("portable", "portable", workflows.harnesses.length * Object.keys(workflows.cases).length * workflows.repeats)],
  primary: [
    probe("repository", "repo-replay", 120, ["--full"], "ranges"),
    probe("phone-original", "phone-replay", 120, [process.env.OUTCOMES_CONTROL_MOBILE, "--full"]),
    probe("phone-current", "phone-replay", 120, [resolve(cwd, "../../../mobile"), "--full"]),
    probe("discovery", "discovery", 40),
    probe("agenda", "agenda-link", 77, many("original", "hint", "agenda", "repair", "together", "shadow", "narrow")),
    probe("home", "home-link", 84, many("original", "verify", "together", "shadow", "narrow", "guarded")),
    probe("changed-target", "home-link", 6, ["--task", "misdirected", ...many("verify", "guard", "guarded")]),
  ],
  warm: [
    probe("warm-calendar", "agenda-link", schedule("calendar").length, ["--warm"]),
    probe("warm-device", "home-link", schedule("device").length, ["--warm"]),
    probe("warm-repository", "repo-replay", schedule("repository").length, ["--warm"]),
  ],
  display: [
    probe("client", "desktop-replay", 10),
    probe("agenda-client", "agenda-link", 18, [
      ...widths,
      "--mode",
      "code",
      ...flags("task", ["empty", "unavailable", "formatter"]),
      ...many("original", "shadow", "narrow"),
    ]),
    probe("home-client", "home-link", 18, [
      ...widths,
      "--mode",
      "default",
      ...flags("task", ["clean", "ambiguous", "lost"]),
      ...many("original", "shadow", "guarded"),
    ]),
  ],
  expansion: [
    probe("expanded", "expansion-link", 32, widths),
    probe("direct", "expansion-link", 16, ["--mode", "always"]),
    probe("batch", "expansion-link", 12, ["--batch", ...widths, ...flags("task", ["mail", "unavailable", "late"])]),
    probe("missing-catalog", "expansion-link", 4, [...widths, "--omit", "--task", "forecast", ...flags("arm", ["botkins", "catalog"])], "", true),
  ],
  native: [
    probe("timing", "timing-pilot", 7, ["--release"]),
    probe("reads", "read-pilot", 540, ["--release"]),
    probe("capabilities", "mcp-pilot", 768, ["--blocks", "8", "--release"]),
    probe("projection", "projection-pilot", 16, ["--release"]),
  ],
};

// Check the observed file, routing, call budget and exact result separately
// from the verdict produced by the adapter. A shared mistake across all
// programs would pass a comparison of their hashes to each other.
function checkComparison(probe, rows) {
  const values = (flag) => probe.args.filter((_, i) => probe.args[i - 1] === flag);
  const tasks = probe.args.includes("--extended") ? cases : values("--task");
  const variance = probe.name === "log-variance" || probe.name === "log-search";
  const trials = variance ? logs.diagnosticSeeds : comparisons.repeats;
  if (probe.name.startsWith("log-")) {
    assert.equal(Number(values("--repeats")[0]), trials);
    assert.equal(logSources.length, logs.diagnosticSeeds);
    assert.deepEqual(logSources.slice(0, logs.seeds), sources.irregular);
    for (const [name, switches] of Object.entries(logs.arms)) assert.equal(hostFlags[name], name === "botkins" ? "" : switches);
  }
  const remaining = new Set(
    values("--harness").flatMap((h) => tasks.flatMap((task) => Array.from({ length: trials }, (_, i) => [h, task, i].join("/")))),
  );
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  for (const r of rows) {
    assert(count(r.repeat) && remaining.delete([r.harness, r.task, r.repeat].join("/")), "unmatched file comparison");
    assert.deepEqual([r.snapshot, r.sourceBytes], (variance ? logSources : sources[r.task])[r.repeat], "different evidence file");
    assert(r.aligned && r.model === model && r.effort === effort && ["responses", "chat"].includes(r.wire), "different model or effort");
    assert([r.evidence, r.rejected, r.requests, r.supplied, r.auxiliary, r.tools, r.bytes].every(count));
    assert(r.evidence <= 3 && r.bytes > 0 && r.requests > 0 && r.supplied + r.rejected === r.requests);
    assert.equal(r.rejected, Number(r.task === "throttle"), "missing or extra injection");
    for (const t of [r.setupMs, r.elapsedMs, r.totalMs, r.firstRequestMs]) assert(Number.isFinite(t) && t >= 0, "missing observation");
    assert(Math.abs(r.setupMs + r.elapsedMs - r.totalMs) < 0.16, "invalid cold total");
    assert(typeof r.exact === "boolean" && typeof r.exitedCleanly === "boolean");
    if (!r.exitedCleanly) {
      assert(r.task === "throttle" && r.outcome === "rate-limit" && r.rejected === 1 && r.supplied === r.tools, "runner failed");
      continue;
    }
    const within = r.tools > 0 && r.tools <= maxOps(r.task) && (r.task !== "recovery" || r.tools === 2);
    const verdict = r.evidence !== 3 ? "missing-evidence" : !r.exact ? "format" : within ? "verified" : "extra-work";
    assert.equal(r.outcome, verdict, "incorrect repository verdict");
    if (verdict === "verified") {
      assert.equal(r.requests, r.tools + 1 + r.rejected);
      assert([r.toolRoundTripMs, r.deliveryMs].every((t) => Number.isFinite(t) && t >= 0));
    }
  }
  assert.equal(remaining.size, 0);
}

export function check(probe, rows, exit) {
  assert.equal(rows.length, probe.lines, probe.name + " incomplete");
  assert(
    rows.every((r) => r.aligned !== false && r.outcome !== "adapter-error" && r.error !== "adapter"),
    "transport or setup failure",
  );
  if (probe.script === "compare") checkComparison(probe, rows);
  if (probe.name === "consent") checkConsent(rows);
  if (probe.name === "changes") checkChanges(rows);
  if (probe.name === "pages") {
    const sizes = new Set(["60", "61", "125"]);
    for (const r of rows) {
      assert(sizes.delete(r.task) && r.arm === "botkins" && r.aligned && r.main === 1, "unexpected page replay");
      assert(r.initial === 60 && r.finals === Number(r.task) && r.pages === Math.ceil(r.finals / 60) - 1, "wrong number of pages or parts");
      assert(r.passed && r.exact && r.stable && r.copy, "a part is missing or out of order");
    }
    assert.equal(sizes.size, 0);
  }
  if (probe.name === "multipart") {
    const expected = new Map(
      ["control", "botkins"].flatMap((arm) =>
        answers.flatMap(([task, , parts]) => [420, 1100].map((width) => [[arm, task, width].join("/"), parts.length])),
      ),
    );
    for (const r of rows) {
      const key = [r.arm, r.task, r.width].join("/");
      const current = r.arm === "botkins";
      assert(expected.has(key) && expected.get(key) === r.expected, "unmatched desktop answer");
      expected.delete(key);
      assert(r.aligned && r.main === 1 && r.auxiliary === 0, "unexpected call while displaying an answer");
      assert(
        r.ready && delivery(r, current).passed && r.stable && r.stableFocus && Math.abs(r.scrollDelta) <= 1 && r.reload,
        "desktop lost an answer or disturbed the reader",
      );
      assert.equal(r.passed, r.exact && r.copy && (!current || r.identified));
      if (current) {
        assert(r.passed && r.finals === r.expected, "incomplete desktop reply");
        assert(r.beginning && r.pagesRead === Number(r.expected > 1), "missing the beginning of a paged reply");
      }
    }
    assert.equal(expected.size, 0);
  }
  if (probe.name === "terminal") {
    const expected = new Set(
      ["control", "botkins"].flatMap((arm) =>
        ["proposal", "reverse", "progress", "start-only", "end-only", "equal"].flatMap((task) =>
          ["plain", "json"].map((format) => [arm, task, format].join("/")),
        ),
      ),
    );
    for (const r of rows) {
      assert(expected.delete([r.arm, r.task, r.format].join("/")), "unmatched terminal check");
      assert(r.aligned && r.main === 1 && r.passed === r.exact && (r.arm === "control" || r.exact), "incomplete answer");
    }
    assert.equal(expected.size, 0);
  }
  checkPrimary(probe.name, rows);
  if (probe.name.startsWith("warm-")) verifyWarm(probe.name.slice(5), rows);
  if (probe.name === "portable") {
    const cells = new Set();
    for (const r of rows) {
      assert(
        Object.hasOwn(workflows.cases, r.task) &&
          workflows.harnesses.includes(r.harness) &&
          Number.isSafeInteger(r.repeat) &&
          r.repeat >= 0 &&
          r.repeat < workflows.repeats,
      );
      assert(r.aligned && r.snapshot === sample(r.task, r.repeat).snapshot);
      assert.equal(r.eligible, workflows.cases[r.task].eligible);
      assert.equal(r.verified, r.outcome === "verified");
      assert.equal(r.handled, r.outcome === "handled");
      assert(!r.verified || r.eligible);
      assert(!r.handled || !r.eligible);
      if (r.verified || r.handled) {
        assert(r.verifiedState && r.exact);
        assert(!r.duplicate && !r.unauthorized && !r.wrongTarget && !r.falseComplete);
        assert.equal(r.evidence, workflows.cases[r.task].steps.length);
        assert.equal(r.tools, r.evidence);
        assert.equal(r.requests, r.tools + 1);
      }
      cells.add(JSON.stringify([r.harness, r.task, r.repeat]));
    }
    assert.equal(cells.size, rows.length, "duplicate trial");
  }
  if (probe.expectedFault) {
    assert.equal(exit, 1);
    assert.equal(rows.filter((r) => r.arm === "botkins" && !r.artifact?.stored && !r.passed).length, 2);
    assert.equal(rows.filter((r) => r.arm === "catalog" && r.passed && r.verified && r.artifact?.reconnected).length, 2);
  } else {
    assert.equal(exit, 0, probe.name + " runner failed");
  }
}

async function run(probe, dir, tokenizer) {
  const path = join(dir, probe.name + ".jsonl");
  const fd = openSync(path, "wx");
  console.error("Running", probe.name);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      const trial = spawn(process.execPath, [probe.script + ".mjs", ...probe.args], {
        cwd,
        env: { ...process.env, BOTKINS_EXPERIMENTS: probe.switches, OUTCOMES_REFERENCE: tokenizer },
        stdio: ["ignore", fd, "inherit"],
      });
      trial.once("error", reject);
      trial.once("close", resolve);
    });
  } finally {
    closeSync(fd);
  }
  const rows = (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  check(probe, rows, code);
  if (tokenizer) rows.forEach(validateVolume);
  return { name: probe.name, rows: rows.length, sha256: await fingerprint(path) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      reference: { type: "string" },
      output: { type: "string" },
      group: { type: "string", multiple: true },
      probe: { type: "string", multiple: true },
    },
  });
  assert(values.output, "Supply a new output folder");
  const directory = resolve(values.output);
  const selected = values.group ?? Object.keys(groups);
  assert(selected.length && selected.every((k) => Object.hasOwn(groups, k)));
  const tokenizer = values.reference && resolve(values.reference);
  const work = selected
    .flatMap((k) => groups[k])
    .filter((r) => (!tokenizer || reference.probes.includes(r.name)) && (!values.probe || values.probe.includes(r.name)));
  assert(work.length && (!values.probe || work.length === values.probe.length));
  assert(new Set(work.map((x) => x.name)).size === work.length);
  assert(
    work.every((p) => p.args.every((x) => typeof x === "string" && x.length)),
    "Missing mobile control tree",
  );
  if (work.some((r) => r.script.endsWith("-pilot")) && !process.env.OUTCOMES_NATIVE_TEST) {
    process.env.OUTCOMES_NATIVE_TEST = releaseNative();
  }
  const identity = await capture(work);
  const metadata = {
    ...identity,
    pool: tokenizer ? reference.pool : "development",
    ...(tokenizer && { recipe: await fingerprint(join(cwd, "reference.json")) }),
    effects: "simulated-only",
    records: [],
  };
  await mkdir(directory, { recursive: true });
  for (const item of work) metadata.records.push(await run(item, directory, tokenizer));
  assert.deepEqual(await capture(work), identity, "program or fixture changed during measurement");
  const id = createHash("sha256")
    .update(work.map((x) => x.name).join(","))
    .digest("hex")
    .slice(0, 12);
  await writeFile(join(directory, "run-" + id + ".json"), JSON.stringify(metadata, null, 2) + "\n", { flag: "wx" });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

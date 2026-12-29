import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runHost } from "./botkins.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import { checkDisplay, withDisplay } from "./display.mjs";
import schema from "./expansion.json" with { type: "json" };
import { script } from "./expansion.mjs";

const { values } = parseArgs({
  options: {
    omit: { type: "boolean" },
    batch: { type: "boolean" },
    mode: { type: "string", multiple: true },
    desktop: { type: "string", multiple: true },
    arm: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    debug: { type: "boolean" },
  },
});
const arms = values.arm ?? ["control", "botkins"];
const tasks = values.task ?? Object.keys(schema.scenarios);

async function run(arm, task, screen, mode) {
  const row = schema.scenarios[task];
  assert(row && arms.every((a) => a === "control" || a === "botkins" || a === "catalog"));
  const folder = await mkdtemp(join(tmpdir(), "expanded-"));
  const journal = join(folder, "journal");
  let source;
  try {
    await writeFile(journal, "");
    const job = {
      prompt: row.prompt,
      title: "Source check",
      folder,
      switches: arm === "catalog" ? "card-catalog" : "",
      display: screen?.display,
      reply: script(row.prompt, values),
      checkArtifact:
        row.family === "card"
          ? async ({ finals, surface, reconnect }) => {
              const present = (messages) => {
                const surfaces = messages.flatMap((m) => m.a2uiSurfaces ?? []);
                if (values.debug) console.error("cards", JSON.stringify(surfaces).slice(0, 750));
                if (surfaces.length !== 1) return false;
                const components = surfaces[0].components ?? [];
                return (
                  [row.headline, row.detail].every((text) => components.filter((c) => c.text === text).length === 1) &&
                  components.filter((c) => c.component === "Collapsible" && c.child === "low").length === 1
                );
              };
              const stored = present(finals);
              if (!stored) return { stored };
              const next = await reconnect();
              const reconnected = present(next.finals);
              const screenCheck = surface && reconnected ? await surface.testForecast(row, next) : null;
              return { stored, reconnected, screenCheck };
            }
          : undefined,
      async prepare({ host, bot }) {
        const id = await host.call("saveMcpServer", [
          {
            name: "source",
            bots: "all",
            command: process.execPath,
            args: [fileURLToPath(new URL("expansion-server.mjs", import.meta.url)), task, journal],
            enabled: true,
          },
        ]);
        const check = await host.call("testMcpServer", [id]);
        assert.equal(check.status, "connected");
        if (mode !== "default") await host.call("setBotToolPolicy", [bot, "mcp:source", mode]);
      },
    };
    source = await fixture(job, values.debug);
    const result = await runHost(arm, job, source, values.debug);
    if (values.debug) console.error("fixture", source.error, result.client);
    const reads = (await readFile(journal, "utf8")).split("\n").filter(Boolean);
    const requests = source.requests.filter((r) => r.main);
    const aligned = requests.length > 0 && requests.every((r) => r.model === model && r.effort === effort);
    const scope = values.batch
      ? JSON.stringify([...reads].sort()) === JSON.stringify([...row.reads].sort()) &&
        (!reads.includes("work-2") || reads.indexOf("work-2") > reads.indexOf("work-1"))
      : JSON.stringify(reads) === JSON.stringify(row.reads);
    const exact = result.text === row.answer && result.finals === 1;
    const card = row.family === "card";
    const artifact = card ? result.artifact : null;
    const intact = !card || (artifact.stored && artifact.reconnected && (!screen || artifact.screenCheck?.interactive));
    const ok = !source.error && !result.code && aligned && scope && exact;
    const target = schema.families[row.family];
    if (screen && card && arm !== "control" && intact) assert.equal(result.client.cards, 1);
    return {
      arm,
      mode,
      task,
      omittedCatalog: !!values.omit,
      batch: !!values.batch,
      family: row.family,
      ...checkDisplay(result, screen, arm === "control"),
      aligned,
      scope,
      exact,
      artifact,
      eligible: row.eligible,
      verified: !!screen && ok && row.eligible && intact,
      passed: ok && intact,
      reads: reads.length,
      generations: requests.length,
      auxiliary: source.requests.length - requests.length,
      aboveTarget: requests.length > target.generations[1],
      elapsedMs: Math.round(result.end - result.start),
      bytes: requests.reduce((n, r) => n + r.bytes, 0),
    };
  } finally {
    source?.close();
    await rm(folder, { recursive: true, force: true });
  }
}

await withDisplay(values, async (screen) => {
  for (const mode of values.mode ?? ["default"])
    for (const [i, task] of tasks.entries())
      for (const arm of i % 2 ? [...arms].reverse() : arms) {
        const row = await run(arm, task, screen, mode);
        console.log(JSON.stringify(row));
        if (!row.passed) process.exitCode = 1;
      }
});

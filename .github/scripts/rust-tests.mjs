// Builds the Rust host's tests and runs them, several test programs at a time. `cargo test` runs one program after
// another, and there are more than six hundred, most of which wait more than they work.
//
//   node .github/scripts/rust-tests.mjs [--at-once 3] -- <what cargo is told, such as --workspace --locked>
//
// Run it in rust/. A program is started as cargo starts it: in its crate's folder, with as many threads as it takes by
// itself. What it prints is shown when it ends. The programs of ALONE have the computer to themselves at the end, and the
// examples in the documentation come last, by cargo.
//
// Some tests go by the clock, and fail now and then beside others. A program that fails there is run once more with the
// computer to itself, as every program was before, and that is the result that counts. The first failure is a warning.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** Crates whose tests drive a real Chrome: on a computer under load a page's own timers come late, which these tests go by. */
export const ALONE = ["bk-browser", "bk-checkout"];
/** A program that takes this long hangs. The longest takes two and a half minutes. */
const LIMIT = 6 * 60_000;

/** The test programs that cargo's messages name: [{ name, crate, file, folder }]. */
export function programs(messages) {
  return messages.filter((said) => said.reason === "compiler-artifact" && said.profile.test && said.executable).map((said) => {
    const folder = dirname(said.manifest_path), crate = said.manifest_path.split(/[/\\]/).at(-2);
    return { name: `${crate} ${said.target.kind[0] === "test" ? "tests/" : ""}${said.target.name}`, crate, file: said.executable, folder };
  });
}

/** Runs all of them, and once more by itself what failed beside others: [{ …result, again? }]. */
export async function runAll(list, atOnce, start) {
  const alone = (one) => ALONE.includes(one.crate);
  const beside = await sideBySide(list.filter((one) => !alone(one)), atOnce, async (one) => ({ one, result: await start(one, { beside: atOnce > 1 }) }));
  const failed = beside.filter(({ result }) => !result.ok);
  const settled = beside.filter(({ result }) => result.ok || atOnce <= 1).map(({ result }) => result);
  const again = atOnce > 1 ? await sideBySide(failed, 1, async ({ one }) => ({ ...(await start(one, {})), again: true })) : [];
  return [...settled, ...again, ...(await sideBySide(list.filter(alone), 1, (one) => start(one, {})))];
}

/** Goes through `list` with `atOnce` of them under way at a time. */
export async function sideBySide(list, atOnce, run) {
  const queue = [...list], results = [];
  await Promise.all(Array.from({ length: Math.max(1, atOnce) }, async () => {
    for (let next; (next = queue.shift()); ) results.push(await run(next));
  }));
  return results;
}

async function build(told) {
  const cargo = spawn("cargo", ["test", ...told, "--no-run", "--message-format=json-render-diagnostics"], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((done, failed) => cargo.on("close", done).on("error", failed));
  const messages = [];
  for await (const line of createInterface({ input: cargo.stdout })) if (line.startsWith("{")) messages.push(JSON.parse(line));
  const code = await ended;
  if (code !== 0) process.exit(code || 1);
  return programs(messages);
}

/** Runs one program and shows what it said: { name, ok, seconds, passed }. */
export function run({ name, crate, file, folder }, { limit = LIMIT, say = console.log, beside = false } = {}) {
  const start = Date.now();
  return new Promise((done) => {
    const libraries = [dirname(file), process.env.LD_LIBRARY_PATH].filter(Boolean).join(delimiter);
    const child = spawn(file, [], { cwd: folder, env: { ...process.env, CARGO_MANIFEST_DIR: folder, CARGO_PKG_NAME: crate, LD_LIBRARY_PATH: libraries }, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); child.stdout.destroy(); child.stderr.destroy(); }, limit);
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => out.push(data));
    let over = false;
    const end = (ok, why) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      const seconds = (Date.now() - start) / 1000, text = Buffer.concat(out).toString();
      const passed = [...text.matchAll(/^test result: .*? (\d+) passed;/gm)].reduce((sum, [, count]) => sum + Number(count), 0);
      if (ok) say(`${name}: ${passed} passed in ${seconds.toFixed(1)}s`);
      else say(`${beside ? `::warning::${name} failed beside others, and is run again by itself` : `::error::${name} failed`}\n${text}\n${why}`);
      done({ name, ok, seconds, passed });
    };
    child.on("error", (error) => end(false, String(error)));
    child.on("close", (code, signal) => end(code === 0 && !late, late ? `It hung, and was ended after ${limit / 60_000} minutes.` : signal ? "Ended by " + signal + "." : "Ended with " + code + "."));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const split = process.argv.indexOf("--");
  const { values } = parseArgs({ args: process.argv.slice(2, split < 0 ? undefined : split), options: { "at-once": { type: "string", default: "3" } } });
  const told = split < 0 ? [] : process.argv.slice(split + 1);
  const minutes = (since) => ((Date.now() - since) / 60_000).toFixed(1) + " minutes";

  const begin = Date.now(), all = await build(told), built = Date.now();
  console.log(`Built ${all.length} test programs in ${minutes(begin)}. ${values["at-once"]} run at a time, on ${availableParallelism()} processors.`);
  const results = await runAll(all, Number(values["at-once"]), run);
  const failed = results.filter((one) => !one.ok);
  console.log(`\n${results.reduce((sum, one) => sum + one.passed, 0)} tests of ${results.length} programs passed in ${minutes(built)}.`);
  console.log("The longest: " + results.toSorted((a, b) => b.seconds - a.seconds).slice(0, 8).map((one) => `${one.name} ${one.seconds.toFixed(0)}s`).join(", "));
  const unsteady = results.filter((one) => one.again && one.ok);
  if (unsteady.length) console.log(`Passed only by itself: ${unsteady.map((one) => one.name).join(", ")}`);
  const examples = await new Promise((done) => spawn("cargo", ["test", ...told, "--doc", "--no-fail-fast"], { stdio: "inherit" }).on("close", done));
  if (failed.length) console.log("\nFAILED:\n" + failed.map((one) => "  " + one.name).join("\n"));
  process.exitCode = failed.length || examples ? 1 : 0;
}

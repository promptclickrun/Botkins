// The installed terminal command, its private control socket and a disposable
// headless host. A single streamed request carries every answer fragment.
// The terminal setup probe is separate from the timed Link and cost pilots.
import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import contract from "../../../contracts/answer-delivery.json" with { type: "json" };
import { fixture, model } from "./fixture.mjs";

const run = promisify(execFile);
const part = (name) => contract[name].repeat(Math.ceil(contract[name + "Length"] / contract[name].length)).slice(0, contract[name + "Length"]);
const proposal = part("proposal"),
  note = part("note");
const answer = (text) => ({ text, phase: "final_answer" });
const cases = [
  ["proposal", [answer(proposal), answer(note)], [proposal, note]],
  ["reverse", [answer(note), answer(proposal)], [note, proposal]],
  ["progress", [{ text: proposal, phase: "commentary" }, answer("Yes.")], ["Yes."]],
  ["start-only", [{ text: proposal, phase: "commentary", phaseOnlyAt: "start" }, answer("Yes.")], ["Yes."]],
  ["end-only", [{ text: proposal, phase: "commentary", phaseOnlyAt: "end" }, answer("Yes.")], ["Yes."]],
  ["equal", [answer("Yes."), answer("Yes.")], ["Yes.", "Yes."]],
];

// Keep the original six-case comparison fixed. The current-host gate
// also exercises an unmarked item followed by explicit commentary.
if (process.argv.includes("--boundaries")) {
  cases.push(["mixed", [{ text: proposal }, { text: "Checking.", phase: "commentary" }, answer(note)], [proposal, note]]);
}
async function check(arm, program) {
  const root = await mkdtemp(join(tmpdir(), "bk-terminal-"));
  const env = {
    HOME: join(root, "home"),
    PATH: process.env.PATH,
    BOTKINS_DATA_DIR: root,
    BOTKINS_PROVIDERS: "openai-api",
    BOTKINS_KEY_SOURCE: "file",
    BOTKINS_LOG: "warn",
    BOTKINS_LINK_BIND: "127.0.0.1",
    NO_COLOR: "1",
  };
  await mkdir(env.HOME);
  const child = spawn(program, ["serve", "--data-dir", root, "--tied", "--trial"], { env, cwd: root, stdio: ["pipe", "ignore", "ignore"] });
  child.stdin.on("error", () => {});
  const cli = async (...args) => (await run(join(dirname(program), "botkins"), args, { env, cwd: root, timeout: 30000, maxBuffer: 500000 })).stdout;
  const session = {};
  try {
    const job = { prompt: contract.request };
    const server = await fixture(job, false, session);
    for (let start = Date.now(); ; ) {
      try {
        await cli("status", "--json");
        break;
      } catch (e) {
        if (child.exitCode !== null || Date.now() - start > 20000) throw e;
        await delay(200);
      }
    }
    await cli("providers", "set", "openai-api", "--base-url", server.url, "--api", "responses", "--model", model + "=responses", "--yes");
    await cli("bots", "add", "Nova", "--role", "Assistant", "--instructions", "Be brief.", "--model", "openai-api/" + model);
    for (const [task, parts, expected] of cases)
      for (const format of ["plain", "json"]) {
        session.reset({ ...job, reply: (_, __, row) => (row.tools ? { parts } : { text: "Terminal check" }) });
        const stdout = await cli("chat", "Nova", "-m", job.prompt, "--new", ...(format === "json" ? ["--json"] : []));
        const text = format === "json" ? JSON.parse(stdout).reply : stdout;
        const suffix = format === "plain" ? "\n" : "";
        const exact = text === expected.join("\n\n") + suffix;
        // Distinguish an unreadable join from actually missing content.
        // Plain streaming clients can print progress twice. Count full copies.
        const joined = expected.length > 1 && text === expected.join("") + suffix;
        const interimCopies = parts.filter((p) => p.phase === "commentary").reduce((n, p) => n + text.split(p.text).length - 1, 0);
        const endsWithAnswer = text.endsWith(expected.at(-1) + suffix);
        const main = server.requests.filter((r) => r.main && r.tools);
        const aligned = main.length === 1 && main[0].model === model && main[0].wire === "responses" && !main[0].results && !server.error;
        console.log(
          JSON.stringify({
            arm,
            task,
            format,
            exact,
            aligned,
            main: main.length,
            auxiliary: server.requests.length - main.length,
            length: text.length,
            parts: expected.length,
            joined,
            interimCopies,
            endsWithAnswer,
            passed: exact && aligned,
          }),
        );
        if (!aligned || (!exact && arm === "botkins")) process.exitCode = 1;
      }
  } finally {
    session.server?.close();
    if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(timer);
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
assert(process.env.OUTCOMES_BOTKINS);
if (process.env.OUTCOMES_CONTROL) await check("control", resolve(process.env.OUTCOMES_CONTROL));
await check("botkins", resolve(process.env.OUTCOMES_BOTKINS));

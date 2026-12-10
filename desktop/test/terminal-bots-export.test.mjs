// `botkins bots export` and `botkins bots import-file` against a real service: each flag, the file
// on disk and on standard output, the yes that bringing words in needs, and a round trip.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { main } from "../cli/main.mjs";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { controlClient } from "../desktop/terminal/socket.mjs";
import { writeProfile } from "../desktop/bot-profile-files.mjs";

const skip = process.platform === "win32" && "The terminal host runs on Linux and macOS.";
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function service(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-export-"));
  const paths = terminalPaths({ root: join(dir, "r"), env: {} });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ link: { port: await freePort(), announce: false } }));
  const running = await startService({ paths, version: "9.9.9", trial: true });
  t.after(async () => {
    await running.stop("the test ended");
    rmSync(dir, { recursive: true, force: true });
  });
  const client = controlClient(paths.socket, { timeout: 40_000 });
  const cwd = join(dir, "here");
  mkdirSync(cwd);
  const botkins = async (argv, { input = "", tty = false } = {}) => {
    let out = "";
    let err = "";
    const stdin = Readable.from(input ? [input] : []);
    stdin.isTTY = tty;
    const sink = (take) => new Writable({ write: (chunk, _encoding, done) => (take(String(chunk)), done()) });
    const exit = await main(argv, { stdout: sink((text) => void (out += text)), stderr: sink((text) => void (err += text)), stdin, env: {}, client, cwd });
    return { exit, out, err, json: () => JSON.parse(out) };
  };
  const changes = async () => (await client.call("logs.read", { tail: 400 })).entries.map((entry) => entry.text).filter((text) => text.includes("Changed from the command line")).map((text) => text.split("Changed from the command line: ")[1]);
  return { dir, cwd, running, botkins, changes, ws: running.runtime.workspace };
}

test("a bot is exported with each flag, and imported back as a new bot after a look", { skip }, async (t) => {
  const { dir, cwd, botkins, changes, ws } = await service(t);
  assert.equal((await botkins(["bots", "add", "Nova", "--role", "Researcher", "--instructions", "Cite sources."])).exit, 0);
  const nova = ws.state.bots.find((bot) => bot.name === "Nova");
  writeProfile(ws, nova.id, { file: "IDENTITY.md", previous: "", text: "I am Nova.\n" });
  writeProfile(ws, nova.id, { file: "USER.md", previous: "", text: "The owner is Sam.\n" });
  ws.memory.write(nova.id, "- Sam likes tables.\n");
  ws.panels.routines.create({ botId: nova.id, name: "Digest", prompt: "Summarize the day.", cadence: { kind: "daily", time: "18:00" } });
  ws.panels.routines.create({ botId: nova.id, name: "Sweep", prompt: "Say what changed.", cadence: { kind: "daily", time: "07:00" }, script: "ls -la", followUp: true });

  // By default: <slug>.botkins-agent.json in this folder, a note about USER.md on standard error.
  const plain = await botkins(["bots", "export", "Nova"]);
  assert.equal(plain.exit, 0, plain.err);
  const path = join(cwd, "nova.botkins-agent.json");
  assert.match(plain.out, /^Wrote Nova to .*nova\.botkins-agent\.json\. Bring it in on another computer with `botkins bots import-file /);
  assert.match(plain.err, /Note: USER\.md is in the file\. It describes you/);
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(data.format, "botkins.agent-bundle");
  assert.deepEqual(Object.keys(data.agent.profile).sort(), ["IDENTITY.md", "PROACTIVE_PREFERENCES.md", "USER.md"], "a new bot's default proactive preferences travel with it");
  assert.equal(data.agent.memory, undefined);
  assert.equal(data.agent.routines, undefined);

  // An existing file is replaced only after a yes.
  const again = await botkins(["bots", "export", "Nova"]);
  assert.equal(again.exit, 2);
  assert.match(again.err, /This needs a yes/);

  // --output -: the file on standard output, as it is.
  const out = await botkins(["bots", "export", "Nova", "--output", "-", "--include-memory", "--include-routines", "--no-user-profile"]);
  assert.equal(out.exit, 0, out.err);
  const full = JSON.parse(out.out);
  assert.equal(full.agent.memory, "- Sam likes tables.\n");
  assert.deepEqual(full.agent.routines.map((routine) => routine.name), ["Digest"]);
  assert.deepEqual(Object.keys(full.agent.profile), ["IDENTITY.md", "PROACTIVE_PREFERENCES.md"]);
  assert.match(out.err, /Left out 1 routine with a script: add --include-scripts/);

  const scripts = await botkins(["bots", "export", "Nova", "--output", join(dir, "s.json"), "--include-routines", "--include-scripts"]);
  assert.equal(scripts.exit, 0, scripts.err);
  assert.match(scripts.err, /outside any sandbox/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "s.json"), "utf8")).agent.routines.map((routine) => routine.name), ["Digest", "Sweep"]);

  const json = await botkins(["bots", "export", "Nova", "--format", "json", "--output", "-"]);
  assert.equal(JSON.parse(json.out).format, "botkins.bot-template");

  for (const argv of [["--include-scripts"], ["--format", "zip"], ["--format", "json", "--include-memory"]]) {
    const refused = await botkins(["bots", "export", "Nova", "--output", "-", ...argv]);
    assert.equal(refused.exit, 2, argv.join(" "));
  }
  assert.equal((await botkins(["bots", "export", "Nobody"])).exit, 1);
  assert.equal((await botkins(["bots", "export"])).exit, 2);

  // Import: shown first, needs a yes, never overwrites, routines paused, scripts shown in full.
  const before = ws.state.bots.length;
  const asked = await botkins(["bots", "import-file", join(dir, "s.json")]);
  assert.equal(asked.exit, 2);
  assert.match(asked.err, /This file makes a new bot\. Its words steer the bot:\n\n {2}Nova 2 \(a bot has the file's name/);
  assert.match(asked.err, /Script \(runs on this computer, outside any sandbox\):\n {4}ls -la/);
  assert.equal(ws.state.bots.length, before, "nothing made without a yes");
  const declined = await botkins(["bots", "import-file", join(dir, "s.json")], { tty: true, input: "n\n" });
  assert.equal(declined.exit, 1);
  assert.equal(ws.state.bots.length, before);

  const made = await botkins(["bots", "import-file", join(dir, "s.json"), "--yes", "--json"]);
  assert.equal(made.exit, 0, made.err);
  const result = made.json();
  assert.equal(result.name, "Nova 2");
  assert.deepEqual(result.report.routines.sort(), ["Digest", "Sweep"]);
  assert.equal(ws.state.bots.length, before + 1);
  const copy = ws.bot(result.id);
  assert.deepEqual([copy.role, copy.instructions], ["Researcher", "Cite sources."]);
  const paused = ws.state.chats.filter((chat) => chat.botId === copy.id).flatMap((chat) => chat.schedules ?? []).filter((entry) => entry.routine);
  assert.deepEqual(paused.map((entry) => entry.enabled), [false, false]);
  assert.equal(ws.bot(nova.id).name, "Nova", "the first bot is untouched");

  // Round trip: export the copy, and it is the same file but for the name and the time.
  const back = JSON.parse((await botkins(["bots", "export", "Nova 2", "--output", "-", "--include-routines", "--include-scripts"])).out);
  const strip = (doc) => ({ ...doc, exportedAt: 0, template: { ...doc.template, name: "" } });
  assert.deepEqual(strip(back), strip(JSON.parse(readFileSync(join(dir, "s.json"), "utf8"))));

  // --name and standard input.
  const piped = await botkins(["bots", "import-file", "-", "--name", "Vega"], { input: readFileSync(path, "utf8") });
  assert.equal(piped.exit, 2, "standard input needs --yes");
  const named = await botkins(["bots", "import-file", "-", "--name", "Vega", "--yes"], { input: readFileSync(path, "utf8") });
  assert.equal(named.exit, 0, named.err);
  assert.match(named.out, /^Added Vega\./);
  const broken = await botkins(["bots", "import-file", "-", "--yes"], { input: "{\"format\":\"botkins.agent-bundle\",\"version\":99}" });
  assert.equal(broken.exit, 1);
  assert.match(broken.err, /newer Botkins/);

  // The log has the new bots' names, never the file's words.
  const log = await changes();
  assert.ok(log.some((line) => /bots\.importFile.*Nova 2/.test(line)), log.join("\n"));
  assert.ok(!log.some((line) => /Cite sources|ls -la/.test(line)));
  assert.ok(existsSync(path));
});

test("`botkins help --json` describes bots export and bots import-file", async () => {
  let out = "";
  const io = { stdout: { write: (text) => void (out += text) }, stderr: { write: () => {} }, env: {} };
  assert.equal(await main(["help", "bots", "--json"], io), 0);
  const bots = JSON.parse(out).areas[0].commands;
  const exported = bots.find((entry) => entry.command === "bots export");
  assert.deepEqual(exported.options.map((option) => option.name), ["--output", "--include-memory", "--include-routines", "--include-scripts", "--no-user-profile", "--format", "--yes"]);
  assert.ok(exported.usage.startsWith("botkins bots export <bot>"));
  const imported = bots.find((entry) => entry.command === "bots import-file");
  assert.deepEqual(imported.options.map((option) => option.name), ["--name", "--yes"]);
  assert.ok(imported.asks);
});

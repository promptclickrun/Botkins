#!/usr/bin/env node
// A server moves from the published image of the last release on the JavaScript host to the image under test and back, on
// one volume, the way a person does it: that release's own docker-compose.yml, today's one, BOTKINS_VERSION and
// `docker compose up -d`, with nothing beside the compose file. The volume keeps its user, its host key and its port, and
// what each host wrote is there under the other: bots, chats, the paired phones, saved secrets and settings. It moves
// once more the way of a person who only runs `docker compose pull` and so keeps the old file, and the container is
// replaced and restarted while a reply is being written.
//
//   node test/docker-e2e/move.mjs --image <tag> --old-compose <file> [--old 0.18.2] [--secret] [--keep]
//
// --image        the image under test, in the local Docker. It is tagged as the release of this checkout's version, and
//                as :latest, so that the compose files name it as they name a release. The local :latest tag is put back.
// --old-compose  the earlier release's compose file: `git show v0.18.2:desktop/docker-compose.yml > <file>`.
// --old          the earlier release, pulled from ghcr.io.
// --secret       the host key is a Compose secret (BOTKINS_KEY_FILE), set up as the comments in the compose files say.
// --keep         leave the containers, the volume and the folder to look at.
//
// It runs on Linux with Docker, and needs the port the compose files publish (47610). The model is scripted on this
// computer and the phone a stand-in (test/fixtures/phone.mjs): no account is used. Telemetry is off and Botkins' own
// services are kept from the container. The host key itself is never read out: only its checksum is compared.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MODEL, resultOf, startModel } from "../../../rust/tests/parity/model.mjs";
import { command, hostAddress, phones } from "./lib.mjs";

const { values } = parseArgs({
  options: { image: { type: "string" }, "old-compose": { type: "string" }, old: { type: "string", default: "0.18.2" }, secret: { type: "boolean" }, keep: { type: "boolean" } },
});
if (!values.image || !values["old-compose"]) throw new Error("Name the image with --image <tag> and the earlier compose file with --old-compose <file>.");
const desktop = fileURLToPath(new URL("../../", import.meta.url));
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
const moveState = join(desktop, "test", "terminal-e2e", "move-state.mjs");
const repository = "ghcr.io/promptclickrun/botkins";
const step = (text) => console.log("\n## " + text);
const note = (text) => console.log("   " + text);
const findings = [];
const finding = (text) => (findings.push(text), note("FINDING: " + text));

// ── The two compose files, as a person has them ──────────────────────────────────────────────

/** The compose file with the lines taken in that its comments name for a host key outside the data volume. */
function withSecret(text) {
  let taken = 0;
  const out = text.replace(/^( *)# (?=BOTKINS_KEY_FILE:|secrets:| +- botkins_host_key| +botkins_host_key:| +file: )/gm, (_, indent) => (taken++, indent));
  assert.equal(taken, 6, "the compose file's comments about the secret changed");
  return out;
}
const asGiven = (text) => (values.secret ? withSecret(text) : text);
const oldFile = asGiven(readFileSync(values["old-compose"], "utf8"));
const newFile = asGiven(readFileSync(join(desktop, "docker-compose.yml"), "utf8"));
for (const file of [oldFile, newFile]) assert.match(file, /^name: botkins$/m, "both files must name the same project, or the volume is another one");

const work = mkdtempSync(join(tmpdir(), "bk-docker-move-"));
// Only the compose file is in this folder, as on a server that has nothing else of the repository.
const folder = join(work, "server");
mkdirSync(folder);
if (values.secret) {
  writeFileSync(join(folder, "botkins-host.key"), randomBytes(32).toString("base64") + "\n");
  chmodSync(join(folder, "botkins-host.key"), 0o644);
}
// What the test adds, and nothing of what the file under test says: no telemetry, and Botkins' own services kept away.
writeFileSync(
  join(work, "test.yml"),
  [
    "services:",
    "  botkins:",
    "    extra_hosts:",
    ...["relay", "telemetry", "auth", "profile", "recipes"].map((service) => `      - "${service}.botkins.app:127.0.0.1"`),
    "    environment:",
    '      BOTKINS_TELEMETRY: "0"',
    '      DO_NOT_TRACK: "1"',
    "",
  ].join("\n"),
);
// Its own project name, so that a run can never touch the volume of a Botkins that is on this computer.
const project = "bk-docker-move-" + process.pid;
let tagged = null;
function compose(args, input) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("BOTKINS_") || name.startsWith("COMPOSE_")) delete env[name];
  if (tagged) env.BOTKINS_VERSION = tagged;
  return command("docker", ["compose", "--project-directory", folder, "-p", project, "-f", join(folder, "docker-compose.yml"), "-f", join(work, "test.yml"), ...args], { env, input, cwd: folder });
}
const box = {
  project,
  botkins: (args, input) => compose(["exec", "-T", "botkins", "botkins", ...args], input),
};
const sh = (script) => compose(["exec", "-T", "botkins", "sh", "-c", script]);
const json = async (...args) => JSON.parse(await box.botkins([...args, "--json"]));
const inspect = async (format) => (await command("docker", ["inspect", "-f", format, (await compose(["ps", "-q", "botkins"])).trim()])).trim();

async function until(what, check, ms = 180_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) {
      const logs = await compose(["logs", "--no-color", "--tail", "60"]).catch((error) => error.message);
      throw new Error("Waited in vain for " + what + ".\n" + logs);
    }
    await sleep(500);
  }
}
const ready = () => until("the service", async () => (await json("status")).running);
const healthy = () => until("a healthy container", async () => (await inspect("{{.State.Health.Status}}")) === "healthy", 150_000);
/** No chat is working, and what follows a reply by itself (its title, for one) has had a moment. */
async function settled() {
  await until("the chats to come to rest", async () => (await json("chats", "list")).every((chat) => !chat.working));
  await sleep(3000);
}
const running = async (expected) => assert.equal((await box.botkins(["--version"])).trim(), expected, "the container runs another version");

/** `docker compose up -d`, with this compose file and, when given, BOTKINS_VERSION. */
async function up(file, to) {
  writeFileSync(join(folder, "docker-compose.yml"), file);
  tagged = to;
  const started = Date.now();
  await compose(["up", "-d", "--no-build"]);
  await ready();
  note(`answering ${((Date.now() - started) / 1000).toFixed(1)} s after \`up -d\``);
}

// ── What must stay as it is ──────────────────────────────────────────────────────────────────

let first = null;
// The names two levels down. A host may add one (a copy of the data at its first start, for one).
const entries = async () => (await sh("cd /var/lib/botkins && find . -mindepth 1 -maxdepth 2 | sort")).trim().split("\n");
// The bot engine that a host downloads into the volume at its first turn: each copy, and when it was written.
const engines = async () => (await sh("cd /var/lib/botkins && find . -type f -name opencode -exec stat -c '%n (%s bytes, written %Y)' {} +")).trim().split("\n").sort().join("; ");
let firstEntries = null;
async function facts() {
  const volume = await inspect('{{range .Mounts}}{{if eq .Destination "/var/lib/botkins"}}{{.Name}}{{end}}{{end}}');
  const keyFile = values.secret ? "/run/secrets/botkins_host_key" : "/var/lib/botkins/data/host.key";
  const now = {
    user: await inspect("{{.Config.User}}"),
    uid: (await sh("id -u; id -g")).trim().split("\n").join(":"),
    volume,
    port: (await compose(["port", "botkins", "47610"])).trim(),
    key: (await sh(`sha256sum < ${keyFile}`)).trim(),
    keySource: (await sh(`grep -o '"source":"[a-z]*"' /var/lib/botkins/data/keystore.json`)).trim(),
  };
  const others = (await sh("find /var/lib/botkins ! -uid 10001 | head -n 5")).trim();
  assert.equal(others, "", "files in the volume belong to somebody else");
  if (values.secret) assert.equal((await sh("test -e /var/lib/botkins/data/host.key && echo yes || echo no")).trim(), "no", "a key file was written into the volume");
  if (!first) {
    first = now;
    assert.equal(now.uid, "10001:10001");
    assert.equal(now.port, "127.0.0.1:47610");
    assert.equal(now.keySource, '"source":"file"');
    note(`user ${now.user} (${now.uid}), volume ${now.volume}, port ${now.port}, host key from a ${values.secret ? "Compose secret" : "file in the volume"}`);
  } else {
    assert.deepEqual(now, first, "the user, volume, port or host key is not what it was");
    note("same user, volume, port and host key");
  }
}

// ── What the server holds, as the command line says it ───────────────────────────────────────

async function snapshot(name) {
  await settled();
  const out = join(work, "snapshots", name);
  mkdirSync(out, { recursive: true });
  const one = async (file, ...args) => writeFileSync(join(out, file + ".json"), await box.botkins([...args, "--json"]));
  await one("bots", "bots", "list");
  await one("chats", "chats", "list");
  for (const chat of JSON.parse(readFileSync(join(out, "chats.json"), "utf8"))) await one("messages-" + chat.id, "chats", "messages", chat.id, "--last", "100");
  await one("devices", "devices", "list");
  await one("credentials", "credentials", "list");
  await one("vault", "vault", "list");
  await one("routines", "routines", "list");
  await one("preferences", "preferences", "show");
  await one("config", "config", "get");
  await one("providers", "providers", "list");
}
/** The later snapshot holds what the earlier one holds. */
async function same(before, after, ...flags) {
  const said = await command(process.execPath, [moveState, join(work, "snapshots", before), join(work, "snapshots", after), "--hosts", ...flags]).catch((error) => {
    throw new Error(`${before} and ${after} do not hold the same:\n${error.message}`);
  });
  note(`${before} → ${after}: ${said.trim().split("\n").at(-1)}`);
}

// ── The model, and what is said ──────────────────────────────────────────────────────────────

const reply = "Hello from the stand-in model, one word after the other.";
const long = Array.from({ length: 90 }, (_, i) => "part" + (i + 1)).join(" ");
// What a bot's shell finds. Names of programs and of environment variables only, never a value of one.
const PROGRAMS = "git node npm npx corepack python3 pip3 chromium firefox-esr xvfb-run Xvfb xauth xdotool ffmpeg ffprobe openbox hsetroot xterm pcmanfm dbus-run-session botkins claude codex copilot pi opencode curl wget ssh bzip2 gzip zip unzip tar jq rg gpg make gcc";
const PROBE = `for p in ${PROGRAMS}; do printf '%s=%s\\n' "$p" "$(command -v "$p" || echo -)"; done; printf 'HOME=%s\\nPATH=%s\\nNAMES=%s\\n' "$HOME" "$PATH" "$(env | cut -d= -f1 | sort | tr '\\n' ' ')"`;
let probed = null;
let offered = [];
/** The call of the harness's own shell, whatever it is named and whatever it asks for. */
function shellCall(tools) {
  const tool = tools.find((one) => /^(bash|shell|run_shell_command|run_command|run_terminal_cmd|exec_command|execute_command)$/i.test(one.function?.name ?? one.name));
  if (!tool) return null;
  const { name, parameters } = tool.function ?? tool;
  const properties = parameters?.properties ?? {};
  const args = {};
  for (const key of new Set([...(parameters?.required ?? []), ...Object.keys(properties).filter((key) => /^(command|cmd|script)$/.test(key))])) {
    args[key] = /^(command|cmd|script)$/.test(key) ? (properties[key]?.type === "array" ? ["sh", "-c", PROBE] : PROBE) : "Look around";
  }
  return { name, arguments: args };
}
const model = await startModel(
  (text, body) => {
    if (text.startsWith("<conversation>")) return "A test chat";
    const result = resultOf(body);
    if (result !== null) {
      if (result.includes("PATH=")) probed = result;
      return "I looked.";
    }
    if (text.includes("Look at your shell")) {
      offered = (body.tools ?? []).map((one) => one.function?.name ?? one.name);
      const call = shellCall(body.tools ?? []);
      return call ? { tools: [call] } : "No shell tool.";
    }
    // Long and slow enough that the container is replaced while it is written.
    if (text.includes("long story")) return { text: long, pace: 400 };
    return { text: reply, pace: 100 };
  },
  { address: "0.0.0.0" },
);
const modelUrl = `http://${await hostAddress(values.image)}:${new URL(model.baseUrl).port}/v1`;

async function terminal(message, bot = "Nova", more = []) {
  const said = await box.botkins(["chat", bot, ...more, "-m", message]);
  assert.ok(said.includes("stand-in model"), `no reply to "${message}":\n${said}`);
}
async function probe(label) {
  probed = null;
  const said = await box.botkins(["chat", "Nova", "--new", "-m", "Look at your shell"]);
  if (!probed) return void finding(`${label}: the bot's shell could not be asked (${said.trim().split("\n").at(-1)}). Tools offered: ${offered.join(" ")}`);
  // A harness may hand the output on inside JSON, with its line ends written out.
  const found = Object.fromEntries(probed.split(/\r?\n|\\n/).map((line) => /^([A-Za-z0-9_-]+)=(.*)$/.exec(line.trim())).filter(Boolean).map((match) => [match[1], match[2]]));
  if (!found.git) return void finding(`${label}: the bot's shell answered something else: ${probed.slice(0, 300)}`);
  note(`${label}, in a bot's shell: ` + PROGRAMS.split(" ").filter((program) => found[program] && found[program] !== "-").join(" "));
  note(`${label}, HOME=${found.HOME}  PATH=${found.PATH}`);
  return found;
}

/** A chat is told a long story, and `interrupt` takes the container away while the reply is written. */
async function midReply(text, interrupt) {
  const before = model.asked.length;
  const sent = box.botkins(["chat", "Nova", "--new", "-m", text]).then(() => "ended", () => "was cut off");
  await until("the model to be asked", async () => model.asked.slice(before).some((ask) => ask.last.includes(text) && !ask.last.startsWith("<conversation>")), 60_000);
  await sleep(5000);
  await interrupt();
  note(`the command that was waiting for the reply ${await sent}`);
  await until("the chats to come to rest", async () => (await json("chats", "list")).every((chat) => !chat.working));
  const holding = [];
  for (const chat of await json("chats", "list")) {
    const { messages } = await json("chats", "messages", chat.id, "--last", "100");
    if (messages.some((message) => message.role === "user" && message.text === text)) holding.push({ chat, messages });
  }
  assert.equal(holding.length, 1, "the message is not in exactly one chat: " + holding.length);
  const [{ chat, messages }] = holding;
  assert.equal(messages.filter((message) => message.text === text).length, 1, "the message is there twice");
  const after = await json("chats", "show", chat.id);
  const answer = messages.filter((message) => message.role === "assistant").map((message) => message.text).join(" ");
  note(`the message is there once, the chat is at rest, its turn is "${after.latestTurn?.status}", ${answer ? answer.split(/\s+/).length + " words of the reply are kept" : "no reply is kept"}`);
  await terminal("Are you still there?", "Nova", ["--chat", chat.id]);
  note("and the chat goes on");
}

// ── The move ─────────────────────────────────────────────────────────────────────────────────

const phone = phones(work);
const image = (tag) => repository + ":" + tag;
const idOf = (ref) => command("docker", ["image", "inspect", "-f", "{{.Id}}", ref]).then((out) => out.trim(), () => null);
let previousLatest = null;
let failed = true;
try {
  step(`Botkins ${values.old} with its own compose file, on a new volume`);
  await command("docker", ["pull", "--quiet", image(values.old)]);
  previousLatest = await idOf(image("latest"));
  assert.notEqual(values.old, version);
  await command("docker", ["tag", values.image, image(version)]);
  await up(oldFile, values.old);
  await running(values.old);
  await healthy();
  note("health check: healthy");
  await facts();
  await box.botkins(["providers", "set", "openai-api", "--base-url", modelUrl, "--api", "completions", "--model", MODEL + "=completions", "--yes"]);
  await box.botkins(["providers", "login", "openai-api"], "a-made-up-key");
  await box.botkins(["bots", "add", "Nova", "--role", "Editor", "--instructions", "Be brief.", "--model", "openai-api/" + MODEL]);
  await box.botkins(["preferences", "set", "approval", "all", "--yes"]);
  await box.botkins(["preferences", "set", "toolLoading", "always"]);
  await box.botkins(["preferences", "set", "appearance.theme", "dark"]);
  await box.botkins(["preferences", "set", "notifications.replies", "off"]);
  await box.botkins(["preferences", "set", "timezones.home", "Europe/Berlin"]);
  await box.botkins(["credentials", "save", "Build token"], "made-up-token-1");
  await box.botkins(["routines", "add", "Morning check", "--bot", "Nova", "--prompt", "Say good morning", "--cadence", "daily", "--at", "07:00", "--yes"]);
  await box.botkins(["routines", "pause", "Morning check"]);
  await terminal("Say hello from the terminal");
  const early = phone(box, "Early phone");
  await early(`Hello from the phone, on ${values.old}`);
  note("a bot, a chat with a reply, a paired phone, a saved secret, a routine and settings are made");
  const inOld = await probe(values.old);
  firstEntries = await entries();
  const firstEngines = await engines();
  note("bot engine in the volume: " + (firstEngines || "none"));
  await snapshot("1-old");

  step(`Stopped, and Botkins ${version} is started on the same volume with today's compose file`);
  await compose(["stop"]);
  await up(newFile, version);
  await running(version);
  await healthy();
  note("health check: healthy");
  await facts();
  const added = (await entries()).filter((entry) => !firstEntries.includes(entry));
  note("new in the volume: " + (added.join(" ") || "nothing"));
  await snapshot("2-new");
  await same("1-old", "2-new", "--added");
  await early("Hello from the same phone, on the new release");
  const late = phone(box, "Late phone");
  await late("A phone paired with the new release");
  await terminal("And from the terminal on the new release");
  note("new replies work: the earlier phone, a new phone and the terminal");
  const nowEngines = await engines();
  note(nowEngines === firstEngines ? "the engine that the earlier release downloaded is used, and none is downloaded again" : "bot engine in the volume now: " + nowEngines);
  await box.botkins(["bots", "add", "Ada", "--role", "Tester", "--instructions", "Check it.", "--model", "openai-api/" + MODEL]);
  await terminal("Hello Ada, written under the new release", "Ada");
  await box.botkins(["preferences", "set", "appearance.textSize", "large"]);
  const inNew = await probe(version);
  if (inOld && inNew) {
    for (const program of PROGRAMS.split(" ")) if (inOld[program] !== "-" && inNew[program] === "-") finding(`a bot's shell found ${program} at ${inOld[program]} on ${values.old}, and finds none on ${version}`);
    // And where it looks: a program that somebody put into one of these folders has to be found as before.
    const searched = new Set(inNew.PATH.split(":"));
    const lost = inOld.PATH.split(":").filter((folder) => !searched.has(folder));
    if (lost.length) finding(`a bot's shell no longer searches ${lost.join(" ")}, which it did on ${values.old}`);
    const names = (found) => new Set((found.NAMES ?? "").split(" ").filter(Boolean));
    const [a, b] = [names(inOld), names(inNew)];
    note("environment names only the earlier shell had: " + ([...a].filter((name) => !b.has(name)).join(" ") || "none"));
    note("environment names only the new shell has: " + ([...b].filter((name) => !a.has(name)).join(" ") || "none"));
  }
  await snapshot("3-new");

  step(`Back to ${values.old} on that volume`);
  await up(oldFile, values.old);
  await running(values.old);
  await healthy();
  await facts();
  await snapshot("4-old");
  // All that was written under the new release is there, the new bot and its chat among it.
  await same("3-new", "4-old");
  await same("1-old", "4-old", "--added", "--changed", "preferences.appearance.textSize");
  await early("Back on the earlier release");
  await late("The phone of the new release, on the earlier one");
  await terminal("And Ada on the earlier release", "Ada");
  note("it opens, shows what was written under the new release, and replies to both phones and the terminal");
  await snapshot("5-old");

  step("Only `docker compose pull`: the old compose file gets the new image as :latest, while a reply is being written");
  await command("docker", ["tag", values.image, image("latest")]);
  await midReply("Tell me the long story of the update", async () => {
    await up(oldFile, null);
    await running(version);
  });
  await facts();
  await early("On the new release with the old compose file");
  await late("And this phone too");
  await snapshot("6-new-old-file");
  await same("5-old", "6-new-old-file", "--added");

  step("The container is restarted in the middle of a reply");
  await midReply("Tell me the long story of the restart", async () => {
    await compose(["restart"]);
    await ready();
  });
  await facts();
  await early("After the restart");
  await healthy();
  note("health check: healthy");

  for (const line of (await compose(["logs", "--no-color"])).split("\n")) assert.ok(!/made-up-(provider-key|token)|a-made-up-key|botkins:\/\/pair/.test(line), "a secret is in the log: " + line.slice(0, 80));
  failed = false;
} finally {
  if (failed) console.error(await compose(["logs", "--no-color", "--tail", "60"]).catch((error) => error.message));
  if (values.keep) console.log(`Kept: docker compose -p ${project}, ${work}`);
  else {
    await compose(["down", "--volumes", "--remove-orphans", "--timeout", "20"]).catch((error) => console.error(error.message));
    rmSync(work, { recursive: true, force: true });
    await command("docker", ["image", "rm", image(version), image("latest")]).catch(() => {});
    if (previousLatest) await command("docker", ["tag", previousLatest, image("latest")]).catch(() => {});
  }
  await model.close();
}
if (findings.length) {
  console.log("\nDOCKER MOVE: FINDINGS\n  " + findings.join("\n  "));
  process.exit(1);
}
console.log(`\nDOCKER MOVE: PASSED (${values.old} → ${version} → ${values.old} → ${version}${values.secret ? ", with the host key as a secret" : ""})`);

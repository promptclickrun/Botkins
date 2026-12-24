#!/usr/bin/env node
// The Docker image, end to end, run as desktop/docker-compose.yml runs it: with a read-only root, no
// capabilities and its own user. A scripted model on this computer says what the bot says and a
// stand-in phone (test/fixtures/phone.mjs) pairs and chats: no account is used. Telemetry is off and
// Botkins' own services (the relay among them) are kept from the container, so nothing of the run
// leaves this computer. The host still fetches the engine of its harness.
//
//   node test/docker-e2e/run.mjs --image <tag> [--old <tag>] [--platform linux/arm64]
//        [--host <address>] [--secret-file <path>] [--keep]
//
// --image        the image under test (build it first: `docker compose build`).
// --old          an earlier release's image, such as ghcr.io/promptclickrun/botkins:0.17.99: a volume
//                it made goes on under --image, and under it again. It also says what the bot's
//                browser has to do: what it could do on the earlier image. Without it, the browser has
//                to work.
// --host         this computer as a container sees it: asked of Docker by default.
// --secret-file  the host key as a Compose secret: a file of 32 random bytes in base64, on the
//                computer the Docker daemon runs on, that user 10001 can read.
// --keep         leave the containers and volumes to look at.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MODEL, resultOf, startModel } from "../../../rust/tests/parity/model.mjs";
import { command, hostAddress, phones } from "./lib.mjs";

const { values } = parseArgs({
  options: {
    image: { type: "string" },
    old: { type: "string" },
    platform: { type: "string" },
    host: { type: "string" },
    "secret-file": { type: "string" },
    keep: { type: "boolean" },
  },
});
if (!values.image) throw new Error("Name the image with --image <tag>.");
const desktop = fileURLToPath(new URL("../../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "bk-docker-e2e-"));
const run = "bk-docker-e2e-" + process.pid;
// A container reaches this computer at its own address: on Linux that is the bridge, elsewhere the loopback.
const bind = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
const step = (text) => console.log("\n## " + text);
const note = (text) => console.log("   " + text);

// ── The model and the page the bot is sent to ────────────────────────────────────────────────

// The bot's browser refuses private addresses, so the page sits on a network of its own with a
// range that counts as public. That network is internal: nothing on it leaves this computer.
const marker = "bk-page-" + randomBytes(5).toString("hex");
const network = run + "-page";
const pageAddress = "11.77.0.10";
async function startPage(image) {
  await command("docker", ["network", "create", "--internal", "--subnet", "11.77.0.0/24", network]);
  const serve = `require("node:http").createServer((q, r) => r.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Botkins desktop check</title><h1>${marker}</h1>")).listen(8080)`;
  await command("docker", ["run", "-d", "--name", network, "--network", network, "--ip", pageAddress, ...(values.platform ? ["--platform", values.platform] : []), "--entrypoint", "node", image, "-e", serve]);
}
async function stopPage() {
  // With its volume: the image declares one, and a container gets it whether it uses it or not.
  await command("docker", ["rm", "--force", "--volumes", network]).catch(() => {});
  await command("docker", ["network", "rm", network]).catch(() => {});
}

const offered = new Set();
const reply = "Hello from the stand-in model, one word after the other.";
const model = await startModel(
  (text, body) => {
    for (const tool of body.tools ?? []) offered.add(tool.function?.name ?? tool.name);
    if (text.startsWith("<conversation>")) return "A test chat";
    const result = resultOf(body);
    if (result !== null) return result.includes(marker) ? "The page says " + marker : "The tool answered: " + result.slice(0, 600);
    if (text.includes("Open the test page")) {
      const open = [...offered].find((name) => /(^|_)browser_open$/.test(name));
      return open ? { tools: [{ name: open, arguments: { url: `http://${pageAddress}:8080/` } }] } : "No browser tool. Offered: " + [...offered].join(" ");
    }
    // Slowly enough that the phone sees it grow.
    return { text: reply, pace: 250 };
  },
  { address: bind },
);
const modelUrl = `http://${values.host ?? (await hostAddress(values.image))}:${new URL(model.baseUrl).port}/v1`;

// ── Compose ──────────────────────────────────────────────────────────────────────────────────

const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
const port = await freePort();
/** One installation: its own Compose project and volume, and the image it is on. */
function installation(name) {
  const project = run + "-" + name;
  const override = join(work, project + ".yml");
  let image = null;
  const env = { ...process.env, BOTKINS_BIND_ADDRESS: "127.0.0.1", BOTKINS_BIND_PORT: String(port), BOTKINS_PAIR_ADDRESS: "127.0.0.1", BOTKINS_DESKTOP: "auto" };
  delete env.BOTKINS_VERSION;
  const compose = (args, input) => command("docker", ["compose", "-p", project, "-f", join(desktop, "docker-compose.yml"), "-f", override, ...args], { env, input });
  const write = () => {
    const secret = values["secret-file"];
    writeFileSync(
      override,
      [
        "services:",
        "  botkins:",
        "    image: " + image,
        "    pull_policy: never",
        ...(values.platform ? ["    platform: " + values.platform] : []),
        "    extra_hosts:",
        ...(values.host === "host.docker.internal" ? ['      - "host.docker.internal:host-gateway"'] : []),
        ...["relay", "telemetry", "auth", "profile", "recipes"].map((service) => `      - "${service}.botkins.app:127.0.0.1"`),
        "    environment:",
        '      BOTKINS_TELEMETRY: "0"',
        '      DO_NOT_TRACK: "1"',
        ...(secret ? ["      BOTKINS_KEY_FILE: /run/secrets/botkins_host_key", "    secrets: [botkins_host_key]"] : []),
        "    networks: [default, page]",
        "networks:",
        "  page:",
        "    external: true",
        "    name: " + network,
        "volumes:",
        "  botkins-data:",
        "    name: " + project + "-data",
        ...(secret ? ["secrets:", "  botkins_host_key:", "    file: " + secret] : []),
        "",
      ].join("\n"),
    );
  };
  const box = (...command) => compose(["exec", "-T", "botkins", ...command]);
  const shell = (script) => box("sh", "-c", script);
  const botkins = (args, input) => compose(["exec", "-T", "botkins", "botkins", ...args], input);
  const container = async () => (await compose(["ps", "-q", "botkins"])).trim();
  const inspect = async (format) => (await command("docker", ["inspect", "-f", format, await container()])).trim();
  return {
    project,
    box,
    shell,
    botkins,
    inspect,
    compose,
    status: async () => JSON.parse(await botkins(["status", "--json"])),
    /** Starts (or replaces) the container on this image, and waits until it answers. */
    async up(tag) {
      image = tag;
      write();
      const started = Date.now();
      await compose(["up", "-d", "--no-build", "--force-recreate"]);
      await this.ready();
      note(`${tag}: answering ${((Date.now() - started) / 1000).toFixed(1)} s after \`up\``);
    },
    async ready() {
      const until = Date.now() + 180_000;
      for (;;) {
        try {
          if (JSON.parse(await botkins(["status", "--json"])).running) return;
        } catch {
          // Not up yet.
        }
        if (Date.now() > until) throw new Error("The service did not start:\n" + (await compose(["logs", "--no-color", "--tail", "60"])));
        await sleep(500);
      }
    },
    async healthy() {
      const until = Date.now() + 120_000;
      while ((await inspect("{{.State.Health.Status}}")) !== "healthy") {
        if (Date.now() > until) throw new Error("The container is not healthy: " + (await inspect("{{json .State.Health}}")));
        await sleep(2000);
      }
    },
    async remove() {
      if (image) await compose(["down", "--volumes", "--remove-orphans", "--timeout", "20"]);
    },
  };
}

async function setUp(box) {
  await box.botkins(["providers", "set", "openai-api", "--base-url", modelUrl, "--api", "completions", "--model", MODEL + "=completions", "--yes"]);
  await box.botkins(["providers", "login", "openai-api"], "a-made-up-key");
  await box.botkins(["bots", "add", "Nova", "--role", "Editor", "--instructions", "Be brief.", "--model", "openai-api/" + MODEL]);
  // The bot's browser opens pages without a question, so the scripted turn can run alone, and its
  // tools are offered up front, so the script can name one.
  await box.botkins(["preferences", "set", "approval", "all", "--yes"]);
  await box.botkins(["preferences", "set", "toolLoading", "always"]);
}

/**
 * The bot opens the test page in a browser on the private desktop, and what runs there is named. Answers whether it
 * could. Whether a browser starts in a container is up to Docker as much as to Botkins (Chromium wants a sandbox that
 * Docker's default profile can refuse), so what an image is held to is what the earlier image could do there.
 */
async function browse(box, say) {
  const out = await say("Open the test page in the browser.");
  if (out.chat.reply !== "The page says " + marker) {
    note("the bot did not read the page: " + out.chat.reply);
    const why = await box.shell(`
      timeout 30 chromium --headless=new --disable-gpu --dump-dom about:blank >/tmp/bk-chromium.log 2>&1; echo "chromium on its own ends with $?"
      grep -iE 'sandbox|namespace|zygote|FATAL' /tmp/bk-chromium.log | head -n 3 | cut -c1-200
      timeout 60 firefox-esr --headless --screenshot /tmp/bk-firefox.png about:blank >/dev/null 2>&1; echo "firefox on its own ends with $?"
    `);
    for (const line of why.trim().split("\n")) note(line);
    return false;
  }
  const found = await box.shell(`
    for p in /proc/[0-9]*; do
      line=$(tr '\\000' ' ' < $p/cmdline 2>/dev/null) || continue
      case "$line" in *chromium*--user-data-dir=*|*firefox*-profile*) ;; *) continue ;; esac
      case "$line" in *--type=*|*-contentproc*) continue ;; esac
      display=$(tr '\\000' '\\n' < $p/environ 2>/dev/null | sed -n 's/^DISPLAY=//p')
      case "$line" in *--headless*) echo "headless \${line%% *}" ;; *) echo "on \${display:-no display} \${line%% *}" ;; esac
    done
    export XAUTHORITY=$(echo /tmp/xvfb-run.*/Xauthority)
    address=$(xauth list | cut -d" " -f1 | head -n1); export DISPLAY=:\${address##*:}
    echo "windows: $(xdotool search --onlyvisible --name . 2>/dev/null | while read -r w; do xdotool getwindowname "$w"; done | tr '\\n' ';')"
  `);
  for (const line of found.trim().split("\n")) note(line);
  return true;
}

/** What the earlier image's bot could do with the browser. Without an earlier image to say, it has to work. */
let browserWorked = true;
async function browserAsBefore(box, say) {
  assert.ok((await browse(box, say)) || !browserWorked, "the bot can't use the browser");
}

/** What the container holds in memory once nothing happens. */
async function memory(box, label) {
  await sleep(90_000);
  const stat = await box.shell("cat /sys/fs/cgroup/memory.current; grep -E '^(anon|file|kernel) ' /sys/fs/cgroup/memory.stat");
  const [current, ...rest] = stat.trim().split("\n");
  const part = Object.fromEntries(rest.map((line) => line.split(" ")));
  const processes = await box.shell(`for p in /proc/[0-9]*; do [ -r $p/status ] && awk '/^Name:/{n=$2} /^VmRSS:/{r=$2} END{if(r) print r, n}' $p/status; done | sort -rn`);
  const mib = (bytes) => (Number(bytes) / 1048576).toFixed(0) + " MiB";
  note(`${label}: cgroup ${mib(current)} (anonymous ${mib(part.anon)}, file cache ${mib(part.file)}, kernel ${mib(part.kernel)})`);
  note(`${label}: resident KiB by process: ` + processes.trim().split("\n").slice(0, 9).join(", "));
}

const phone = phones(work);
const made = [];
let failed = true;
try {
  await startPage(values.image);
  let carried = null;
  let speak = null;
  let made0 = 0;
  // A number that has to be there: two missing ones would compare equal, and the checks below would say nothing.
  const count = async (box = carried) => {
    const { chats } = (await box.status()).workspace;
    assert.ok(Number.isInteger(chats), "`botkins status` does not say how many chats there are");
    return chats;
  };
  if (values.old) {
    step("The earlier image, on a volume of its own");
    carried = installation("carried");
    made.push(carried);
    await carried.up(values.old);
    await setUp(carried);
    speak = phone(carried, "Carried phone");
    await speak("Hello from the earlier release");
    browserWorked = await browse(carried, speak);
    made0 = await count();
    note(`earlier image: ${made0} chats`);
    await memory(carried, values.old);
    await carried.compose(["down", "--timeout", "20"]);
  }

  step("A new installation on the image under test");
  const fresh = installation("fresh");
  made.push(fresh);
  await fresh.up(values.image);
  const wanted = await fresh.inspect("{{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} capdrop={{.HostConfig.CapDrop}} security={{.HostConfig.SecurityOpt}} arch={{.Platform}}");
  note(wanted);
  assert.match(wanted, /^10001:10001 readonly=true capdrop=\[ALL\] security=\[no-new-privileges:true\]/);
  note((await fresh.shell("id; command -v node npx; botkins --version; uname -m")).trim().split("\n").join(" | "));
  await setUp(fresh);
  note("terminal chat: " + (await fresh.botkins(["chat", "Nova", "-m", "Say hello from the terminal"])).trim().split("\n").at(-1));
  const say = phone(fresh, "Fixture phone");
  const first = await say("Hello over the local network");
  assert.equal(first.route, "direct");
  assert.ok(first.chat.pieces > 1, "the reply did not stream to the phone");
  note(`phone: paired, reply in ${first.chat.pieces} pieces`);
  await fresh.healthy();
  note("health check: healthy");

  step("The bot uses the private desktop's browser");
  await browserAsBefore(fresh, say);
  if (values["secret-file"]) {
    const where = await fresh.shell("grep -o '\"source\":\"[a-z]*\"' /var/lib/botkins/data/keystore.json; ls /var/lib/botkins/data/host.key 2>/dev/null || echo 'no key file in the volume'");
    note("host key: " + where.trim().split("\n").join(" | "));
  }

  step("The container is restarted, and then replaced by a new one on the same volume");
  const before = await count(fresh);
  await fresh.compose(["restart"]);
  await fresh.ready();
  await say("Still there after a restart?");
  await fresh.up(values.image);
  await say("And in a new container?");
  assert.ok((await count(fresh)) > before, "the chats of before are gone");
  note("`botkins update`: " + (await fresh.botkins(["update", "--check"])).trim().split("\n")[0]);
  await browserAsBefore(fresh, say);
  step("Memory at rest, a minute and a half after the last turn");
  await memory(fresh, values.image);

  if (values.old) {
    step("A volume that the earlier image made goes on under the new one, and under the earlier one again");
    await fresh.compose(["down", "--timeout", "20"]);
    await carried.up(values.image);
    assert.equal(await count(), made0, "chats went missing under the new image");
    await speak("Hello from the new release, to the phone of the earlier one");
    await browserAsBefore(carried, speak);
    const second = phone(carried, "Second phone");
    await second("A phone paired with the new release");
    const made1 = await count();
    note(`new image on the same volume: ${made0} chats of before, ${made1} now, the phone still paired`);
    assert.ok((await carried.botkins(["chats", "list", "--json"])).includes("Nova"));

    await carried.up(values.old);
    assert.equal(await count(), made1, "chats went missing back under the earlier image");
    await speak("And back on the earlier release");
    await second("The phone of the new release, on the earlier one");
    await browserAsBefore(carried, speak);
    note(`back on the earlier image: ${await count()} chats, both phones work`);
    await carried.healthy();

    await carried.up(values.image);
    await speak("And forward once more");
    await second("Still paired");
    note(`forward again: ${await count()} chats`);
  }
  failed = false;
  console.log("\nDOCKER END TO END: PASSED");
} finally {
  if (failed) {
    for (const box of made) {
      try {
        console.error(await box.compose(["logs", "--no-color", "--tail", "40"]));
      } catch {
        // Nothing to show.
      }
    }
  }
  if (!values.keep) {
    for (const box of made) {
      try {
        await box.remove();
      } catch (error) {
        console.error("Could not remove " + box.project + ": " + error.message);
      }
    }
    rmSync(work, { recursive: true, force: true });
  } else console.log("Kept: " + made.map((box) => box.project).join(", ") + ", " + work);
  await stopPage();
  await model.close();
}

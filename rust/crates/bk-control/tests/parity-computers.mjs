// The part of parity.mjs about the person's other computers. Each host is paired with two made-up computers of its own
// (bk-fleet/tests/host.mjs: the real JavaScript link host with the demo backend), and the same command lines are run on
// what is there: with one of them focused and in the unified view, while a computer is there, while it is gone and when it
// is back.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const fake = join(dirname(fileURLToPath(import.meta.url)), "../../bk-fleet/tests/host.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One made-up computer, under the given name. */
async function computer(name) {
  const dir = mkdtempSync(join(tmpdir(), "bk-computer-"));
  const child = spawn(process.execPath, [fake, dir], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const line = await lines.next();
    if (line.done) throw new Error(`the made-up computer ${name} ended`);
    return JSON.parse(line.value);
  };
  const { port } = await read();
  let sent = 0;
  const ask = async (cmd, more = {}) => {
    child.stdin.write(JSON.stringify({ id: ++sent, cmd, ...more }) + "\n");
    const answer = await read();
    if (!answer.ok) throw new Error(answer.error);
    return answer.result;
  };
  await ask("rename", { name });
  const stop = async () => {
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end();
    await Promise.race([ended, sleep(5000).then(() => child.kill("SIGKILL"))]);
    rmSync(dir, { recursive: true, force: true });
  };
  return { address: `127.0.0.1:${port}`, ask, stop };
}

/** `status` says much about its own process; the comparison is of what it says about the computers. */
const computersIn = ({ using, unified, hosts, workspace }) => ({ using, unified, hosts, workspace });

/**
 * `sides` are the two hosts, each `{ name, socket, pair(address, code) }`; `pair` gives the computer's `id`, and `here` when
 * the host calls this computer something its list of computers doesn't. `run`, `parsed`, `normaliser` and `differences`
 * are parity.mjs's own. Returns how many command lines were compared and how many differed.
 */
export async function compareComputers(sides, { run, parsed, normaliser, differences, known, show }) {
  let compared = 0;
  let failures = 0;
  const computers = [];
  const call = async (side, argv) => run(side.socket, ["--socket", side.socket, ...argv, "--json"]);

  /** The same words on both sides (a function of the side, when an id is in them). */
  async function step(words, pick) {
    const answers = [];
    let line = "";
    for (const side of sides) {
      const argv = typeof words === "function" ? words(side) : words;
      line ||= argv.join(" ");
      const answer = await call(side, argv);
      side.last = parsed(answer.out);
      if (pick && answer.exit === 0) answer.out = JSON.stringify(pick(side.last));
      // What can only differ: this computer's name, and the ids and addresses of the computers each side has of its own.
      const scrub = (text) => side.own.reduce((said, [from, to]) => said.replaceAll(from, to), text);
      answers.push(side.normal({ exit: answer.exit, out: scrub(answer.out), err: scrub(answer.err) }));
    }
    const [fromJs, fromRust] = answers;
    compared += 1;
    const same = JSON.stringify(fromJs) === JSON.stringify(fromRust);
    if (show) console.log(`${same ? "same" : "DIFFERENT"}: botkins ${line}\n  js:   ${JSON.stringify(fromJs).slice(0, 600)}\n  rust: ${JSON.stringify(fromRust).slice(0, 600)}`);
    if (same || known[line]) return;
    failures += 1;
    console.error(`DIFFERENT (computers, step ${compared}): botkins ${line}`);
    console.error(`  exit: js ${fromJs.exit}, rust ${fromRust.exit}`);
    for (const found of differences(parsed(fromJs.out), parsed(fromRust.out))) console.error("  " + found);
    if (fromJs.err !== fromRust.err) console.error(`  stderr: js ${JSON.stringify(fromJs.err.slice(0, 300))} / rust ${JSON.stringify(fromRust.err.slice(0, 300))}`);
  }

  /** Waits until each side's list of computers says so. */
  async function until(what, test) {
    for (const side of sides) {
      const end = Date.now() + 60_000;
      for (;;) {
        const status = parsed((await call(side, ["hosts", "list"])).out);
        if (status?.hosts && test(status.hosts)) break;
        if (Date.now() > end) throw new Error(`${side.name}: never ${what}: ${JSON.stringify(status)}`);
        await sleep(250);
      }
    }
    // What a computer sends after it is there, and after a change on it.
    await sleep(1500);
  }
  const settle = () => sleep(1500);
  const online = (names) => (hosts) => names.every((name) => hosts.find((host) => host.name === name)?.state === "online");
  const away = (name) => (hosts) => hosts.find((host) => host.name === name)?.state !== "online";
  const each = async (name, command) => {
    for (const side of sides) await side.computers[name].ask(command);
  };

  /** Every other command on the chats and bots of the computer in view (`side.chat`, `side.sent`, `side.bot`). */
  async function rest() {
    const on = (which, ...words) => step((side) => [...words.slice(0, 2), side[which], ...words.slice(2)]);
    for (const words of [
      ["chats", "export", "--format", "md"],
      ["chats", "goal", "show"],
      ["chats", "goal", "pause"],
      ["chats", "queue"],
      ["chats", "unqueue", "1"],
      ["chats", "send-now", "1"],
      ["chats", "stop-helper"],
      ["chats", "mentions"],
      ["chats", "react", "1", "👍"],
      ["chats", "card", "0", "dismiss"],
      ["chats", "retry"],
      ["chats", "regenerate-title"],
      ["chats", "compact"],
      ["chats", "project", "--none"],
      ["chats", "aside", "and the date?"],
      ["chats", "rename", "Checkout coupons"],
      ["chats", "read"],
      ["chats", "fork", "--at", "2"],
      ["chats", "switch-fork", "nothing"],
    ]) {
      await on("chat", ...words);
      await settle();
    }
    await step((side) => ["chats", "list", "--bot", side.bot]);
    await step((side) => ["chats", "search", "plan", "--bot", side.bot]);
    await step((side) => ["chats", "sections", "set", side.sent, "--none"]);
    for (const words of [["edit", "--role", "Planner"], ["remove", "--yes"], ["tools"], ["skills"], ["access"], ["memory"], ["profile"], ["learning"], ["proactive"], ["flags"], ["menu"]]) {
      await step((side) => ["bots", words[0], side.bot, ...words.slice(1)]);
    }
    await step((side) => ["chat", side.bot, "--new", "-m", "One more thing"]);
    await settle();
    await step((side) => ["chats", "delete", side.chat, "--yes"]);
    await settle();
    await step(["chats", "list"]);
    await step(["workers", "list"]);
    await step(["routines", "list"]);
    await step(["projects", "list"]);
    await step(["tasks", "list"]);
  }

  try {
    for (const side of sides) {
      // Named the same on both, so that the rest of this computer's answers are too.
      const status = parsed((await call(side, ["hosts", "list"])).out);
      side.own = [[JSON.stringify(status.localName).slice(1, -1), "<here>"]];
      side.normal = normaliser();
      side.computers = {};
      for (const name of ["Alpha", "Beta"]) {
        const made = await computer(name);
        computers.push(made);
        side.computers[name] = made;
        const { id, here } = await side.pair(made.address, (await made.ask("pairing")).code);
        if (here && !side.own.some(([from]) => from === here)) side.own.push([here, "<here>"]);
        side.own.push([encodeURIComponent(id), `<${name}>`], [id, `<${name}>`], [made.address, `<${name}-address>`]);
      }
    }

    // ── one computer focused ──
    await step(["hosts", "list"]);
    await step(["hosts", "focus", "nobody"]);
    await step(["hosts", "focus", "Alpha"]);
    await until("saw Alpha", online(["Alpha"]));
    await step(["hosts", "list"]);
    await step(["status"], computersIn);
    await step(["bots", "list"]);
    for (const side of sides) side.bot = side.last[0].name;
    await step(["chats", "list"]);
    for (const side of sides) side.chat = side.last[0].id;
    await step((side) => ["chats", "show", side.chat]);
    await step((side) => ["chats", "messages", side.chat, "--last", "4"]);
    await step((side) => ["chat", side.bot, "-m", "Plan my week"]);
    for (const side of sides) side.sent = side.last.chatId;
    await settle();
    await step((side) => ["chats", "messages", side.sent, "--last", "3"]);
    // It asks before it goes on, and there is no terminal to say yes at.
    await step((side) => ["chat", side.bot, "-m", "please approve the booking"]);
    await settle();
    await step((side) => ["chats", "approve", side.sent]);
    await step((side) => ["chats", "stop", side.sent]);
    await step((side) => ["chats", "rename", side.sent, "Week", "plan"]);
    await step((side) => ["chats", "flags", side.sent, "--pin"]);
    await settle();
    await step((side) => ["chats", "show", side.sent]);
    await step(["chats", "list"]);
    await step(["chats", "show", "nothing"]);
    await step(["chats", "search", "plan"]);
    await rest();

    // It goes away.
    await each("Alpha", "close");
    await until("lost Alpha", away("Alpha"));
    await step(["hosts", "list"]);
    await step(["status"], computersIn);
    await step(["bots", "list"]);
    await step(["chats", "list"]);
    await step((side) => ["chats", "show", side.sent]);
    await step((side) => ["chats", "messages", side.sent]);
    await step((side) => ["chat", side.bot, "-m", "Still there?"]);
    await step((side) => ["chats", "stop", side.sent]);

    // And is back.
    await each("Alpha", "open");
    await until("saw Alpha again", online(["Alpha"]));
    await step(["bots", "list"]);
    await step(["chats", "list"]);
    await step((side) => ["chat", side.bot, "-m", "Welcome back"]);
    await settle();
    await step((side) => ["chats", "messages", side.sent, "--last", "2"]);

    // ── all of them together ──
    await step(["hosts", "focus", "local"]);
    // The connections have only just begun: whether the first is through already is a matter of milliseconds. The way to
    // each computer is compared below, once both are there.
    await step(["hosts", "unified", "on"], (said) => ({ ...said, hosts: said.hosts.map(({ route, transport, ...host }) => host) }));
    await until("saw both", online(["Alpha", "Beta"]));
    await step(["hosts", "list"]);
    await step(["status"], computersIn);
    await step(["bots", "list"]);
    for (const side of sides) side.bot = side.last.find((bot) => bot.hostName === "Beta").id;
    await step(["chats", "list"]);
    for (const side of sides) side.chat = side.last.find((chat) => chat.hostName === "Beta").id;
    await step((side) => ["chats", "show", side.chat]);
    await step((side) => ["chats", "messages", side.chat, "--last", "4"]);
    await step((side) => ["chat", side.bot, "-m", "Plan my week"]);
    for (const side of sides) side.sent = side.last.chatId;
    await settle();
    await step((side) => ["chat", side.bot, "-m", "please approve the booking"]);
    await settle();
    await step((side) => ["chats", "approve", side.sent]);
    await step((side) => ["chats", "stop", side.sent]);
    await step((side) => ["chats", "show", side.sent]);
    await step((side) => ["chats", "messages", side.sent, "--last", "3"]);
    await rest();

    await each("Beta", "close");
    await until("lost Beta", away("Beta"));
    await step(["hosts", "list"]);
    await step(["status"], computersIn);
    await step(["bots", "list"]);
    await step(["chats", "list"]);
    await step((side) => ["chats", "show", side.sent]);
    await step((side) => ["chats", "messages", side.sent]);
    await step((side) => ["chat", side.bot, "-m", "Still there?"]);
    await step((side) => ["chats", "stop", side.sent]);

    await each("Beta", "open");
    await until("saw Beta again", online(["Alpha", "Beta"]));
    await step(["bots", "list"]);
    await step(["chats", "list"]);
    await step((side) => ["chat", side.bot, "-m", "Welcome back"]);
    await settle();
    await step((side) => ["chats", "messages", side.sent, "--last", "2"]);
    await step(["hosts", "unified", "off"]);
  } finally {
    await Promise.all(computers.map((made) => made.stop()));
  }
  return { compared, failures };
}

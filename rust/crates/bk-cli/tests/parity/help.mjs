// `--help` of every command, `help --json`, and the refusals of the command line itself.
import { COMMANDS } from "../../../../../desktop/cli/commands/index.mjs";

const leaves = (command, path) => [path, ...Object.entries(command.commands ?? {}).flatMap(([name, sub]) => leaves(sub, [...path, name]))];
// The Rust build has the Botkins harness only: nothing to choose, no `pi` group and no option of Pi's. It has no Node.js
// either, so `doctor` checks none.
const built = Object.entries(COMMANDS).filter(([name]) => name !== "pi");
const all = built.flatMap(([name, command]) => leaves(command, [name])).filter((path) => path.join(" ") !== "preferences harnesses");
const KEYS = "[^\\n]*\\n +takes: [^\\n]*\\n";
const DOCK = [
  ["dock.enabled", "on | off", "Show the dock over other apps (the desktop app on a Mac or Windows)"],
  ["dock.style", "droplet | composer | roster", "The dock's shape: one drop of glass, your primary bot on a message box, or every bot"],
  ["dock.place", "top | left | right | bottom-left | bottom-right", "Where the dock sits; choosing one moves it to the middle of that edge"],
].map(([key, takes, about]) => "  " + key.padEnd(34) + about + "\n" + " ".repeat(36) + "takes: " + takes + "\n").join("");
// So is the Home screen, which follows the avatar animations.
const HOME = "  " + "appearance.homeScreen".padEnd(34) + "What Home shows in the app's window: your bots' faces, or the Bots list\n" + " ".repeat(36) + "takes: faces | bots\n";
/** What the JavaScript command line says, and what this one says there. */
const WORDS = [
  ["Checks Node.js, the data folder", "Checks the data folder"],
  // This host's Copilot SDK and runtime update with Botkins. An older host installs them itself, so the option stays.
  ["Update a provider CLI or the GitHub Copilot SDK and runtime when idle", "Update a provider CLI when idle"],
  ["The GitHub Copilot runtime's release channel. Botkins keeps the choice", "The Copilot runtime's release channel, for a host on 0.18.2 or earlier. Botkins keeps the choice"],
  ["Run `botkins providers update copilot` to update this host's copy of the GitHub Copilot SDK from npm. Botkins uses stable releases in the same major version and leaves global installs alone. On a host that reports the Copilot runtime, the same command also updates the runtime; `--channel prerelease` opts in to preview runtimes and `--channel stable` goes back.", "GitHub Copilot's SDK and runtime update with Botkins. A host on 0.18.2 or earlier installs them itself: there `botkins providers update copilot` updates both, and `--channel prerelease` or `--channel stable` chooses the runtime."],
  ["Run `botkins providers update copilot` to install available updates when idle.", "They update with Botkins. A host on 0.18.2 or earlier installs them itself, with `botkins providers update copilot`."],
  ["Let the Botkins harness (not Botkins legacy) use the execute tool", "Let bots use the execute tool"],
  ["Keep Botkins harness chats (not Botkins legacy) warm with", "Keep chats warm with"],
  ["The Botkins harness's model meter after each tool round:", "The model meter after each tool round:"],
  ["How tools load on a turn: auto (default: on demand on the Botkins harness, up front elsewhere), always or deferred on every harness", "How tools load on a turn: auto (default: on demand), always (every allowed tool up front) or deferred (on demand)"],
  [new RegExp("  harness  " + KEYS), ""],
  [new RegExp("  harnessEngine  " + KEYS), ""],
  ["Count turns by harness ID: botkins, legacy (Botkins legacy), copilot, pi, claude, codex, opencode, an ACP agent ID or unknown", "Count only the turns of one harness, by its ID: botkins, or one that an older version ran (legacy, copilot, pi, claude, codex, opencode, an agent's ID or unknown)"],
  ["steers it live into the assignee's active turn on harnesses that support steering (Botkins, Copilot, native ChatGPT) in arrival order. When idle, between stages, waiting at a gate, or on a harness without live steering, it queues", "steers it live into the assignee's active turn in arrival order. When idle, between stages or waiting at a gate, it queues"],
  ["Search the messages of every chat, on every harness", "Search the messages of every chat"],
  ["the message steers it when its harness takes one mid-turn; otherwise it waits", "the message steers its turn where it can; otherwise it waits"],
  ["OpenCode, an agent that speaks ACP, or an endpoint", "OpenCode, or an endpoint"],
  [" [--exposure <direct|deferred|codemode>]", ""],
  [" [--exposure <tool=direct|deferred|codemode|default>]…", ""],
  // The dock came after that host was frozen.
  [/(?=  foldTools  )/, HOME],
  [/(?=  sidebar\.order  )/, DOCK],
  [" --exposure tool=deferred overrides Pi's MCP exposure for this bot (use tool=default to inherit the server default).", ""],
];
const words = (text) => WORDS.reduce((said, [js, here]) => (typeof js === "string" ? said.split(js).join(here) : said.replace(js, here)), text);
/** What this one leaves out of a list: Pi's group and option, and the command that lists harnesses. */
const left = (item) => item?.name === "pi" || item?.name === "--exposure" || item?.command === "preferences harnesses";
const ours = (value) => {
  if (typeof value === "string") return words(value);
  if (Array.isArray(value)) return value.filter((item) => !left(item)).map(ours);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, ours(item)]));
  return value;
};
const fitted = (lines) => {
  const rows = [...lines.matchAll(/^  (.+?) {2,}(.*)$/gm)];
  const wide = Math.max(...rows.map(([, name]) => name.length));
  return rows.map(([, name, says]) => "  " + name.padEnd(wide) + "  " + says + "\n").join("");
};
export const asBuilt = ({ stdout }) => {
  if (stdout.startsWith("{")) return { stdout: JSON.stringify(ours(JSON.parse(stdout))) + "\n" };
  const said = words(stdout).replace(/^  pi  .*\n/m, "");
  const less = said.replace(/^  --exposure .*\n/m, "");
  // A list is as wide as its longest name, and here that was the one left out.
  if (less !== said) return { stdout: less.replace(/(?<=\nOptions:\n)(?:  .*\n)+/, fitted) };
  return { stdout: /^  harnesses  /m.test(less) ? less.replace(/^  harnesses  .*\n/m, "").replace(/^  (show|set) +/gm, (_, name) => "  " + name.padEnd(4) + "  ") : less };
};
const cases = [
  ...all.flatMap((path) => [{ name: "help " + path.join(" "), argv: [...path, "--help"] }]),
  ...all.filter((path) => path.length === 1).map((path) => ({ name: "help --json " + path[0], argv: ["help", path[0], "--json"] })),
  { name: "help", argv: ["help"] },
  { name: "no words", argv: [] },
  { name: "help --json", argv: ["help", "--json"] },
  { name: "version", argv: ["--version"] },
  { name: "version json", argv: ["-V", "--json"] },
  { name: "unknown", argv: ["frobnicate"] },
  { name: "unknown json", argv: ["frobnicate", "--json"] },
  { name: "unknown help word", argv: ["help", "frobnicate"] },
  { name: "unknown sub", argv: ["bots", "frobnicate"] },
  { name: "group without word", argv: ["bots"] },
  { name: "unknown option", argv: ["bots", "list", "--bogus"] },
  { name: "unknown short", argv: ["bots", "list", "-x"] },
  { name: "missing value", argv: ["bots", "add", "x", "--role"] },
  { name: "ambiguous value", argv: ["bots", "add", "x", "--role", "--instructions"] },
  { name: "flag with value", argv: ["bots", "list", "--json=1"] },
  { name: "dashes after --", argv: ["bots", "remove", "--yes", "--", "-id"] },
  { name: "data-dir value is no word", argv: ["--data-dir", "/tmp", "frobnicate"] },
];
export default cases.map((item) => ({ ...item, asBuilt }));

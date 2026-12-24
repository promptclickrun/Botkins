// The command line's own rules, from desktop/test/terminal-cli.test.mjs: where options may stand, an id or a value that
// starts with a dash, and what a failure says to a person and to a program, with its exit code.
const device = (args) => ({ id: args[0], name: args[1] ?? "Phone" });
const named = (args) => ({ id: args[0], name: args[0], role: "", instructions: "" });
const rename = { "devices.rename": device };
const ID = "-Ab3_x9Zq-Kp";
const dashed = {
  "devices.rename": device,
  "devices.setPerson": (args) => ({ id: args[0], name: "Phone", person: args[1] }),
  "devices.remove": (args) => ({ removed: args[0], name: "Phone" }),
  "bots.get": named,
  "bots.edit": (args) => ({ id: args[0], name: args[1]?.name ?? args[0], role: "" }),
  "bots.remove": named,
  "bots.tools": (args) => ({ id: args[0], name: args[0], tools: [], skills: [] }),
  "bots.tools.set": (args) => ({ id: args[0], name: args[0], tools: [], skills: [] }),
  "routines.run": named,
  "routines.pause": (args) => ({ id: args[0], name: args[0], enabled: false }),
  "routines.list": [],
  "tools.get": (args) => ({ id: args[0], name: args[0], kind: "web", url: "https://x.example", enabled: true, env: [], headers: [] }),
  "tools.remove": (args) => ({ removed: args[0], name: args[0] }),
  "skills.enable": (args) => ({ name: args[0], enabled: true }),
};
const afterDashes = [
  ["devices", "rename", "--", ID, "Kitchen phone"],
  ["devices", "set-person", "--", ID, "Sam"],
  ["devices", "remove", "--yes", "--", ID],
  ["bots", "edit", "--name", "Nova", "--", ID],
  ["bots", "edit", "--reading-voice", "nova", "--reading-speed", "1.25", "--live-provider", "", "--", ID],
  ["bots", "edit", "--same-voice", "--", ID],
  ["bots", "remove", "--yes", "--", ID],
  ["bots", "tools", "--", ID],
  ["routines", "run", "--", ID],
  ["routines", "pause", "--", ID],
  ["tools", "show", "--", ID],
  ["tools", "remove", "--yes", "--", ID],
  ["skills", "enable", "--", ID],
  // An option's value is given with "=".
  ["routines", "list", "--bot=" + ID],
  ["bots", "tools", "Nova", "--off=" + ID, "--on=" + ID],
  ["bots", "edit", "Nova", "--name=" + ID],
];
// As a plain word, or as a value after a space, it is refused, and the refusal says the rule.
const plain = [
  ["devices", "remove", "--yes", ID],
  ["devices", "rename", ID, "Kitchen"],
  ["routines", "list", "--bot", ID],
  ["bots", "tools", "Nova", "--off", ID],
  ["tools", "show", ID],
];
const refusing = (code, message) => ({ $error: { code, message } });

export default [
  { name: "cli options first", argv: ["--json", "devices", "rename", "d1", "Kitchen phone"], replies: rename },
  { name: "cli options between", argv: ["devices", "--json", "rename", "d1", "status"], replies: rename },
  { name: "cli option words after dashes", argv: ["devices", "rename", "--", "d1", "--odd name"], replies: rename },
  { name: "cli socket elsewhere", argv: ["devices", "rename", "d1", "x", "--socket=/nowhere/x.sock"], replies: rename },
  ...afterDashes.map((argv, at) => ({ name: "cli dash after " + at + " " + argv[0], argv, replies: dashed })),
  ...plain.map((argv, at) => ({ name: "cli dash plain " + at, argv, replies: dashed })),
  { name: "cli stopped list", argv: ["bots", "list"], noServer: true },
  { name: "cli stopped list json", argv: ["bots", "list", "--json"], noServer: true },
  { name: "cli denied", argv: ["bots", "list"], replies: { "bots.list": refusing("DENIED", "This user may not talk to the Botkins service.") } },
  { name: "cli denied json", argv: ["bots", "list", "--json"], replies: { "bots.list": refusing("DENIED", "This user may not talk to the Botkins service.") } },
  { name: "cli not found", argv: ["bots", "remove", "Nobody", "--yes"], replies: { "bots.remove": refusing("NOT_FOUND", "There is no bot called Nobody."), "bots.get": refusing("NOT_FOUND", "There is no bot called Nobody.") } },
  { name: "cli not found json", argv: ["bots", "remove", "Nobody", "--yes", "--json"], replies: { "bots.remove": refusing("NOT_FOUND", "There is no bot called Nobody."), "bots.get": refusing("NOT_FOUND", "There is no bot called Nobody.") } },
  { name: "cli error keeps a name", argv: ["bots", "remove", "x", "--yes"], replies: { "bots.get": refusing("NOT_FOUND", "There is no bot called Zoë \u{1f1e9}\u{1f1ea} ❤️ \u001b[2J."), "bots.remove": refusing("NOT_FOUND", "There is no bot called Zoë \u{1f1e9}\u{1f1ea} ❤️ \u001b[2J.") } },
];

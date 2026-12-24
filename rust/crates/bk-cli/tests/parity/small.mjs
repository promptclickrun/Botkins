// `botkins feedback`, `learning`, `identity`, `telemetry`, `ids` and `resources`
const dirty = "\u001b[2J\u0007";
const refusal = { $error: { message: "Not now.", code: "DENIED" } };
const opened = { "feedback.send": { number: 7, url: "https://github.com/x/y/issues/7" } };
const view = { available: true, on: true, showUpdates: false, revision: 4, consent: { state: "legacy" }, agents: [{ id: "b1", learning: true }, { id: "b2", on: true }, { id: "b3" + dirty }] };
const learning = (set = { view }) => ({ "learning.status": view, "learning.set": set });
const identity = { identity: { name: "Muse" + dirty, emoji: "🎨", role: "Design", about: "Draws" + dirty, source: "Muse", agentId: "a1" } };
const status = { enabled: true, chosen: true, locked: null, objectId: "o1", deviceId: "d1", source: "host" };
const resources = { metrics: { cores: 8, pressure: 12.5, runnable: 3 }, capacity: 6, isolation: "sandbox", jobs: [{ botName: "Ada", kind: "shell", state: "running", reason: "asked", workers: 2, cpuMs: 1234.5 }, { kind: "", state: "queued", workers: 0, cpuMs: 0.4 }] };
const changes = [["on"], ["off"], ["updates", "on"], ["updates", "off"], ["agent", "b1", "off"]];
export default [
  { name: "feedback text", argv: ["feedback", "It broke", "--text", "Steps"], replies: opened },
  { name: "feedback feature", argv: ["feedback", "Add it", "--feature", "--text", "Why", "--no-diagnostics", "--json"], replies: opened },
  { name: "feedback file", argv: ["feedback", "It broke", "--file", "body.md"], files: { "body.md": "line one\nline two\n" }, replies: opened },
  { name: "feedback stdin", argv: ["feedback", "It broke", "--file", "-"], stdin: "from a pipe\n", replies: opened },
  { name: "feedback file missing", argv: ["feedback", "It broke", "--file", "nope.md"] },
  { name: "feedback no title", argv: ["feedback", "--text", "x"] },
  { name: "feedback two titles", argv: ["feedback", "a", "b", "--text", "x"] },
  { name: "feedback no body", argv: ["feedback", "a"] },
  { name: "feedback both bodies", argv: ["feedback", "a", "--text", "x", "--file", "y"] },
  { name: "feedback empty text", argv: ["feedback", "a", "--text", ""], replies: opened },
  { name: "feedback empty answer", argv: ["feedback", "a", "--text", "x"], replies: { "feedback.send": {} } },
  { name: "feedback null", argv: ["feedback", "a", "--text", "x"], replies: { "feedback.send": null } },
  { name: "feedback refused", argv: ["feedback", "a", "--text", "x"], replies: { "feedback.send": refusal } },

  { name: "learning status", argv: ["learning", "status"], replies: { "learning.status": view } },
  { name: "learning status json", argv: ["learning", "status", "--json"], replies: { "learning.status": view } },
  ...["unset", "skipped", "yes", "no", "other"].map((state) => ({ name: "learning status " + state, argv: ["learning", "status"], replies: { "learning.status": { available: true, consent: { state } } } })),
  { name: "learning status away", argv: ["learning", "status"], replies: { "learning.status": { available: false, recovery: { message: "Still starting." } } } },
  { name: "learning status empty", argv: ["learning", "status"], replies: { "learning.status": {} } },
  { name: "learning status refused", argv: ["learning", "status"], replies: { "learning.status": refusal } },
  { name: "learning status word", argv: ["learning", "status", "x"] },
  { name: "learning on word", argv: ["learning", "on", "x"] },
  { name: "learning off word", argv: ["learning", "off", "x"] },
  { name: "learning updates none", argv: ["learning", "updates"] },
  { name: "learning updates maybe", argv: ["learning", "updates", "maybe"] },
  { name: "learning agent none", argv: ["learning", "agent"] },
  { name: "learning agent one", argv: ["learning", "agent", "b1"] },
  { name: "learning agent maybe", argv: ["learning", "agent", "b1", "maybe"] },
  ...changes.flatMap((words) => [
    { name: "learning " + words.join(" "), argv: ["learning", ...words], replies: learning() },
    { name: "learning " + words.join(" ") + " json", argv: ["learning", ...words, "--json"], replies: learning() },
    { name: "learning " + words.join(" ") + " plain", argv: ["learning", ...words], replies: learning(view) },
    { name: "learning " + words.join(" ") + " conflict", argv: ["learning", ...words], replies: learning({ reason: "conflict", view }) },
    { name: "learning " + words.join(" ") + " away", argv: ["learning", ...words], replies: { "learning.status": { available: false } } },
    { name: "learning " + words.join(" ") + " no revision", argv: ["learning", ...words], replies: { "learning.status": { available: true }, "learning.set": refusal } },
  ]),

  { name: "identity", argv: ["identity"], replies: { "identity.get": identity } },
  { name: "identity json", argv: ["identity", "--json"], replies: { "identity.get": identity } },
  { name: "identity none", argv: ["identity"], replies: { "identity.get": { identity: null } } },
  { name: "identity empty", argv: ["identity"], replies: { "identity.get": {} } },
  { name: "identity bare name", argv: ["identity"], replies: { "identity.get": { identity: { name: "M", agentId: "a" } } } },
  { name: "identity refused", argv: ["identity"], replies: { "identity.get": refusal } },
  { name: "identity word", argv: ["identity", "x"] },
  { name: "identity set none", argv: ["identity", "set"] },
  { name: "identity set two", argv: ["identity", "set", "a", "b"] },
  { name: "identity set", argv: ["identity", "set", "Muse"], replies: { "identity.set": identity } },
  { name: "identity set all", argv: ["identity", "set", "Muse", "--role", "R", "--about", "", "--source", "S", "--emoji", "🎨", "--json"], replies: { "identity.set": identity } },
  { name: "identity set refused", argv: ["identity", "set", "Muse"], replies: { "identity.set": { $error: { message: "Too long.", code: "INVALID" } } } },
  { name: "identity clear", argv: ["identity", "clear"], replies: { "identity.clear": { identity: null } } },
  { name: "identity clear json", argv: ["identity", "clear", "--json"], replies: { "identity.clear": { identity: null } } },
  { name: "identity clear word", argv: ["identity", "clear", "x"] },

  ...[["telemetry", "status"], ["telemetry", "on"], ["telemetry", "off"], ["ids"]].flatMap((words) => {
    const method = words[1] && words[1] !== "status" ? "telemetry.set" : "telemetry.status";
    const name = words.join(" ");
    return [
      { name, argv: words, replies: { [method]: status } },
      { name: name + " json", argv: [...words, "--json"], replies: { [method]: status } },
      { name: name + " locked", argv: words, replies: { [method]: { ...status, enabled: false, locked: "DO_NOT_TRACK" } } },
      { name: name + " locked env", argv: words, replies: { [method]: { ...status, enabled: false, locked: "BOTKINS_TELEMETRY", trial: true } } },
      { name: name + " locked config", argv: words, replies: { [method]: { ...status, enabled: false, locked: "config" } } },
      { name: name + " locked odd", argv: words, replies: { [method]: { ...status, enabled: false, locked: "policy", source: null } } },
      { name: name + " empty", argv: words, replies: { [method]: {} } },
      { name: name + " null", argv: words, replies: { [method]: null } },
      { name: name + " refused", argv: words, replies: { [method]: refusal } },
      { name: name + " word", argv: [...words, "x"] },
    ];
  }),

  { name: "resources", argv: ["resources"], replies: { resources } },
  { name: "resources json", argv: ["resources", "--json"], replies: { resources } },
  { name: "resources quiet", argv: ["resources"], replies: { resources: { metrics: { cores: 2 }, capacity: 1, isolation: "none", jobs: [] } } },
  { name: "resources empty", argv: ["resources"], replies: { resources: {} } },
  { name: "resources no jobs", argv: ["resources"], replies: { resources: { metrics: {} } } },
  { name: "resources refused", argv: ["resources"], replies: { resources: refusal } },
  { name: "resources stopped", argv: ["resources"], noServer: true },
  { name: "resources word", argv: ["resources", "x"] },

  // With no service running, the file in the data folder is read and changed directly.
  ...[
    ["kept", { enabled: true }, {}],
    ["turned off", { enabled: false, offBy: "here" }, {}],
    ["off by a phone", { enabled: false, offBy: "phone" }, {}],
    ["tracked", { enabled: true }, { env: { DO_NOT_TRACK: "1" } }],
    ["env", { enabled: false }, { env: { BOTKINS_TELEMETRY: "off" } }],
    ["config", { enabled: true }, { config: { telemetry: { enabled: false } } }],
    ["bad config", { enabled: true }, { config: { link: { port: "x" } } }],
  ].flatMap(([kind, saved, { env, config }]) =>
    [["telemetry", "status"], ["telemetry", "on"], ["telemetry", "off"], ["ids"]].flatMap((words) =>
      [[], ["--json"]].map((json) => ({
        name: words.join(" ") + " alone " + kind + json.join(""),
        argv: [...words, ...json],
        noServer: true,
        env,
        files: { "d/data/telemetry.json": JSON.stringify({ objectId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222", ...saved }), ...(config && { "d/config.json": JSON.stringify(config) }) },
      })),
    ),
  ),
];

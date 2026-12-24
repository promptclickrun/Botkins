// Arguments for calls whose checks are too particular for the search to find alone: a UUID, a token's own shape, a fixed set of fields.
const hex48 = "0123456789abcdef".repeat(3);
const timestamp = "2026-01-02T03:04:05.000Z";
// Names for the time zone of a message: what V8's Intl takes and what it does not, offsets and old aliases among them.
const ZONES = ["+02:00", "+0200", "+02", "-23:59", "+23:59", "+24:00", "+2:00", "-00:00", "+00:00", "+00", "+02:60", "+02:5", "+02:00:00", "\u221202:00", "02:00", "+0", "UTC", "utc", "GMT", "gmt", "Z", "Etc/GMT+5", "Etc/GMT+14", "Etc/GMT-14", "Etc/GMT+15", "EST", "est", "EST5EDT", "CST6CDT", "PST8PDT", "europe/paris", "EUROPE/PARIS", "Europe/Paris", "America/New_York", " America/New_York ", "Not/AZone", "", "  ", "America/Argentina/Buenos_Aires", "america/argentina/buenos_aires", "Asia/Calcutta", "Asia/Kolkata", "US/Pacific", "us/pacific", "Japan", "Zulu", "Universal", "GB", "Etc/UTC", "UCT", "America/Indiana/Knox", "Asia/Katmandu", "Europe/Kiev", "Pacific/Kanton", "Antarctica/Troll", "America/Nuuk", "Asia/Ho_Chi_Minh", "Etc/Unknown", "Factory", "localtime", "posixrules", "right/UTC", "posix/UTC", "SystemV/EST5", "GMT0", "GMT+0", "Greenwich", "W-SU", "NZ", "ROC", "Cuba", "America/Montreal", "Africa/Asmera", "Atlantic/Faeroe", "Asia/Tokyo", "Australia/Lord_Howe", "America/St_Johns", "Pacific/Chatham", "Africa/Cairo", "UTC\u200b", "UTC\n", "A".repeat(65), "Europe/" + "a".repeat(57)];
const uploads = (n) => Array.from({ length: n }, (_, i) => ({ path: `/uploads/dev1/f${i}.png`, name: `f${i}` }));
const longest = { provider: "p".repeat(300), email: "e".repeat(300), username: "u".repeat(300), imap: "i".repeat(300), smtp: "s".repeat(300), label: "l".repeat(300), serverId: "v".repeat(300) };
const agent = { kind: "agent", agentId: "ag1", name: "Helper", role: "Fixer", via: "x" };
export const SEEDS = {
  send: [
    ...[9, 10, 11, 12].map((n) => ["bot1", "hi", { attachments: uploads(n) }]),
    ["bot1", "hi", { attachments: [{ path: "/uploads/dev1/a.png", name: "a.png" }, { path: "/etc/passwd" }, { path: "/uploads/dev1/a.png" }, { path: "/uploads/dev1/b.txt", name: "../b?.txt" }, "/uploads/dev1/c", null], mentions: [{ path: "/work/a.md", name: "a" }], tz: "Europe/Paris", location: "Home" }],
    ...ZONES.map((tz) => ["bot1", "hi", { tz }]),
    ["bot1", "hi", { from: agent }], ["bot1", "hi", { from: { kind: "agent", agentId: "bot1", name: "Helper" } }], ["bot1", "hi", { from: { ...agent, extra: 1 } }], ["bot1", "hi", { from: { kind: "agent", agentId: "ag1" } }], ["bot1", "hi", { from: { kind: "owner" } }],
  ],
  // Mail with every field at its longest, and notes at the longest a task's stage takes.
  "mcpCatalog.addMail": [[longest, "pw"], [longest, "p".repeat(4000)], [{ ...longest, email: "e".repeat(301) }, null], [{ ...longest, label: "l".repeat(301) }, null], [{ provider: "gmail", email: "a@b.c", starttls: true, organize: 1, send: true, bots: ["bot1"] }, null, { shared: true }]],
  moveTaskStage: [["t1", "s1"], ["t1", "s1", "n".repeat(4000)], ["t1", "s1", "n".repeat(4001)]],
  taskStageGate: [["t1", "approve"], ["t1", "ship", "n".repeat(4000)], ["t1", "send_back", "n".repeat(4001)]],
  saveTask: [
    ...[9, 10, 11].map((n) => [{ id: "t1", title: "x", attachments: uploads(n) }]),
    [{ id: "t1", title: "x", attachments: [{ path: "/uploads/dev1/old.png" }, { path: "/uploads/dev1/new.png", name: "n" }, "/uploads/dev1/s.png", "/etc/x", { path: "/uploads/dev1/new.png" }, null, { name: "no path" }] }],
    [{ title: "y", attachments: [{ path: "/uploads/dev1/old.png" }] }],
  ],
  botMemoryImportConfirm: [["bot1", "imp_abcdefgh12", ["c1", "c2"]]],
  peopleMerge: [[{ sourceSlug: "ann-lee", targetSlug: "bob-ray" }]],
  improvementRead: [[{ version: 1 }]],
  improvementMutate: [[{ version: 1 }]],
  "chat.a2uiFunction": [["chat1", { kind: "callAgentFunction", surfaceId: "s1", functionCallId: "f1", callFunction: { "@call": "now" } }]],
  changeChatGoal: [
    ["chat1", { action: "pause", expected: "v1" }],
    ["chat1", { action: "start", title: "Ship it", description: "Soon", links: ["https://example.com/a"], agent: { botId: "bot1" } }],
    ["chat1", { action: "edit", expected: "v1", title: "Ship it", description: "Soon", links: ["https://example.com/a", "https://example.com/a"] }],
  ],
  githubAgentSetRepo: [["acme/app", {}], ["acme/app", { enabled: true }]],
  walletSaveProfile: [[{ revision: 0, contact: { name: "Ann", email: "a@b.co", phone: "123" }, addresses: [], defaultAddressId: null }]],
  goalLetterRead: [["goal1", "2026-01-02"], ["goal1", "2026-01-02", false]],
  "spaces.rollback": [["panel1", "v1"]],
  startProjectJob: [["proj1", { botIds: ["bot1"], prompt: "Do it", mode: "plan" }]],
  startProjectThread: [["proj1", { botIds: ["bot1"], prompt: "Go" }], ["proj1", { botId: "bot1", prompt: "Go" }]],
  "artifacts.saveMarkdown": [["art1", { version: "v1", markdown: "# Hi" }]],
  "market.recipePreview": [["acme/recipe-1", "1.0.0"], ["acme/recipe-1"], ["acme/recipe-1", { version: "1.0.0" }]],
  "market.recipeInstall": [["rvw_abcdefgh12", { expectedHostId: "host1" }], ["rvw_abcdefgh12"]],
  "market.recipeUninstall": [["acme/recipe-1"], ["local/recipe"]],
  "market.recipeDraftInstall": [["draft_" + "a".repeat(32), {}], ["draft_" + "a".repeat(32), { usage: "x", botIds: ["bot1"], ifMatch: "abc" }]],
  "chat.confirmRecipeWorkflow": [["chat1", "a".repeat(32), true], ["chat1", "a".repeat(32), false]],
  "chat.saveWidget": [["chat1", "w1", { title: "Today", size: "small", style: "ink", showNotes: true, showJoin: false, everyMinutes: 30, revision: 1 }], ["chat1", "w1", { remove: true, revision: 2 }]],
  "avatars.result": [[{ token: hex48 }], [{ token: hex48, stage: 1 }]],
  "avatars.cancel": [[{ token: hex48 }]],
  "avatars.save": [[{ token: hex48 }]],
  "avatars.read": [[{ id: "face-" + "ab".repeat(32), format: "drawing" }], [{ id: "face-" + "0".repeat(64), format: "layers" }]],
  "simulators.boot": [[{ deviceId: "dev-1" }], [{ deviceId: "dev-1", hostId: "h1", platform: "ios" }]],
  "simulators.shutdown": [[{ deviceId: "dev-1" }]],
  "chat.a2uiAction": [["chat1", { surfaceId: "s1", sourceComponentId: "c1", name: "go", timestamp }]],
};

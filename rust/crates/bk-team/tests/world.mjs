// One realistic team, made up for the golden vectors: an owner and five members, with chats, work, spaces and workflows.
// Names and secrets are invented. Nothing here comes from a real computer.
import { BUILTIN_ROLES, expandedRole, cleanRole } from "../../../../mobile/link-host/team.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));

const roles = [
  ...BUILTIN_ROLES.map((role) => clone(role)),
  // Narrow: two bots, one project, a short wiki list, one shared workflow.
  cleanRole(expandedRole({
    id: "r_0MAKER0001", name: "Maker", bots: ["b_pip", "b_ink"], projects: ["p_alpha"], pages: ["notes.md", "guides/start.md"], workflows: ["wf_1"],
    perms: {
      agents: ["view", "chat", "manage"], today: ["view", "use", "create", "manage", "delete"], skills: ["read", "use"], mcp: ["view", "use"], plugins: ["view"], settings: ["view", "manage"],
      chats: ["view", "create", "invite", "control", "manage", "export", "upload", "voice"], routines: ["view", "use", "create"], workflows: ["view", "use", "approve", "create"],
      projects: ["view", "contribute", "deleteTodo", "files"], tasks: ["view", "create", "review"], wiki: ["view", "manage"],
    },
  })),
  cleanRole(expandedRole({ id: "r_00TEXT0001", name: "Text only", isolated: true, bots: ["b_pip"], projects: ["p_alpha"], perms: { agents: ["view", "chat"], chats: ["view", "create", "export", "control"], projects: ["view", "files"], tasks: ["view"], wiki: ["view"] } })),
];

export const team = {
  name: "Studio",
  roles,
  groups: [
    { id: "g_everyone", name: "Everyone", roleId: "r_guest" },
    { id: "g_collab", name: "Collaborators", roleId: "r_collab" },
    { id: "g_makers", name: "Makers", roleId: "r_0MAKER0001" },
    { id: "g_text", name: "Text", roleId: "r_00TEXT0001" },
    { id: "g_admin", name: "Admins", roleId: "r_admin" },
  ],
  members: [
    { id: "m_avery", name: "Avery", groupId: "g_collab", joinedAt: 1000, deviceIds: ["dev-a1"] },
    { id: "m_blake", name: "Blake", groupId: "g_everyone", joinedAt: 2000, deviceIds: [] },
    { id: "m_casey", name: "Casey", groupId: "g_makers", joinedAt: 3000, deviceIds: ["dev-c1", "dev-c2"] },
    { id: "m_drew", name: "Drew", groupId: "g_text", joinedAt: 4000, deviceIds: [] },
    { id: "m_eli", name: "Eli", groupId: "g_admin", joinedAt: 5000, deviceIds: ["dev-e1"] },
  ],
  invites: [{ id: "i_1", code: "ABCD2345EFGH", groupId: "g_makers", createdAt: 6000, expiresAt: 9e12 }],
  requests: [
    { id: "q_1", name: "Fay's phone", person: "Fay", platform: "ios", kind: "join", at: 7000, inviteId: "i_1", publicKey: "REQUEST-KEY" },
    { id: "q_2", name: "Old", platform: "android", kind: "join", at: 7100, status: "denied" },
  ],
  chats: { c_invited: ["m_avery", "m_casey"], c_group: ["m_blake", "m_casey"], c_proj: ["m_casey"], c_main: ["m_avery"], c_waiting: ["m_avery"] },
  views: {
    m_avery: {
      bots: { b_pip: { pinned: true }, b_ink: { hidden: true } }, order: ["b_ink", "b_pip"], chats: { c_own: { pinned: true, seen: 100 }, c_invited: { unread: true }, c_group: { archived: true } },
      spaces: { order: ["s_members"], pinned: ["s_today", "s_team"], pinOrder: ["builtin:today", "s_team"], seen: { s_team: 150 }, seenItems: { it_team1: 300 }, notify: { s_team: "all", s_members: "off" } },
      chatSections: { list: [{ id: "sec_1", name: "Work", filters: { bots: ["b_pip"] } }, { id: "sec_2", name: "Later" }, { name: "no id" }], of: { c_own: "sec_1", c_group: "sec_gone" } },
      messagePins: { c_own: [{ index: 2, preview: "hello", pinnedAt: 90, time: 80 }, { index: 2, preview: "dup", pinnedAt: 91 }, { index: -1, preview: "bad", pinnedAt: 1 }, { index: 3, preview: "forked", pinnedAt: 92, fork: "f1" }] },
      showRoutineChats: true, chatDisplay: { steps: "folded", thinking: "hidden" }, carouselOrder: ["b_pip", "b_ink"], chatChipOrder: ["all", "unread"], taskFilters: [],
    },
    m_casey: { bots: {}, order: [], chats: { c_group: { seen: 500 } } },
  },
  spaces: {
    s_team: { access: "team", teamCan: "edit" },
    s_members: { access: "members", grants: [{ id: "m_blake", can: "edit" }, { id: "m_casey", can: "view" }, { id: 7 }] },
    s_link: { access: "link", teamCan: "view", share: { id: "SHARE-1", key: "KEY-1" } },
    s_view: { access: "team" },
    s_private: { access: "private" },
  },
  spaceCopies: [{ id: "COPY-1" }],
  linkSharing: true,
  avatars: {},
};

export const bots = [
  { id: "b_pip", name: "Pip", instructions: "Be brief.", clarificationInstructions: "Ask first.", origin: { kind: "market" }, learnedSkills: ["a"], bundle: { skills: [{ name: "private-skill" }] }, skillsOff: ["private-skill", "web"], pinned: true, hidden: true, sectionId: "x" },
  { id: "b_ink", name: "Ink" },
  { id: "b_main", name: "Main", main: true },
  { id: "b_secret", name: "Secret", createdBy: "m_avery" },
  { id: "b_made", name: "Made", createdBy: "m_blake" },
];

const msg = (role, text, extra = {}) => ({ role, text, ...extra });
export const chats = [
  { id: "c_own", title: "Avery's chat", botId: "b_pip", createdBy: "m_avery", time: 200, count: 2, unread: true, pinned: true, job: { id: "j" }, acceptedPlan: { a: 1 }, canGoal: true, chatGoal: "g", projectId: "p_alpha", inboxActions: [{ id: "a1", members: "chat" }, { id: "a2", members: "workflow" }, { id: "a3", members: "owner" }], last: "hi" },
  { id: "c_invited", title: "Owner's chat with invites", botId: "b_pip", time: 300, count: 3 },
  { id: "c_other", title: "Blake's chat", botId: "b_ink", createdBy: "m_blake", time: 400, count: 1 },
  { id: "c_owner", title: "Owner only", botId: "b_pip", time: 410, count: 1 },
  { id: "c_main", title: "Main", botId: "b_main", main: true, time: 420, count: 0 },
  { id: "c_group", title: "Group", botId: "b_pip", botIds: ["b_pip", "b_ink"], createdBy: "m_avery", time: 600, count: 4 },
  { id: "c_proj", title: "Project chat", botId: "b_pip", createdBy: "m_casey", projectId: "p_beta", time: 700, count: 1 },
  { id: "c_routine", title: "Routine", botId: "b_pip", createdBy: "m_casey", time: 800, count: 1, schedules: [{ id: "r1", routine: true, createdBy: "m_casey", notifyChannels: [{ connectionId: "slack1", conversationId: "C1" }], scriptInput: { a: 1 } }] },
  { id: "c_cut", title: "Cut off", botId: "b_pip", createdBy: "m_casey", time: 805, count: 1, unread: true, unreadFor: "interrupted", schedules: [{ id: "r5", routine: true, createdBy: "m_casey" }] },
  { id: "c_stale", title: "Not cut off", botId: "b_pip", createdBy: "m_casey", time: 806, count: 1, unread: true, schedules: [{ id: "r6", routine: true, createdBy: "m_casey" }] },
  { id: "c_geo", title: "Geofence", botId: "b_pip", createdBy: "m_casey", time: 810, count: 0, schedules: [{ id: "r2", routine: true, cadence: { kind: "geofence" } }] },
  { id: "c_pro", title: "Looks out", botId: "b_pip", createdBy: "m_avery", time: 820, count: 0, schedules: [{ id: "r3", routine: true, proactive: true }], messages: [msg("user", "hi"), msg("assistant", "alert!", { alert: true }), msg("assistant", "plain")] },
  { id: "c_dispatch", title: "Dispatch", botId: "b_pip", hostDispatch: true, time: 830, count: 0 },
  { id: "c_hidden", title: "Hidden bot", botId: "b_secret", createdBy: "m_casey", time: 840, count: 1 },
  { id: "c_waiting", title: "Waiting", botId: "b_pip", time: 850, count: 1, last: "approve?", matchedSectionIds: ["s"], inboxActions: [{ id: "x" }], posted: [1], sessions: { a: 1 }, schedules: [{ proactive: true }] },
  { id: "c_text", title: "Drew's", botId: "b_pip", createdBy: "m_drew", time: 860, count: 1 },
];

export const projects = [
  { id: "p_alpha", name: "Alpha", description: "First", color: "#fff", todos: [{ id: "td1", text: "x" }], createdAt: 1, lastUsed: 2, artifacts: ["a1.png", "a2.png"], createdBy: "owner" },
  { id: "p_beta", name: "Beta", description: "Second", color: "#000", createdAt: 3, lastUsed: 4, createdBy: "m_casey" },
];

export const tasks = [
  { id: "t_1", title: "Review me", body: "b", status: "review", botId: "b_pip", projectId: "p_alpha", priority: "high", createdBy: "m_casey", createdAt: 1, updatedAt: 2, chatId: "c_own", result: "done?" },
  { id: "t_2", title: "Assigned to Avery", status: "todo", projectId: "p_beta", createdBy: "owner", assignee: { kind: "person", id: "m_avery" }, reviewers: [{ kind: "person", id: "m_blake" }] },
  { id: "t_3", title: "Proposal", status: "later", projectId: "p_alpha", createdBy: "m_blake", teamProposal: true },
  { id: "t_4", title: "Child", status: "todo", parentId: "e_1", projectId: "p_beta", createdBy: "owner", orchestrator: { kind: "person", id: "m_drew" } },
  { id: "e_1", kind: "epic", title: "Epic", status: "todo", projectId: "p_beta", createdBy: "owner", orchestrator: { kind: "person", id: "m_eli" } },
  { id: "t_5", title: "Bot review", status: "review", reviewerBotId: "b_ink", projectId: "p_alpha", createdBy: "owner" },
  { id: "t_6", title: "Gate", status: "review", projectId: "p_alpha", createdBy: "owner", gate: { waitingOn: [{ kind: "person", id: "m_casey" }], kind: "person_approval" } },
];

export const workflows = [
  { id: "wf_1", name: "Daily", nodes: [{ id: "n1", kind: "trigger", triggerKind: "schedule" }, { id: "n2", kind: "agent", config: { botId: "b_pip", prompt: "go" } }, { id: "n3", kind: "output", config: { channels: [{ connectionId: "slack1", conversationId: "C1" }] } }] },
  { id: "wf_2", name: "Other bot", nodes: [{ id: "n1", kind: "agent", config: { botId: "b_secret" } }] },
  { id: "wf_geo", name: "Geofence", nodes: [{ id: "n1", kind: "trigger", triggerKind: "geofence" }] },
  { id: "wf_cred", name: "With credential", nodes: [{ id: "n1", kind: "agent", config: { botId: "b_pip", credentials: [{ id: "cred1" }] } }] },
  { id: "wf_chat", name: "Chat", nodes: [{ id: "n1", kind: "model", config: { chatId: "c_own" } }, { id: "n2", kind: "model", config: { routineChatId: "c_owner" } }] },
  { id: "wf_gate", name: "Gate", nodes: [{ id: "n1", kind: "agent", config: { botId: "b_pip", gate: { enabled: true, question: "ok?" } } }] },
];
export const workflowRuns = [
  { id: "wr_1", workflowId: "wf_1", status: "done" },
  { id: "wr_2", workflowId: "wf_2", status: "done" },
  { id: "wr_3", workflowId: "wf_1", triggerKind: "geofence", status: "done" },
  { id: "wr_4", workflowId: "wf_geo", status: "done" },
  { id: "wr_5", workflowId: "wf_cred", status: "waiting" },
];

export const spaces = [
  { id: "s_today", name: "Today", builtin: "today", items: [{ id: "it_t1", botId: "b_pip", updatedAt: 500, by: "owner" }], rev: 3, updatedAt: 500 },
  { id: "s_feed", name: "Feed", builtin: "feed", items: [], rev: 1, updatedAt: 10 },
  { id: "s_team", name: "Team notes", createdBy: "m_avery", items: [{ id: "it_team1", botId: "b_pip", updatedAt: 400, by: "m_blake" }, { id: "it_team2", botId: "b_secret", updatedAt: 450, by: "owner" }, { id: "it_team3", updatedAt: 460, by: "m_avery" }], apps: [{ id: "ap1", title: "App", key: "k", kind: "html", updatedAt: 420, by: "owner" }, { id: "ap2", title: "Hidden app", hidden: true, botId: "b_ink", updatedAt: 1 }], rev: 7, updatedAt: 460 },
  { id: "s_members", name: "Members", createdBy: "owner", items: [{ id: "it_m1", botId: "b_ink", updatedAt: 1 }], rev: 2, updatedAt: 99 },
  { id: "s_link", name: "Link", createdBy: "m_casey", items: [], rev: 0 },
  { id: "s_view", name: "Viewable", createdBy: "m_blake", items: [{ id: "it_v1", updatedAt: 700, by: "m_blake" }], projectId: "p_alpha", rev: 4, updatedAt: 700 },
  { id: "s_private", name: "Private", createdBy: "m_blake", items: [], standalone: true, apps: [{ id: "apx", title: "X", key: "x", kind: "html" }], rev: 1 },
  { id: "s_stand", name: "Standalone", createdBy: "owner", standalone: true, items: [], rev: 1 },
];

export const panels = [
  { id: "pn_1", spaceId: "s_today", botId: "b_pip", chatId: "c_own", refreshChatId: "c_owner", projectId: "p_alpha", lastWriter: "x", routine: { prompt: "secret prompt", every: "day" }, blocks: [{ type: "html", frame: "fr1" }] },
  { id: "pn_2", spaceId: "s_today", botId: "b_secret", blocks: [] },
  { id: "pn_3", spaceId: "s_team", botId: "b_pip", blocks: [], hidden: true },
  { id: "pn_4", botId: "b_ink", spaceId: "s_gone", blocks: [{ type: "text" }] },
  { id: "pn_5", spaceId: "s_today", blocks: [] },
];
export const board = [
  { id: "bd_1", spaceId: "s_today", botId: "b_pip" }, { id: "bd_2", spaceId: "s_feed", botId: "b_ink" }, { id: "bd_3", spaceId: "s_team", botId: "b_pip" }, { id: "bd_4", botId: "b_secret" }, { id: "bd_5" },
];

export const requests = [
  { id: "rq_1", chatId: "c_own", kind: "question" },
  { id: "rq_2", chatId: "c_waiting", kind: "permission" },
  { id: "rq_3", chatId: "c_own", kind: "secure" },
  { id: "rq_4", chatId: "c_own", kind: "question", ownerOnly: true },
  { id: "rq_5", chatId: "c_owner", kind: "question", group: true },
  { id: "rq_6", chatId: "c_own", kind: "question", credentialGrant: true },
  { id: "rq_7", chatId: "c_group", kind: "question", dispatch: true },
  { id: "rq_8", chatId: "x", kind: "question", nodeJob: true },
];

export const live = {
  streams: { c_own: { t: "x" }, c_owner: { t: "y" } }, intents: { c_own: 1 }, thinking: { c_group: 1, c_owner: 1 }, speakers: {}, emotes: { c_own: "e" }, queued: { c_group: [1] }, steerable: { c_own: true },
  typing: { c_own: { m_blake: 1 }, c_other: { x: 1 } }, compactions: { c_other: 1 },
  requests, active: ["c_own", "c_owner", "c_waiting", "c_group"], extra: { keep: true },
};

export const parts = {
  meta: { name: "Sam's Mac", capabilities: ["a", "computer-use-model-v1", "avatar-generation-v2", "personalities-v1", "generated-avatars-v1", "z"], version: "1" },
  chats, bots, projects, tasks, workflows, workflowRuns, panels, board, live,
  runs: [{ id: "run_1", chatId: "c_own", steps: [{ widgetCards: [1] }] }, { id: "run_2", chatId: "c_owner" }],
  childWork: [{ id: "cw1", chatId: "c_own" }, { id: "cw2", chatId: "c_owner" }],
  projectPanels: [{ id: "pp1", spaceId: "s_today" }, { id: "pp2" }, { id: "pp3", spaceId: "s_gone" }],
  voice: { stt: "openai", tts: "azure", live: "gemini", working: { x: 1 }, providers: { openai: { hasKey: true, baseUrl: "https://secret" }, azure: { kind: "speech", hasKey: true, endpoint: "https://e", region: "eu", sttDeployment: "d1" }, elevenlabs: { hasKey: false }, gemini: { hasKey: 1 }, custom: { hasKey: true, baseUrl: "http://x" }, local: { available: true, models: ["m1"] }, codex: { available: true, signedIn: false } } },
  proactive: {
    enabled: true, chatMode: "main", newChatPeople: ["m_avery"],
    bots: {
      b_pip: { enabled: true, interval: 60, people: { m_avery: { on: true }, m_blake: { on: false } }, activity: { m_avery: { chatId: "c_pro", day: "2026-01-01", extra: 1 }, m_blake: { day: "x" } }, chatId: "owner-chat", lastSweepAt: 1, person: "m_avery", log: [1] },
      b_ink: { enabled: false },
      b_secret: { enabled: true },
      bad: null,
    },
  },
  skills: { folders: [{ path: "/Users/x/skills", name: "s" }], plugins: [{ name: "p", source: "file:///tmp/p", url: "https://ok", token: "t", secret: true, value: "hidden", default: "d", headers: { a: 1 } }], disabled: ["x"] },
  mcp: [{ id: "mc1", name: "Shared", command: "node", args: ["x"], env: { K: "v" }, backgroundSync: true, recordTypes: ["a"], inferredRecordTypes: ["b"], apiKey: "k", enabled: true }, { id: "mc2", name: "Avery's", person: "m_avery", url: "C:\\x\\y" }, { id: "mc3", name: "Casey's", person: "m_casey" }],
  plugins: [{ id: "pl1", name: "Plugin", path: "/p", description: "d", password: "p", hasPassword: true }],
  settings: { appearance: { theme: "dark" }, foldTools: true, fastMode: { on: true }, secretSetting: 1, showRoutineChats: false, chatDisplay: { a: 1 } },
  revs: { wiki: 5, artifacts: 3, feedBrief: 2 },
  team: { people: [{ id: "owner", name: "Sam" }] },
  phones: { "dev-a1": { on: true }, "dev-c1": { on: false }, other: { on: true } },
  asks: [{ id: "ak1", deviceId: "dev-a1" }, { id: "ak2", deviceId: "other" }],
  chatSections: [{ id: "x" }],
  "chat:c_own": { id: "c_own", messages: [msg("user", "hi", { tz: "Europe/Oslo", location: { lat: 1 } }), msg("assistant", "yo")], runs: [{ id: "r", widgetCards: [1] }] },
  "chat:c_owner": { id: "c_owner", messages: [msg("user", "private")] },
  "chat:c_geo": { id: "c_geo", messages: [] },
  "chat:c_waiting": { id: "c_waiting", messages: [msg("assistant", "approve?"), msg("user", "ok")], schedules: [{ proactive: true }] },
  "chat:c_pro": { id: "c_pro", messages: [msg("assistant", "alert", { alert: true })] },
  "run:run_1": { chatId: "c_own", steps: [1], widgetCards: [1] },
  "run:c_owner": { x: 1 },
  "context:c_own": { ctx: 1 },
  "context:c_owner": { ctx: 2 },
};

export const lookupsBase = {
  chat: chats, bot: bots, task: tasks, project: projects, space: spaces, panel: panels, card: board, workflow: workflows, workflowRun: workflowRuns, request: requests,
  run: [{ id: "run_1", chatId: "c_own" }, { id: "run_2", chatId: "c_owner" }], scriptCommand: [{ id: "deploy" }], mcpServer: [{ id: "mc1" }, { id: "mc2", person: "m_avery" }, { id: "mc3", person: "m_casey" }],
  botBundle: { b_pip: { skills: [{ name: "s" }], routines: [{ id: "r" }] }, b_ink: { skills: [] } }, routineOwners: true, projects,
};

export const principals = {
  owner: { kind: "owner" },
  avery: { kind: "member", memberId: "m_avery", name: "Avery", groupId: "g_collab" },
  blake: { kind: "member", memberId: "m_blake", name: "Blake", groupId: "g_everyone" },
  casey: { kind: "member", memberId: "m_casey", name: "Casey", groupId: "g_makers" },
  drew: { kind: "member", memberId: "m_drew", name: "Drew", groupId: "g_text" },
  eli: { kind: "member", memberId: "m_eli", name: "Eli", groupId: "g_admin" },
  ghost: { kind: "member", memberId: "m_ghost", name: "Gone", groupId: "g_gone" },
  device: { kind: "device" },
};

export const people = [{ id: "owner", name: "Sam" }];
export const memberDevices = { m_avery: [{ id: "dev-a1", name: "Avery's phone" }], m_casey: [{ id: "dev-c1" }, { id: "dev-c2" }] };

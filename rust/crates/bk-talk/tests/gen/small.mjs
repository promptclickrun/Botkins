// Cases for tool-kind, model-switch, chat-times, human-mentions, keep-moving and groups.
import { toolKind, isLookupTool } from "../../../../../desktop/desktop/tool-kind.mjs";
import { effortWord, isModelSwitch, modelSwitchLabels, modelSwitchMessage, modelSwitchName, sameChoice } from "../../../../../desktop/desktop/model-switch.mjs";
import { backfillChatTimes } from "../../../../../desktop/desktop/chat-times.mjs";
import { findHumanMentions, mentionTitle } from "../../../../../desktop/desktop/human-mentions.mjs";
import { MAX_CONTINUATIONS, STALL_NOTE, asksUser, mergeable, mergedPrompt, namesNextStep, nextMove, openSignature, openSteps, planNote, senderKey, takeBatch } from "../../../../../desktop/desktop/keep-moving.mjs";
import * as groups from "../../../../../desktop/desktop/groups.mjs";
import { validateTopicChannel } from "../../../../../desktop/desktop/link/topic-channels.mjs";
import { literals, one, over, sample, text, variants } from "./common.mjs";

export function cases() {
  const out = [];

  // tool-kind
  const names = ["bash", "Bash", " BASH ", "powershell", "view", "read", "read_file", "create", "write_file", "edit", "str_replace_editor", "apply_patch", "multiedit", "notebook_edit", "grep", "glob", "ls", "list_dir", "web_search", "websearch", "web_fetch", "WebFetch", "fetch",
    "browser_click", "browser_", "ask_user", "ask_person", "task", "subagent", "sql", "todowrite", "update_plan", "skill", "render_card", "today_weather", "today_", "report_intent", "think", "tool_search", "tool_get", "toolsearch", "tool_call", "task_complete", "read_agent", "list_agents",
    "mcp__server__tool", "unknown_tool", "", "  ", "Bash\n", "reads", "xbash", "bash2", "create_file", "write_powershell", "insert", "rg", "find", "search"];
  out.push(...over("tool_kind", [...names.map((n) => [n]), [null], [0], [false]], toolKind), ...over("is_lookup_tool", [...names.map((n) => [n]), [null]], isLookupTool));

  // model-switch
  const catalog = [{ id: "gpt-5", name: "GPT-5", provider: "codex" }, { id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "claude" }, { id: "x-1", provider: "p" }, { id: "gpt-5", name: "GPT five", provider: "copilot" }];
  const choices = [null, {}, { model: "gpt-5" }, { model: "gpt-5", provider: "codex" }, { model: "gpt-5", provider: "copilot", reasoningEffort: "high" }, { model: "gpt-5", provider: "copilot", reasoningEffort: "xhigh" }, { model: "claude-opus-4-5" }, { model: "claude-sonnet-4-5", reasoningEffort: "max" },
    { model: "x-1", provider: "p", reasoningEffort: "none" }, { model: "x-1", provider: "q" }, { model: "gemini-2.5-pro", provider: "google" }, { provider: "botkins-router", model: "router" }, { provider: "botkins-router", model: "router", reasoningEffort: "lite" }, { provider: "botkins-router", model: "r", reasoningEffort: "balanced" },
    { model: "o3-mini", reasoningEffort: "minimal" }, { model: "weird_model-name.v2", reasoningEffort: "" }, { model: "unknown-model-xyz", reasoningEffort: "ultra" }, { model: "" }];
  out.push(...over("effort_word", ["xhigh", "max", "none", "minimal", "low", "medium", "high", "", "x", "ultra-high", "Balanced"].map((e) => [e]), effortWord));
  const pairs = choices.flatMap((c) => choices.map((d) => [c, d]));
  for (const c of choices) {
    out.push(one("model_switch_name", [c, catalog], modelSwitchName), one("model_switch_name", [c, []], modelSwitchName), one("same_choice", [c, c], sameChoice));
  }
  for (const [c, d] of sample(pairs, 70, 5)) out.push(one("same_choice", [c, d], sameChoice), one("model_switch_labels", [c, d, catalog], modelSwitchLabels));
  const messageCases = [];
  for (const [c, d] of sample(pairs, 40, 6)) messageCases.push([c, d, { catalog, cause: "command", time: 1234 }]);
  out.push(...over("model_switch_message", messageCases, modelSwitchMessage), ...over("model_switch_message", [[choices[2], choices[6], { time: 5 }], [choices[2], choices[6], { cause: "router", time: 7, catalog: [] }], [choices[2], choices[6], { time: 8, scope: "lead", next: true }], [choices[2], choices[6], { time: 9, scope: "", next: false }]], modelSwitchMessage));
  out.push(...over("is_model_switch", [[{ modelSwitch: {} }], [{ modelSwitch: null }], [{}], [null], [{ modelSwitch: 0 }], [{ modelSwitch: { from: {} } }]], isModelSwitch));

  // chat-times: chats after, as their two fields
  const chatsA = [{ id: "a", time: 100 }, { id: "b", time: 0, messages: [{ time: 50 }, { time: 20 }, {}] }, { id: "c", time: 300, createdAt: 10, completedAt: 20 }, { id: "d", time: 500, messages: [{ time: 900 }] }, { id: "e", time: "x" }, { id: "f", time: 5, createdAt: "z", completedAt: null }, { id: "g", time: 0 }];
  const runsA = [{ chatId: "a", time: 70, finished: 150 }, { chatId: "a", time: 60, finished: 120 }, { chatId: "b", time: 10 }, { chatId: "d", time: 800, finished: 400 }, { chatId: 5, time: 1 }, { chatId: "g", time: 33, finished: -5 }, { chatId: "f", time: 2, finished: 9 }, null, { chatId: "e", time: 0, finished: "w" }];
  const times = (chats, runs) => { backfillChatTimes(chats, runs); return chats.map((c) => ({ id: c.id, createdAt: c.createdAt, completedAt: c.completedAt })); };
  out.push(one("backfill_chat_times", [chatsA, runsA], times), one("backfill_chat_times", [chatsA, []], times), ...chatsA.map((c) => one("backfill_chat_times", [[c], runsA], times)));

  // human mentions
  const people = [{ id: "p1", name: "Sam Lee" }, { id: "p2", name: "Jordan Park" }, { id: "p3", name: "Jordan Cole" }, { id: "p4", name: "Colt" }, { id: "p5", name: " Alex Chen " }, { id: "p6", name: "Zoë Åström" }, { id: "p7", name: "" }, { id: "", name: "Ghost" }, { id: 7, name: "Num" }, { id: "p8", name: "Sam" }, { id: "p9", name: "Al" }];
  const said = ["Hey @Sam Lee, ok?", "@sam lee", "@Sam", "@Sam Lees", "mail colt@example.com", "@Jordan", "@Jordan Park and @Jordan Cole", "@Colt, @colt", "@Alex Chen!", "@Alex", "@Zoë Åström ok", "@zoë", "`@Colt` is code", "```\n@Colt\n```", "no mention", "@", "@@Colt", "x@Colt", "(@Colt)", "@Colt_x", "@Colt9", "@Colt-x", "@Al", "@Ali",
    "@Alex Chen and @Sam Lee and @Sam", "@Sam Lee @Sam Lee", "@Sam\nLee", "😀@Colt", "é@Colt", "@Colt😀", "@Ghost", "@Num", ...literals("chat-collaboration.test.mjs", { min: 4, max: 160 }).filter((t) => t.includes("@")), ...literals("composer-rail.test.mjs", { min: 4, max: 160 }).filter((t) => t.includes("@"))];
  const mentionArgs = said.flatMap((t) => [[people, null], [people, "p1"], [people.slice(0, 5), "p4"], [people.slice(5), ""]].map(([list, ex]) => [t, list, ex]));
  for (const args of sample(mentionArgs, 110, 8)) out.push(one("find_human_mentions", args, (t, l, e) => findHumanMentions(t, l, e ? { excludeId: e } : {})));
  out.push(...over("find_human_mentions", [[5, people, null], [null, people, null], ["@Colt", null, null], ["@Colt", [], null], ["@Colt", {}, null], ["@Colt", [null, 5, { id: "p4", name: "Colt" }], null]], (t, l, e) => findHumanMentions(t, l, e ? { excludeId: e } : {})));
  out.push(...over("mention_title", [["Sam"], [" Sam "], [""], [" "], [null], [5], ["a".repeat(100)]], mentionTitle));

  // keep-moving
  const texts = [...literals("keep-moving.test.mjs", { min: 0, max: 600 }), "", " ", "?", "Done.", "Which one?\n\n\n\nThanks!", "Which one?\r\n\r\nI'll wait for your answer.", "Shall I continue?\n\nWhich file?", "Let me know which one.\n\nThanks", "a. b! c? d… e", "x".repeat(170) + "?", "Question one?\n\n" + "y".repeat(161) + ".", "Next I'll run it.\nWhat now?",
    "“Shall I continue?”", "‘Want me to proceed?’", "> Let me now run the tests", "1. I'll run the tests.", "* **Next** I'll fix it.", "• Now let me read the file", "I'll now check.\u2028Next I'll fix it?", "OK, so I'll start by running it", "It works; let me now deploy", "Well — I'll go ahead and test it", "Let me know if you'd like.", "I will wait.", "I'll wait here.", "I will wait for your reply", "Waiting for you.", "Once you confirm, I'll go.", "Please confirm", "I need your approval.", "I'll need a decision.", "Should I continue??", "Should I continue ?", "Ready for me to continue?", "Okay, so, shall we proceed with the next step?", "Can I go ahead with that?", "May I move on to the rest of the plan?"];
  out.push(...over("asks_user", texts.map((t) => [t]), asksUser), ...over("names_next_step", texts.map((t) => [t]), namesNextStep));
  out.push({ f: "stall_note", a: [], o: { ok: STALL_NOTE } }, { f: "max_continuations", a: [], o: { ok: MAX_CONTINUATIONS } });
  const todos = [[], [{ id: 1, title: "a", status: "pending" }, { id: "2", title: "b\n c", status: "in_progress" }, { id: 3, title: "c", status: "done" }], [{ id: "x", title: " spaced   out ", status: "pending" }, null, { status: "pending" }, { id: "é", title: null, status: "in_progress" }], "x", null, [{ id: "a,b", status: "pending", title: "t" }, { id: "a", status: "in_progress", title: "t" }, { id: "a", status: "pending", title: "t" }], [{ id: 1.5, title: 5, status: "pending" }]];
  out.push(...over("open_steps", todos.map((t) => [t]), openSteps), ...over("open_signature", todos.map((t) => [openSteps(t)]), openSignature), ...over("plan_note", todos.flatMap((t) => [[openSteps(t), 1], [openSteps(t), 8]]), planNote));
  const chains = [{ count: 0, stalls: 0 }, { count: 7, stalls: 0 }, { count: 8, stalls: 0 }, { count: 1, stalls: 2 }, { count: 2, stalls: 1, signature: openSignature(openSteps(todos[1])) }, { count: 2, stalls: 0, signature: "x" }];
  const replies = ["", "All done.", "Next I'll run the tests.", "Which one?", "Shall I continue?", "I'll wait for your answer.", "Let me now check the logs."];
  const moves = [];
  for (const t of todos) for (const c of chains) for (const r of replies) for (const blocked of [false, true]) if (!blocked || r === "") moves.push([r, t, c, blocked]);
  for (const args of sample(moves, 70, 7)) out.push(one("next_move", args, (text, todos, chain, blocked) => nextMove({ text, todos, chain, blocked })));
  const items = [{ text: "hi" }, { text: "/compact" }, { text: "hi", voiceId: "v" }, { text: "hi", taskId: "t" }, { text: "hi", taskReviewId: "t" }, { text: "hi", recipeEvent: {} }, { text: "hi", hookChain: 1 }, { text: 5 }, {}, { text: "" }, { text: "a", author: { memberId: "m1" } }, { text: "a", author: {} }, { text: "a", from: { kind: "agent", agentId: "ag1" } },
    { text: "a", from: { kind: "agent" } }, { text: "a", from: { kind: "bot", agentId: "x" } }, { text: "a", agentOrigin: { agentId: "ag2" } }, { text: "a", agentOrigin: { agentId: "ag2" }, from: { kind: "agent", agentId: "ag1" } }, { text: "a", agentOrigin: null, from: { kind: "agent", agentId: "ag3" } }, { text: "a", agentOrigin: {}, author: { memberId: "m" } }, { text: "a", agentOrigin: 0 }, { text: "a", from: { kind: "agent", agentId: 5 } }];
  out.push(...over("sender_key", items.map((i) => [i]), senderKey), ...over("mergeable", items.map((i) => [i]), mergeable));
  const queues = [[], [{ text: "a" }], [{ text: "a" }, { text: "b" }, { text: "c" }], [{ text: "a" }, { text: "/x" }, { text: "b" }], [{ text: "/x" }, { text: "b" }], [{ text: "a" }, { text: "b", author: { memberId: "m" } }], [{ text: "a", agent: { id: 1 } }, { text: "b", agent: { id: 1 } }, { text: "c", agent: { id: 2 } }],
    [{ text: "a", agent: { x: 1, y: [1, 2] } }, { text: "b", agent: { y: [1, 2], x: 1 } }], [{ text: "a", notify: false }, { text: "b", notify: false }, { text: "c" }], [{ text: "a" }, { text: "b", notify: false }], [{ text: "a", from: { kind: "agent", agentId: "g" } }, { text: "b", from: { kind: "agent", agentId: "g" } }, { text: "c", from: { kind: "agent", agentId: "h" } }],
    [{ text: "a" }, { text: "no", refuse: true }, { text: "c" }], [{ text: "a" }, { text: "b", agent: 1 }, { text: "c", agent: 1.0 }], [{ text: "a", agent: null }, { text: "b" }]];
  const takes = (list) => { const first = takeBatch(list, (item) => !item.refuse); return { ...first, left: list }; };
  out.push(...over("take_batch", queues.map((q) => [q]), takes));
  out.push(...over("merged_prompt", [[["one"], null], [["one", "two"], null], [["a", "b", "c"], "Ana"], [["a"], ""], [[], null], [["a\nb", ""], "Bot"]], mergedPrompt));

  // groups and topic channels
  const bots = [{ id: "b1", name: "Alfie", role: "lead" }, { id: "b2", name: "Glory", role: "writer" }, { id: "b3", name: "Al", role: "intern" }, { id: "b4", name: "Éclair", role: "chef" }, { id: "b5", name: "Zed" }];
  const chats = [{ id: "c1", botId: "b1", botIds: ["b1", "b2", "b3"], messages: [] }, { id: "c2", botId: "b1", botIds: ["b1"], messages: [] }, { id: "c3", botId: "b1", projectChat: true, messages: [] }, { id: "c4", botId: "b2", botIds: ["b1", "b2", "b4", "b5", "gone"], lastAgent: "b4", messages: [] }, { id: "c5", botId: "b1", messages: [] }, { id: "c6", botId: "b1", botIds: "b1,b2", messages: [] }, { id: "c7", botId: "b9", botIds: ["b1", "b2"], projectChat: false, lastAgent: "nobody", messages: [] },
    { id: "c8", botId: "b1", botIds: ["b1"], title: "Travel", topicChannel: { purpose: "Weekend plans" }, members: { b2: { sessionId: "own-b2" } }, messages: [] },
    { id: "c9", botId: "b2", botIds: ["b2", "b1", "b3"], title: "Launch", topicChannel: { purpose: "" }, members: { b2: { sessionId: "" } }, messages: [] },
    { id: "c10", botId: "b2", botIds: ["b2", "b1"], members: { b2: { sessionId: "not a channel's" } }, messages: [] }];
  out.push(...over("is_group", chats.map((c) => [c]), groups.isGroup), ...chats.map((c) => one("member_session_id", [c, "b2"], groups.memberSessionId)));
  const mentions = ["@everyone hi", "hi @ALL", "@all", "@allen", "@Alfie and @Glory", "@Glory then @Alfie", "@Al", "@Alfie", "@alfie!", "@Alfiex", "@Alfie_", "@Alfie9", "@Éclair", "@éclair", "@ÉCLAIR yes", "@Zed @Al", "@Al @Alfie", "no one", "", "@Gone", "mail me@all.com", " @everyone", "@everyone,", "x@everyone", "@Glory\n@Alfie", "@Alfie😀", "@😀", ...literals("groups.test.mjs", { min: 3, max: 120 }).filter((t) => t.includes("@"))];
  const groupChats = chats.filter((c) => Array.isArray(c.botIds));
  for (const t of mentions) for (const c of groupChats) out.push(one("mentioned", [c, bots, t], (c, b, t) => groups.mentioned(c, b, t).map((x) => x.id)), one("responders", [c, bots, t], (c, b, t) => groups.responders(c, b, t).map((x) => x.id)));
  out.push(...over("mentioned", [[chats[0], bots, null], [chats[0], bots, 5]], (c, b, t) => groups.mentioned(c, b, t).map((x) => x.id)));
  for (const c of chats) for (const agent of [null, "b2", "b4", "zzz", ""]) out.push(one("project_responder", [c, bots, agent], (c, b, a) => groups.projectResponder(c, b, a ?? undefined)?.id ?? null));
  out.push(...over("project_chat_instructions", [[bots[0], bots, { name: "Apollo" }], [bots[0], bots, null], [bots[0], [bots[0]], { name: "Solo" }], [bots[4], bots, {}], [bots[1], bots, { name: 5 }]], groups.projectChatInstructions));
  const channels = [chats[7], chats[8], { ...chats[7], title: undefined }, { ...chats[7], title: 'A "quoted"\nname', topicChannel: { purpose: "Ünï\u2028" } }];
  out.push(...over("group_instructions", [[bots[0], bots, chats[0]], [bots[4], bots, chats[0]], [bots[1], [bots[1]], chats[0]], [bots[0], bots.slice(0, 2), chats[0]], ...channels.flatMap((c) => [[bots[1], bots, c], [bots[1], [bots[1]], c]])], groups.groupInstructions));
  // Whom a channel asks, and whom a reply wakes.
  const team = [{ id: "s1", name: "Pip", role: "Everyday helper" }, { id: "s2", name: "Scout", role: "Research partner" }, { id: "s3", name: "Patch", role: "Coding companion" }, { id: "s4", name: "Mona", role: "UX designer" }, { id: "s5", name: "Quill", role: "Editor and proofreader" }, { id: "s6", name: "Penny", role: "Finance QA" }];
  const channel = (...ids) => ({ id: "t1", botId: ids[0], botIds: ids, title: "Launch", topicChannel: { purpose: "" }, messages: [] });
  const wants = ["What next?", "What do local bike shops charge for a tune-up?", "Can you debug this code?", "Research the bug and refactor the code.", "@Scout, what about this bug?", "@Patch, then @Scout", "@everyone", "Send it to hello@scout.com", "Ask @ScoutX or @scout", "Make a wireframe", "wireframes and a mockup", "Proofread this", "tests for the invoice", "our BUDGET", "test case", "Look up the sources", "codebase", "debugging", "", "a+@scout b.@scout c-@scout (@scout)"];
  for (const t of wants) for (const c of [channel("s1", "s2", "s3"), channel("s1", "s2", "s3", "s4", "s5", "s6"), channel("s3"), channel("s6", "s4")]) out.push(one("responders", [c, team, t], (c, b, t) => groups.responders(c, b, t).map((x) => x.id)));
  const replies2 = ["@Scout take it", "`@Scout`", "```\n@Scout\n``` and @Patch", "```\n@Scout", "> @Scout said\n@Patch please", "  > @Scout\r\n@Patch", "text\n\n > @Scout", "@Pip I did it", "@everyone", "`@Scout\n@Patch`", "a > b @Scout", "\u2028> @Scout", "", "``` a ``` @Scout ``` @Patch ```"];
  for (const t of replies2) for (const speaker of [team[0], team[1]]) out.push(one("woken_by", [channel("s1", "s2", "s3"), team, speaker, t], (c, b, s, t) => groups.wokenBy(c, b, s, t).map((x) => x.id)));
  const seven = ["a", "b", "c", "d", "e", "f", "g"];
  const made = [[["a"], "Travel", ""], [[], "T", ""], [seven, "T", ""], [seven.slice(0, 6), "T", ""], [["a", "a"], "T", ""], ["a", "T", ""], [null, "T", ""], [["a"], "  ", ""], [["a"], " " + "x".repeat(120) + " ", ""], [["a"], "x".repeat(121), ""], [["a"], 5, ""], [["a"], null, ""], [["a"], "T", "y".repeat(500) + "  "], [["a"], "T", "y".repeat(501)], [["a"], "T", null], [["a"], "😀".repeat(60), ""], [["a"], "😀".repeat(61), ""]];
  out.push(...over("validate_topic_channel", made, (...args) => { try { validateTopicChannel(...args); return null; } catch (error) { return error.message; } }));
  // catch up and seen
  const conv = [
    { n: 0, role: "user", text: "Hello team", time: 1, _who: "Sam" },
    { n: 1, role: "assistant", botId: "b1", text: "Hi from Alfie" },
    { n: 2, role: "assistant", botId: "b2", text: "Hi from Glory" },
    { n: 3, role: "command", text: "/clear" },
    { n: 4, role: "user", text: "", attachments: [{ name: "a.txt", path: "/x/a.txt" }, { path: "/x/b.txt" }] },
    { n: 5, role: "user", text: "quote me", quote: "  earlier words  ", context: "\n[mentions]" },
    { n: 6, role: "user", text: "from agent", from: { kind: "agent", name: "Robo [x]" }, _who: "Sam" },
    { n: 7, role: "assistant", botId: "gone", text: "who am I" },
    { n: 8, role: "assistant", projectCard: { seq: 3 }, text: "card", botId: "b1" },
    { n: 9, role: "user", text: "last", attachments: [] },
    { n: 10, role: "assistant", botId: "b3", text: "" },
    { n: 11, role: "user", text: "bot via", from: { kind: "bot", name: "Helper", via: "x" } },
    { n: 12, role: "assistant", botId: "b1", text: "q".repeat(5), quote: "z".repeat(500) },
    { n: 13, role: "user", text: "unnamed" },
  ];
  const withMembers = (members, extra = {}) => ({ id: "c1", botId: "b1", botIds: ["b1", "b2", "b3"], messages: conv, members, ...extra });
  const speakers = (m) => m._who ?? "";
  const catchup = (chat, bot, bots, since) => groups.catchUp(chat, bot, bots, speakers, since === null ? undefined : since);
  for (const members of [undefined, {}, { b1: { seen: 0 }, b2: { seen: 2 }, b3: { seen: 99 } }, { b1: { seen: 4, cardSeen: 2 }, b2: { seen: 9, cardSeen: 3 }, b3: { seen: -3 } }, { b1: { seen: 1.5 }, b2: { seen: "x" } }, { b1: { seen: 0, cardSeen: "n" } }, { b1: { seen: 12, cardSeen: 5 } }]) {
    for (const bot of bots.slice(0, 3)) for (const since of [null, 3, 99]) out.push(one("catch_up", [withMembers(members), bot, bots, since], catchup));
    for (const seen of [0, 3, 99, -2, 1.5]) for (const cardSeen of [null, 3]) out.push(one("unseen_messages", [withMembers(members), seen, cardSeen], (chat, seen, cardSeen) => groups.unseenMessages(chat, seen, cardSeen ?? undefined).map((m) => m.n)));
  }
  const seenCases = [[{ id: "c", botId: "b1", messages: conv }, "b1"], [{ id: "c", messages: conv, cardSeq: 7, members: { b1: { seen: 1, established: true, extra: 1 } } }, "b1"], [{ id: "c", messages: conv, cardSeq: 7, members: { b1: { seen: 1, established: true } } }, "b2"], [{ id: "c", messages: [], members: { b1: null } }, "b1"], [{ id: "c", messages: conv, cardSeq: "x", members: { b1: "str" } }, "b1"]];
  for (const [chat, id] of seenCases) {
    out.push(one("mark_seen", [chat, id], (c, i) => { groups.markSeen(c, i); return c.members; }));
    for (const card of [null, 4, "x"]) out.push(one("mark_seen_at", [chat, id, card], (c, i, k) => { groups.markSeen(c, i, k); return c.members; }));
  }
  // calls
  const callOps = [
    [{ id: "r1" }, [{ op: "begin", bot: bots[1], caller: { via: "mention" }, now: 10 }, { op: "begin", bot: bots[1], caller: { via: "mention" }, now: 11 }, { op: "model", which: 0, model: { provider: "p", model: "m", reasoningEffort: "high" } }, { op: "end", which: 0, status: "done", finished: 20 }, { op: "end", which: 0, status: "failed", finished: 30 }, { op: "begin", bot: bots[1], caller: {}, now: 40 }, { op: "begin", bot: bots[1], caller: { via: "mention", fromBotId: "b1" }, now: 50, nth: 2 }, { op: "begin", bot: bots[0], caller: { via: "mention", fromBotId: "b2" }, now: 60, nth: 1 }, { op: "begin", bot: bots[1], caller: { via: "mention" }, now: 70, nth: 3 }]],
    [{ id: "r2", calls: [{ id: "r2:call:b1", status: "done" }] }, [{ op: "begin", bot: bots[0], caller: { via: "coordinator", fromBotId: "b2", fromName: "Glory" }, now: 5 }, { op: "begin", bot: bots[2], caller: { via: "pick", fromBotId: "", fromName: "" }, now: 6 }, { op: "model", which: 1, model: { model: "m" } }, { op: "model", which: 1, model: { model: "" } }, { op: "model", which: 1, model: null }, { op: "end", which: 1, status: "stopped", finished: 7 }, { op: "end", which: 5, status: "x", finished: 1 }]],
    [{ id: "r3", calls: null }, [{ op: "begin", bot: bots[3], caller: { via: "mention" }, now: 1 }, { op: "model", which: 0, model: { provider: "", model: "q", reasoningEffort: "" } }]],
  ];
  const flow = (run, ops) => {
    const results = [];
    for (const o of ops) {
      if (o.op === "begin") results.push(groups.beginCall(run, o.bot, o.caller, o.now, o.nth) ?? null);
      else if (o.op === "end") groups.endCall(results[o.which] ?? undefined, o.status, o.finished);
      else groups.noteCallModel(results[o.which] ?? undefined, o.model);
    }
    return { results, calls: run.calls };
  };
  out.push(...over("call_flow", callOps, flow));
  return out.filter(Boolean);
}

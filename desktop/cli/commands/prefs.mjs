// Preferences, usage, the cache and the Mac tools: the commands (cli/commands/index.mjs adds them).
// (Voice is its own area: cli/commands/voice.mjs.)
// `prefsCommands` maps a top-level word to a group `{ summary, commands }`.
//
// `botkins preferences` is the app's Preferences page. `botkins config` is something else: the
// settings of this host, the service (its link port, its relay, its updates).
//
// Two rules of the command line hold here (desktop/AGENTS.md):
//  - A change that takes a question away or gives bots more room shows what it gives first, and needs
//    a yes (`--yes` when there is no terminal): a looser approval level, `access.allBots` and
//    `teamwork` switched on, and a Mac tool switched on. What it gives is shown on standard error
//    whatever `--yes` and `--json` say, so a person who reads it sees it. The call to the service
//    then carries the mark `{ agreed: true }`: the service refuses these changes without it.
//  - A change that is hard to undo asks first: clearing the cache, overwriting a file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CliError, EXIT, table, usage } from "../output.mjs";
import { confirm, readAll } from "./input.mjs";
import { safe } from "./tools.mjs";
const TASK_LIMIT_KEYS = ["tasksMax", "tasksPerBot"];

const YES = { yes: { type: "boolean", about: "Do not ask first" } };
const THEMES = JSON.parse(readFileSync(new URL("../../desktop/themes.json", import.meta.url), "utf8"));
const list = (words) => words.join(", ");
/** What is said to a person who must see it, whatever --json is: on standard error. */
const show = (context, text) => void context.stderr.write(text + "\n");
const count = (value, one_, many) => value + " " + (value === 1 ? one_ : many);
const number = (value) => Number(value).toLocaleString("en-US");

// ── Preferences ─────────────────────────────────────────────────────────────────────────────────
// Each key as `botkins preferences set` takes it: [key, what it takes, what it is].
// (desktop/terminal/control-prefs.mjs holds the list that is checked; a test keeps the two the same.)
const KEYS = [
  ["appearance.theme", "system | light | dark", "Light, dark, or the computer's own"],
  ["appearance.colorTheme", list(THEMES.themes.map((theme) => theme.id)), "The color theme"],
  ["appearance.backdrop", "clean | mesh | botkins | grid", "The backdrop behind the glass"],
  ["appearance.thinkingStyle", "bands | peek | crew | juggle | melt", "The scene on the thinking slider"],
  ["appearance.textSize", "small | default | large | larger", "The size of the text"],
  ["appearance.font", list(THEMES.fonts.map((font) => font.id)), "The font"],
  ["appearance.bubble", "theme | #rrggbb", "The color of your messages"],
  ["appearance.agentMessages", "canvas | bubbles", "How agent messages are shown"],
  ["appearance.agentBubble", "theme | #rrggbb", "The default color of agent message bubbles"],
  ["appearance.avatarAnimations", "on | off", "Animate bot avatars while they work"],
  ["foldTools", "on | off", "Fold the steps of a finished reply into one line"],
  ["showThinking", "on | off", "Show the bot's thinking"],
  ["aiSharing", "allow | deny", "Whether AI providers may receive messages, files, tool results, voice and a shared screen from this computer (deny stops every bot here)"],
  ["onboarded", "on | off", "The welcome is done"],
  ["linkPreviews", "on | off", "Show a preview of a linked page (this computer fetches the page)"],
  ["readAloud", "on | off", "Read replies aloud"],
  ["showRoutineChats", "on | off", "Show routine-owned chats in the chat list"],
  ["teamwork", "on | off", "Bots may ask each other for help from a chat"],
  ["selfImprovement", "on | off", "Bots learn from your corrections and their own failures (each bot's own switch is `botkins bots learning`)"],
  ["upkeep", "on | off", "Run background learning and memory upkeep passes when chats go quiet and overnight (each bot's own switch is `botkins bots learning`)"],
  ["continuityShare", "off | people | all", "Whether bots stay separate (off), share people and group pages (people), or share non-sensitive bank memories too (all); sensitive memories are never shared"],
  ["continuityParts", "on | off", "Include live personal continuity parts (tools, preferences, people, domains, synthesis) alongside MEMORY.md in owner chats"],
  ["computerUse", "on | off", "Allow bots in owner chats to use native desktop apps on this computer"],
  ["realtimeComputerUse", "on | off", "Stream the selected display for real-time control (requires computer use and a Decision model)"],
  ["nativeBrowser", "on | off", "Allow interactive owner chats to use the built-in isolated Chromium browser"],
  ["nativeBrowserDisplay", "auto | visible | headless", "How the built-in Chromium browser displays (auto shows on Linux X11 Screen, headless elsewhere)"],
  ["nativeBrowserArgs", "text", "Extra Chromium flags for the built-in browser, separated by spaces (used from its next start; flags that weaken its isolation are refused)"],
  ["nativeBrowserPersist", "on | off", "Keep cookies, logins, and site data in the built-in Chromium profile across restarts"],
  ["deviceSimulators", "on | off", "Run and interact with local or Node Host iOS/Android simulators in the chat side pane"],
  ["deviceSimulatorAgentControl", "on | off", "Allow interactive owner-chat bots to inspect and interact with device simulators"],
  ["selfImprovementMaxChanges", "1 to 10 | default", "Changes one self-improvement review may make, for bots without their own number (default 3)"],
  ["codeMode", "on | off", "Let the Botkins harness (not Botkins legacy) use the execute tool to combine allowed tool calls in a JavaScript program (off by default)"],
  ["cacheWarming", "on | off", "Keep Botkins harness chats (not Botkins legacy) warm with a model request every 5 minutes for up to an hour (uses tokens)"],
  ["longPromptCache", "on | off", "Keep a chat's prompt cache for about an hour where the provider supports it"],
  ["toolCallTimeoutMinutes", "off | 1 to 240", "Stop a tool that runs longer than this many minutes without progress"],
  ["compactOnResumeMinutes", "off | 5 to 1440", "Compact a large chat on resume after being idle this many minutes (uses the Default compaction model)"],
  ["autoCompactPercent", "25 to 95", "Context window percentage that triggers auto-compaction (default 50)"],
  ["compactKeepPercent", "5 to 50", "Context window percentage kept verbatim as the compaction retention floor (default 20)"],
  ["autoSummarize", "off | 5 to 30", "Turns between a chat's summaries into a new title, on the Default routines model"],
  ["tasksMax", "a number | unlimited | default", "Task Board tasks that run at once on this computer (default: $BOTKINS_TASKS_MAX, else unlimited)"],
  ["tasksPerBot", "a number | unlimited | default", "Task Board tasks that one bot runs at once, each in its own chat (default: $BOTKINS_TASKS_PER_BOT, else unlimited)"],
  ["repliesMax", "a number | unlimited | default", "Replies that run at once on this computer, all chats together (default: $BOTKINS_REPLIES_MAX, else unlimited)"],
  ["tasksCreatorReviewExisting", "on | off", "Hand existing bot-created tasks currently in Review to their creator bot"],
  ["approval", "ask | read | assisted | all", "How tool requests are approved (see below)"],
  ["clarify", "missing, choices, changes, or none", "When a bot asks a clarifying question"],
  ["clarificationInstructions", "text (up to 4000 characters)", "Your own words for when a bot asks a clarifying question"],
  ["notifications.replies", "on | off", "Tell me when a bot replies"],
  ["notifications.routines", "on | off", "Tell me when a routine finishes"],
  ["notifications.requests", "on | off", "Tell me when a bot asks for something"],
  ["notifications.reminders", "on | off", "Remind me once when something is left waiting on me"],
  ["notifications.quietHours.enabled", "on | off", "Keep quiet during the quiet hours"],
  ["notifications.quietHours.from", "HH:MM", "The quiet hours start"],
  ["notifications.quietHours.to", "HH:MM", "The quiet hours end"],
  ["notifications.bots.mode", "all | only", "Notify for all bots or only selected bots"],
  ["notifications.bots.ids", "id,id | none", "Bot IDs to notify for when notifications.bots.mode is only"],
  ["notifications.mutedBots", "id,id | none", "Bot IDs muted from reply and routine notifications"],
  ["access.allBots", "on | off", "Every bot can use every project"],
  ["harness", "botkins | pi | provider | copilot", "What runs a bot's turn (`botkins preferences harnesses` lists the choices)"],
  ["background.keepRunning", "on | off", "For the desktop app's window (this host runs as a service)"],
  ["background.runAtStartup", "on | off", "For the desktop app's window (this host starts with `botkins service install`)"],
  ["dock.enabled", "on | off", "Show the dock over other apps (the desktop app on a Mac or Windows)"],
  ["dock.style", "droplet | composer | roster", "The dock's shape: one drop of glass, your primary bot on a message box, or every bot"],
  ["dock.place", "top | left | right | bottom-left | bottom-right", "Where the dock sits; choosing one moves it to the middle of that edge"],
  ["sidebar.order", "Home, Today, Chats, Work, Projects, Tasks, Routines, Spaces, Wiki, Market, Activity, Usage", "The order of the places on the side menu"],
  ["sidebar.hidden", "some of those places | none", "The places kept off the side menu, as tiles on the All page"],
  ["sidebar.collapsed", "on | off", "The side menu shows icons only"],
  ["chatDisplay.work", "off | lines | full", "Work in chat: no line under a reply, one quiet line a click opens, or that line open"],
  ["chatDisplay.steps", "open | folded | failed", "The older pair Work in chat replaced: how tool steps show on an older device"],
  ["chatDisplay.thinking", "open | folded | hidden", "The older pair Work in chat replaced: how thinking shows on an older device"],
  ["chatDisplay.updates", "on | off", "Show interim messages and status updates in chat"],
  ["chatDisplay.showThinking", "on | off", "Show chain of thought and reasoning in chat"],
  ["chatDisplay.tools", "on | off", "Show tool calls and code steps in chat"],
  ["chatDisplay.foldFinishedSteps", "on | off", "Collapse finished work into one expandable line"],
  ["chatDisplay.completionPosition", "latest | beginning", "Where a chat scrolls once a reply finishes"],
  ["chatDisplay.botTap", "main | latest | new", "What selecting a bot opens"],
  ["chatDisplay.busyDelivery", "steer | queue | interrupt", "What sending during an active reply does by default"],
  ["chatDisplay.richCards", "on | off", "Show rich cards, charts, tables and suggested replies"],
  ["chatDisplay.markdown", "on | off", "Render replies as Markdown"],
  ["chatDisplay.highlight", "on | off", "Syntax highlight code blocks"],
  ["chatDisplay.wrapCode", "on | off", "Wrap long lines in code blocks"],
  ["chatDisplay.timestamps", "on | off", "Show timestamps under messages"],
  ["chatDisplay.realtimeReactions", "on | off", "Deliver emoji reactions immediately instead of with the next message"],
  ["chatDisplay.usageLine", "on | off", "Show a faint line of tokens and cost under each finished reply"],
  ["chatDisplay.usageLineShows", "tokens | cost", "What the usage line under a reply shows: tokens, or cost (tokens and cost)"],
  ["carouselOrder", "id,id | none", "Synced agent carousel order (bot IDs or hostId::botId refs)"],
  ["chatChipOrder", "chip,chip | none", "Synced Threads view order; the first is the default view (all, unread, running, archived, section:<id>)"],
  ["proactive.chatMode", "main | new", "Proactive signals: Main chat or New chat every time, for you on this computer"],
  ["proactive.enabled", "on | off", "Experimental: the computer's switch for the Proactive agent (each bot's own is `botkins bots proactive`)"],
  ["workspacePrune.auto", "on | off", "Automatically prune old workspace runs at startup and once a day"],
  ["workspacePrune.keepDays", "1 to 3650", "Days of run history to keep before auto-pruning"],
  ["workspacePrune.mode", "trim | delete", "How auto-pruning compacts old runs: trim or delete"],
  ["modelMeter", "auto | on | off", "The Botkins harness's model meter after each tool round: auto (on for frontier models, the default), on or off"],
  ["harnessEngine", "botkins | legacy", "The engine that runs the Botkins harness: botkins (Botkins, the default) or legacy (Botkins legacy, the older Pi-based engine). The old names next and standard still work. A chat's next turn uses the new one"],
  ["toolLoading", "auto | always | deferred", "How tools load on a turn: auto (default: on demand on the Botkins harness, up front elsewhere), always or deferred on every harness"],
  ["timezones.home", "IANA zone | none", "Owner home IANA time zone (used as fallback for routines, quiet hours, and upkeep; none falls back to the computer's zone)"],
  ["timezones.work", "IANA zone | none", "Owner work IANA time zone (optional; none clears it)"],
];
/** The keys, for the help of `preferences set`. */
export const PREFERENCE_KEYS = KEYS.map(([key]) => key);
const keyWidth = Math.max(...KEYS.map(([key]) => key.length));
const keyHelp = KEYS.map(([key, takes, about]) => "  " + key.padEnd(keyWidth) + "  " + about + "\n  " + " ".repeat(keyWidth) + "  takes: " + takes).join("\n");
const APPROVAL = ["ask", "read", "assisted", "all"];
const APPROVAL_GIVES = {
  read: "Bots then use file reads and read-only tools without asking you. They ask for everything else.",
  assisted: "The model provider then decides which requests to ask you about. Bots may run requests without asking you.",
  all: "Bots then run commands and change files on this computer, and use every tool, without asking you first.",
};
const ON = ["on", "true", "yes", "1"];
/** What a switch gives bots, for each preference that gives them more room. `(now, word)` is null when the new value gives nothing more. */
const WIDENS = {
  computerUse: (now, word) => (ON.includes(word) && now !== true ? { gives: "Bots in owner chats can inspect and control native apps on this computer.", question: "Turn on computer use?" } : null),
  realtimeComputerUse: (now, word) => (ON.includes(word) && now !== true ? { gives: "The computer-use model can receive changes to the selected display and control the foreground during an approved task.", question: "Turn on real-time computer use?" } : null),
  approval: (now, word) => (APPROVAL.indexOf(word) > APPROVAL.indexOf(now) ? { gives: APPROVAL_GIVES[word], question: "Change the approval level from " + now + " to " + word + "?" } : null),
  "access.allBots": (now, word) => (ON.includes(word) && now !== true ? { gives: "Every bot can then use every project. The grant that each bot has in its own Access settings no longer limits it.", question: "Let every bot use every project?" } : null),
  teamwork: (now, word) => (ON.includes(word) && now !== true ? { gives: "A bot can then bring other bots into a chat to work for it. A teammate works with its own tools, memory and model. What it needs approved is asked in the chat.", question: "Let bots ask each other for help from a chat?" } : null),
  nativeBrowser: (now, word) => (ON.includes(word) && now !== true ? { gives: "Interactive owner-chat bots can then launch and drive an isolated headless Chromium browser on this computer for public web pages (private/local networks and vault fills remain blocked).", question: "Turn on the built-in browser on this computer?" } : null),
  deviceSimulatorAgentControl: (now, word) => (ON.includes(word) && now !== true ? { gives: "Interactive owner-chat bots can then list, open, capture screenshots from, and send touch/text/key input to local or paired Node Host iOS/Android simulators (routines, tasks, and member chats stay blocked).", question: "Allow bots to control device simulators on this computer?" } : null),
  "proactive.enabled": (now, word) => (ON.includes(word) && now !== true ? { gives: "Every bot that has its own Proactive agent switched on then wakes on its own, reads what its tools reach (such as your inbox and calendar) and messages you, with nobody watching. Each wake uses the model.", question: "Turn on the Proactive agent for this computer?" } : null),
  "background.runAtStartup": (now, word) => (ON.includes(word) && now !== true ? { lead: "This changes this computer.", gives: "Botkins then starts when you log in to this computer. This adds a login item to this computer.", question: "Make Botkins start when you log in to this computer?" } : null),
};
const asText = (value) => (value === null ? "not set" : Array.isArray(value) ? (value.length ? value.join(", ") : "none") : typeof value === "boolean" ? (value ? "on" : "off") : value && typeof value === "object" ? (Object.keys(value).length ? JSON.stringify(value) : "none") : String(value));
const cell = (value) => {
  if (typeof value !== "string") return asText(value);
  const plain = safe(value);
  if (/^[\w#.:-]+$/.test(plain)) return plain;
  const text = JSON.stringify(plain);
  return text.length > 62 ? text.slice(0, 60) + "…\"" : text;
};
/** A text from a file, or from standard input for "-". */
async function textFrom(context, path, what) {
  if (path === "-") return readAll(context.stdin);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError("The " + what + " " + path + " cannot be read: " + error.message);
  }
}

const preferences = {
  summary: "Read and change the app's preferences: theme, approvals, notifications, and the rest of the Preferences page",
  details: "These are the preferences of the app, the ones its Preferences page shows. The settings of this host (its port, relay and updates) are `botkins config`.",
  commands: {
    show: {
      summary: "Show the preferences, or one",
      usage: "botkins preferences show [<key>]",
      arguments: [{ name: "key", required: false }],
      details: "`botkins help preferences set` lists the keys. The iMessage and Mail tools are `botkins mac-tools`.",
      async run(context) {
        if (context.args.length > 1) throw usage("Name one preference, or none.");
        const [key] = context.args;
        const values = await context.client.call("preferences.get", ...(key === undefined ? [] : [key]));
        // A task limit of 0 is no limit: the text says so, the JSON keeps the number.
        const limit = (name, value) => (TASK_LIMIT_KEYS.includes(name) && value === 0 ? "unlimited" : value);
        context.print(values, (found) => {
          if (key !== undefined && TASK_LIMIT_KEYS.includes(key)) return String(limit(key, found[key]));
          if (key !== undefined) return typeof found[key] === "string" ? safe(found[key]) : asText(found[key]);
          return table(["KEY", "VALUE"], Object.entries(found).map(([name, value]) => [name, cell(limit(name, value))]));
        });
      },
    },
    set: {
      summary: "Change one preference",
      usage: "botkins preferences set <key> <value> [--file <path>] [--yes]",
      arguments: [{ name: "key", required: true }, { name: "value", required: false }],
      options: {
        file: { type: "string", value: "path", about: "Read the value from a file (for a text, such as clarificationInstructions). \"-\" as the value reads standard input" },
        ...YES,
      },
      details: [
        "The keys, what each takes, and what it is:",
        keyHelp,
        "",
        "A key that is not in this list is refused. A switch takes on or off (true, false, yes, no and 1, 0 work too).",
        "A longer text (clarificationInstructions) comes from --file <path>, or from standard input with `-` as the value. An empty value (\"\") clears it.",
        "",
        "approval, access.allBots, teamwork: a switch that takes a question away or gives bots more room is shown first, with what it gives, and needs your yes (--yes when there is no terminal). That is a looser approval level, and access.allBots or teamwork switched on. What it gives is printed on standard error with --yes and --json too. A change that gives nothing more (a tighter level, a switch turned off) needs no yes.",
        "background.*: these two are for the desktop app's window. This host stores them and does nothing with them.",
        "proactive.enabled: Settings › Experimental › Proactive agent, the computer's switch. Off pauses every bot's agent without forgetting its settings; turning it on is shown first and needs your yes. Which bots are proactive, and how, is `botkins bots proactive <bot>`.",
      ].join("\n"),
      async run(context) {
        const [key, given, ...extra] = context.args;
        if (key === undefined) throw usage("Name the preference. `botkins help preferences set` lists them.");
        if (extra.length) throw usage("Give one value. A text with spaces goes in quotes.");
        const known = KEYS.find(([name]) => name === key);
        if (context.options.file !== undefined && given !== undefined) throw usage("Give the value as a word, or with --file, not both.");
        if (context.options.file !== undefined && known && known[1].startsWith("text") === false) throw usage("--file is for a text, such as clarificationInstructions.");
        let value = given;
        if (context.options.file !== undefined) value = (await textFrom(context, context.options.file, "file")).replace(/\r?\n$/, "");
        else if (given === "-") value = (await readAll(context.stdin)).replace(/\r?\n$/, "");
        if (value === undefined) throw usage("Give the value. `botkins help preferences set` says what each key takes.");
        // A switch that gives bots more room is shown (on standard error, with --yes and --json too) and asked for. The call carries the mark of that.
        let agreed = false;
        if (Object.hasOwn(WIDENS, key)) {
          const word = String(value).trim().toLowerCase();
          const more = WIDENS[key]((await context.client.call("preferences.get", key))[key], word);
          if (more) {
            show(context, (more.lead ?? "This gives bots more room.") + " " + more.gives);
            if (!(await confirm(context, more.question))) return EXIT.failed;
            agreed = true;
          }
        }
        const done = await context.client.call("preferences.set", key, value, ...(agreed ? [{ agreed: true }] : []));
        context.print(done, (now) => "Set " + now.key + (typeof now.value === "string" && now.value.length > 60 ? "." : " to " + (typeof now.value === "string" ? safe(now.value) || "(empty)" : asText(now.value)) + "."));
      },
    },
    harnesses: {
      summary: "Show what can run a bot's turn, and which one is chosen",
      usage: "botkins preferences harnesses",
      details: "The choice is the preference `harness`: `botkins preferences set harness <choice>`. The engines are those of the Botkins harness, Botkins (the default) or Botkins legacy: `botkins preferences set harnessEngine <botkins|legacy>`. The programs are the harnesses that are a program of their own (Pi): each says whether it is installed on this computer.",
      async run(context) {
        if (context.args.length) throw usage("This command takes no words.");
        context.print(await context.client.call("preferences.harnesses"), (found) =>
          [
            table(["CHOICE", "CHOSEN", "WHAT IT IS"], found.choices.map((entry) => [entry.id, entry.id === found.chosen ? "yes" : "", safe(entry.about)])),
            "",
            // An older service sends no engines.
            ...(found.engines?.choices?.length
              ? [table(["ENGINE", "NAME", "CHOSEN", "WHAT IT IS"], found.engines.choices.map((entry) => [safe(entry.id), safe(entry.name ?? entry.id), entry.id === found.engines.chosen ? "yes" : "", safe(entry.about ?? "")])), ""]
              : []),
            found.programs.length
              ? table(["PROGRAM", "INSTALLED", "VERSION", "NOTE"], found.programs.map((entry) => [safe(entry.id), entry.installed ? "yes" : "no", entry.version ? safe(entry.version) : "", safe(entry.error ?? (entry.installed ? "" : entry.message ?? ""))]))
              : "No program runs a turn on its own on this computer.",
          ].join("\n"),
        );
      },
    },
  },
};

// ── Usage ───────────────────────────────────────────────────────────────────────────────────────
const REPORT_DAYS = { days: { type: "string", value: "1|7|30|90", about: "How many days to cover: 1 (today), 7, 30 or 90 (the default is 30)" } };
const daysOf = (context, allowed = [1, 7, 30, 90]) => {
  if (context.options.days === undefined) return undefined;
  const days = Number(context.options.days);
  if (!allowed.includes(days)) throw usage("--days is " + allowed.slice(0, -1).join(", ") + " or " + allowed.at(-1) + ".");
  return days;
};
const HARNESS = { harness: { type: "string", value: "id", about: "Count turns by harness ID: botkins, legacy (Botkins legacy), copilot, pi, claude, codex, opencode, an ACP agent ID or unknown" } };
/** The arguments of a usage call: the days, then the harness when one is named. */
const usageArgs = (context, allowed) => {
  const days = daysOf(context, allowed);
  const harness = context.options.harness;
  if (harness === undefined) return days === undefined ? [] : [days];
  if (typeof harness !== "string" || !harness.trim()) throw usage("--harness names a harness, such as botkins or claude.");
  return [days ?? 30, harness.trim().toLowerCase()];
};
const BILLINGS = ["plan", "api", "credits", "local", "unknown"];
const FILTERS = {
  group: { type: "string", value: "day|week|month", about: "Group the series by day (the default), week or month" },
  bot: { type: "string", value: "id", about: "Count only one bot's turns, by its id" },
  chat: { type: "string", value: "id", about: "Count only one chat's turns, by its id" },
  billing: { type: "string", value: BILLINGS.join("|"), about: "Count only one kind of billing: a plan, an API key, Copilot credits, a local model, or turns from before it was recorded" },
};
/** The filters of `usage show`: { group?, botId?, chatId?, billing? }, or null for none. */
const filtersOf = (context) => {
  const { group, bot, chat, billing } = context.options;
  if (group !== undefined && !["day", "week", "month"].includes(group)) throw usage("--group is day, week or month.");
  if (billing !== undefined && !BILLINGS.includes(billing)) throw usage("--billing is " + BILLINGS.join(", ") + ".");
  for (const [name, value] of [["bot", bot], ["chat", chat]]) if (value !== undefined && (typeof value !== "string" || !value.trim())) throw usage("--" + name + " names one by its id.");
  const out = { ...(group && { group }), ...(bot && { botId: bot.trim() }), ...(chat && { chatId: chat.trim() }), ...(billing && { billing }) };
  return Object.keys(out).length ? out : null;
};
const LABELS = { plan: "Plan", api: "API key", credits: "Copilot credits", local: "Local", unknown: "Not recorded" };
/** USD as the cost line reads it: "$0.082", "$1.94", "$212". */
const usd = (value) => (value === null || value === undefined ? "-" : value < 0.1 ? "$" + value.toFixed(3) : value < 100 ? "$" + value.toFixed(2) : "$" + Math.round(value));
const apiPrice = (row) => (row.apiPriced ? usd(row.apiCost) : "-");
/** Each billing kind of a total on its own line, never added together. */
const billingText = (totals) =>
  BILLINGS.filter((kind) => totals.billing?.[kind]?.turns).map((kind) => {
    const k = totals.billing[kind];
    const spend = kind === "credits" && k.aiCredits ? number(Math.round(k.aiCredits * 10) / 10) + " credits (" + usd(k.cost) + ")" : kind === "api" && k.priced ? usd(k.cost) + " billed" : "";
    return "  " + LABELS[kind] + ": " + count(k.turns, "turn", "turns") + ", API price " + apiPrice(k) + (spend ? ", " + spend : "");
  });
const turnsTable = (rows) =>
  table(["TIME", "CHAT", "MODEL", "BILLING", "IN", "OUT", "CACHED", "API PRICE"], rows.map((row) => [new Date(row.time).toISOString().slice(0, 16).replace("T", " "), safe(row.title ?? row.chatId), safe(row.model) + (row.speed ? " (fast)" : ""), LABELS[row.billing] ?? row.billing, number(row.input + row.cacheRead + row.cacheWrite), number(row.output), cached(row), usd(row.apiCost)]));
const money = (value) => "$" + (value >= 100 ? value.toFixed(0) : value.toFixed(2));
const cost = (row) => (row.priced ? money(row.cost) : "-");
/** A cache hit rate as a whole percent, "-" when no turn counted one (or the computer is older). */
const cached = (row) => (typeof row.cacheHitRate !== "number" ? "-" : row.cacheHitRate > 0 && row.cacheHitRate < 0.01 ? "<1%" : Math.round(row.cacheHitRate * 100) + "%");
/** Decision routing ("decision-savings-v1"): its calls and their API price, and the estimated saving, Coordinator and Workflows apart. */
const decisionText = (d) => {
  const saved = (side) => (side.savedPriced ? usd(side.routingSavedUsd) : "-");
  const row = (label, side) => [label, side.calls, side.avoided, number(side.routingSavedTokens), saved(side), apiPrice({ apiPriced: side.apiPriced, apiCost: side.apiCost })];
  return [
    "",
    "Decision routing (savings are estimated): " + count(d.calls, "call", "calls") + " at API price " + apiPrice(d) + ", " + count(d.avoided, "turn", "turns") + " avoided, an estimated " + number(d.routingSavedTokens) + " tokens and " + saved(d) + " saved" + (d.savedUnpriced ? " (" + d.savedUnpriced + " without a price)" : "") + ".",
    table(["WHERE", "CALLS", "AVOIDED", "EST. TOKENS SAVED", "EST. USD SAVED", "CALL API PRICE"], [row("Coordinator", d.bySurface.coordinator), row("Workflows", d.bySurface.workflow)]),
  ];
};
const contextText = (ctx) => {
  if (!ctx || !(ctx.contextTurns > 0 || ctx.ttftTurns > 0)) return [];
  const k = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k" : String(Math.round(n)));
  const sec = (ms) => (ms === null || ms === undefined ? "-" : ms < 1000 ? Math.round(ms) + "ms" : (ms / 1000).toFixed(1) + "s");
  const parts = [];
  if (ctx.avgContext !== null) parts.push("avg " + k(ctx.avgContext) + " / turn (peak " + k(ctx.peakContext) + "), overhead " + ctx.overheadPct + "% (" + k(ctx.overheadTokens) + " / turn)");
  if (ctx.avgFirstTokenMs !== null) parts.push("avg TTFT " + sec(ctx.avgFirstTokenMs) + " (p50 " + sec(ctx.p50FirstTokenMs) + ", p95 " + sec(ctx.p95FirstTokenMs) + ")");
  return ["Context: " + parts.join(", ") + " across " + count(ctx.measuredChats, "chat", "chats") + " (" + count(ctx.measuredTurns, "turn", "turns") + ")."];
};
const usageText = (report) =>
  [
    (report.days === 1 ? "Today" : "The last " + report.days + " days") + (report.harness ? ", " + (report.harnesses?.find((item) => item.id === report.harness)?.label ?? safe(report.harness)) + " only" : "") + (report.botId ? ", bot " + safe(report.botId) : "") + (report.chatId ? ", chat " + safe(report.chatId) : "") + (report.billing ? ", " + (LABELS[report.billing] ?? report.billing) + " only" : "") + ": " + count(report.totals.turns, "turn", "turns") + ".",
    ...(report.totals.billing ? ["API price of all turns " + apiPrice(report.totals) + (report.totals.apiPriced && report.totals.apiPriced < report.totals.turns ? " (priced for " + report.totals.apiPriced + " of the " + report.totals.turns + " turns)" : "") + ". By billing, never added together:", ...billingText(report.totals)] : []),
    "Tokens in " + number(report.totals.input) + ", out " + number(report.totals.output) + ", read from the cache " + number(report.totals.cacheRead) + (report.totals.cacheWrite ? ", written to the cache " + number(report.totals.cacheWrite) : "") + ". Cache hit rate " + cached(report.totals) + ". Cost " + cost(report.totals) + (report.totals.priced && report.totals.priced < report.totals.turns ? " (priced for " + report.totals.priced + " of the " + report.totals.turns + " turns)" : "") + ".",
    ...contextText(report.context),
    ...(report.decisions ? decisionText(report.decisions) : []),
    ...(report.byModel.length ? ["", "By model:", table(["MODEL", "PROVIDER", "TURNS", "IN", "OUT", "CACHED", "COST"], report.byModel.map((row) => [safe(row.model), safe(row.provider ?? ""), row.turns, number(row.input), number(row.output), cached(row), cost(row)]))] : []),
    ...(report.byHarness?.length ? ["", "By harness:", table(["HARNESS", "TURNS", "IN", "OUT", "CACHED", "COST"], report.byHarness.map((row) => [safe(row.label), row.turns, number(row.input), number(row.output), cached(row), cost(row)]))] : []),
    ...(report.byBot.length ? ["", "By bot:", table(["BOT", "TURNS", "IN", "OUT", "CACHED", "COST", "API PRICE", "API / TURN"], report.byBot.map((row) => [safe(row.name), row.turns, number(row.input), number(row.output), cached(row), cost(row), apiPrice(row), row.apiPriced ? usd(row.apiCost / row.apiPriced) : "-"]))] : []),
    ...(report.byGroup?.length && report.group !== "day" ? ["", "By " + report.group + ":", table([report.group.toUpperCase(), "TURNS", "IN", "OUT", "API PRICE"], report.byGroup.map((row) => [row.key, row.turns, number(row.input), number(row.output), apiPrice(row)]))] : []),
    ...(report.topChats?.length ? ["", "Most expensive chats:", table(["CHAT", "BOT", "TURNS", "API PRICE"], report.topChats.map((row) => [safe(row.title), safe(row.botName), row.turns, apiPrice(row)]))] : []),
    ...(report.tips?.length ? ["", "Where to save:", ...report.tips.map((tip) => "- " + safe(tip.text))] : []),
  ].join("\n");
/** A Botkins Router job's usage as text: its totals, then one line per run with its level, depth, pattern and models. */
function jobText(job) {
  const money = (n) => (n === null || n === undefined ? "-" : "$" + (Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2)));
  const lines = ["Job " + job.job + ": " + job.runs + " run" + (job.runs === 1 ? "" : "s") + ", " + job.totals.input + " in, " + job.totals.output + " out, API price " + money(job.totals.apiPriced ? job.totals.apiCost : null)];
  for (const [kind, b] of Object.entries(job.totals.billing ?? {})) lines.push("  " + kind + ": API price " + money(b.apiPriced ? b.apiCost : null) + (b.priced ? ", charged " + money(b.cost) : ""));
  if (job.estimate) lines.push("  Estimated saving vs frontier: " + money(job.estimate.savedUsd) + " (estimate, includes router overhead; can be negative)");
  for (const step of job.trace) {
    const models = [step.parent?.model, ...(step.workers ?? []).map((w) => w.model + (w.reasoningEffort ? "/" + w.reasoningEffort : "") + " " + w.role)].filter(Boolean).join(", ");
    lines.push("  " + "  ".repeat(step.depth) + (step.taskId ? "task " + step.taskId : "run " + step.runId) + ": " + [step.level, step.pattern, step.limit && "limit " + step.limit, step.fallback && "fallback " + step.fallback].filter(Boolean).join(" · ") + (models ? " · " + models : ""));
    for (const child of [...(step.children ?? []), ...(step.teammates ?? [])]) lines.push("  " + "  ".repeat(step.depth + 1) + (child.botId ? "teammate " + child.botId : "subagent " + child.id) + ": " + [child.pattern, child.parent?.model, child.reason, child.limit && "limit " + child.limit].filter(Boolean).join(" · "));
  }
  return lines.join("\n");
}

const chatText = (chat) =>
  [
    safe(chat.title) + " (" + safe(chat.botName) + "): " + count(chat.totals.turns, "turn", "turns") + ", API price " + apiPrice(chat.totals) + ".",
    ...billingText(chat.totals),
    ...(chat.turns.length ? ["", turnsTable(chat.turns)] : []),
  ].join("\n");
const usageCacheText = (report) => {
  const cur = report.current ?? {};
  const remain =
    cur.status === "warm" && Number.isFinite(cur.expiresAt)
      ? (() => {
          const ms = Math.max(0, cur.expiresAt - (report.now ?? Date.now()));
          return (ms < 60_000 ? "<1m" : Math.round(ms / 60_000) + "m") + " left";
        })()
      : cur.status === "estimated"
        ? "est."
        : cur.status === "broken"
          ? "broken" + (cur.brokenReason ? " (" + cur.brokenReason + ")" : "")
          : cur.status === "expired"
            ? "expired"
            : "n/a";
  const ttlReq = cur.ttlRequestedMs === 3_600_000 ? "1h" : cur.ttlRequestedMs === 300_000 ? "5m" : cur.ttlRequestedMs === 86_400_000 ? "24h" : "n/a";
  return [
    safe(report.title || report.chatId) + " (" + safe(report.botName) + "): cache " + remain + ", observed TTL " + (cur.ttlObserved ?? "unknown") + ", requested TTL " + ttlReq + ".",
    "Requests " + number(report.requests) + ", cold misses " + number(report.coldMisses) + ", breaks " + number(report.breaks) + ".",
    ...(report.ttlMismatch ? ["Warning: 1h cache was requested, but only 5m writes were observed (" + count(report.ttlMismatchCount, "request", "requests") + ")."] : []),
    ...(report.rows?.length
      ? [
          "",
          table(
            ["WHEN", "KIND", "MODEL", "TTL", "WRITE", "WRITE 1H", "READ", "NOTE"],
            report.rows.map((r) => [
              new Date(r.at).toISOString().slice(0, 19).replace("T", " "),
              r.eventKind === "break" ? "break" : "req",
              safe(r.model),
              r.eventKind === "break" ? "-" : (r.ttlObserved ?? "unknown") + (r.estimated ? " (est.)" : ""),
              r.eventKind === "break" ? "-" : number(r.writeTokens),
              r.eventKind === "break" ? "-" : number(r.write1hTokens),
              r.eventKind === "break" ? "-" : number(r.readTokens),
              r.eventKind === "break"
                ? safe(r.breakReason ?? "broken")
                : [r.coldMiss ? "cold miss" : "", r.ttlMismatch ? "1h->5m mismatch" : ""].filter(Boolean).join(", ") || "-",
            ]),
          ),
        ]
      : []),
  ].join("\n");
};
const perMillion = (value) => (value === null || value === undefined ? "-" : "$" + value);
const pricesText = (info) =>
  [
    "Prices: " + info.source.name + (info.source.fetchedAt ? ", fetched " + new Date(info.source.fetchedAt).toISOString().slice(0, 10) : "") + ", " + number(info.models) + " models. USD per 1M tokens.",
    ...(info.model ? ["", info.price ? safe(info.model) + (info.price.override ? " (your override)" : " (as " + safe(info.price.key) + ")") + ": input " + perMillion(info.price.input) + ", output " + perMillion(info.price.output) + ", cache read " + perMillion(info.price.cacheRead) + ", cache write " + perMillion(info.price.cacheWrite) + (info.price.fast ? ". Fast: input " + perMillion(info.price.fast.input) + ", output " + perMillion(info.price.fast.output) : "") + (info.price.tiers?.length ? ". Long context above " + number(info.price.tiers[0].above) + " tokens: input " + perMillion(info.price.tiers[0].input) : "") + "." : safe(info.model) + " has no known price. Set one with `botkins usage prices set`."] : []),
    "",
    info.overrides.length ? table(["OVERRIDE", "INPUT", "OUTPUT", "CACHE READ", "CACHE WRITE"], info.overrides.map((row) => [safe(row.model), perMillion(row.input), perMillion(row.output), perMillion(row.cacheRead), perMillion(row.cacheWrite)])) : "No price overrides.",
  ].join("\n");
/** A price from an option, USD per 1M tokens. */
const priceOption = (context, name, required) => {
  const value = context.options[name];
  if (value === undefined) {
    if (required) throw usage("--" + name + " is the price per 1M tokens, in USD.");
    return undefined;
  }
  const price = Number(value);
  if (!Number.isFinite(price) || price < 0 || price > 100_000) throw usage("--" + name + " is a price from 0 to 100000 USD per 1M tokens.");
  return price;
};

const usageGroup = {
  summary: "Show what the bots used, and export it as a CSV file",
  commands: {
    show: {
      summary: "Turns, tokens, API price and spend by billing kind over today, 7, 30 or 90 days, by model, bot and harness",
      usage: "botkins usage show [--days <1|7|30|90>] [--harness <id>] [--group <day|week|month>] [--bot <id>] [--chat <id>] [--billing <plan|api|credits|local|unknown>]",
      options: { ...REPORT_DAYS, ...HARNESS, ...FILTERS },
      details: "API price is each provider's public list price for the same tokens. Spend of different billing kinds is never added into one number. Decision routing shows the Decision model's calls and the estimated tokens and USD saved by the Coordinator and Workflow turns it let Botkins skip. `--json` adds the numbers for each day and group, the most expensive chats and the tips. The plans and limits of the model providers are `botkins providers`.",
      async run(context) {
        const args = usageArgs(context, [1, 7, 30, 90]);
        const filters = filtersOf(context);
        context.print(await context.client.call("usage.report", ...(filters ? [args[0] ?? 30, args[1] ?? null, filters] : args)), usageText);
      },
    },
    turns: {
      summary: "The per-turn ledger, newest first: tokens, cache hit rate and API price of each turn",
      usage: "botkins usage turns [--chat <id>] [--bot <id>] [--limit <n>]",
      options: { chat: FILTERS.chat, bot: FILTERS.bot, limit: { type: "string", value: "n", about: "How many turns, 1 to 500 (the default is 20)" } },
      details: "A turn whose model has no known price shows - for its API price, never $0.",
      async run(context) {
        if (context.args.length) throw usage("This command takes no words. Use --chat to name a chat.");
        const { chat, bot, limit } = context.options;
        const n = limit === undefined ? undefined : Number(limit);
        if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 500)) throw usage("--limit is a whole number from 1 to 500.");
        const rows = await context.client.call("usage.turns", { ...(chat && { chatId: chat }), ...(bot && { botId: bot }), ...(n && { limit: n }) });
        context.print(rows, (list) => (list.length ? turnsTable(list) : "No finished turns."));
      },
    },
    chat: {
      summary: "One chat's usage: its totals by billing kind and its last turns (what /cost shows)",
      usage: "botkins usage chat <id> [--limit <n>]",
      options: { limit: { type: "string", value: "n", about: "How many of its turns, 1 to 500 (the default is 20)" } },
      async run(context) {
        if (context.args.length !== 1) throw usage("Name the chat by its id (`botkins chats list` shows them).");
        const n = context.options.limit === undefined ? undefined : Number(context.options.limit);
        if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 500)) throw usage("--limit is a whole number from 1 to 500.");
        context.print(await context.client.call("usage.chat", context.args[0], ...(n ? [{ limit: n }] : [])), chatText);
      },
    },
    cache: {
      summary: "Prompt cache window status and recent request rows for one chat",
      usage: "botkins usage cache <chat> [--limit <n>]",
      options: { limit: { type: "string", value: "n", about: "How many rows, 1 to 500 (the default is 100)" } },
      async run(context) {
        if (context.args.length !== 1) throw usage("Name the chat by its id (`botkins chats list` shows them).");
        const n = context.options.limit === undefined ? undefined : Number(context.options.limit);
        if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 500)) throw usage("--limit is a whole number from 1 to 500.");
        context.print(await context.client.call("usage.cache", context.args[0], ...(n ? [{ limit: n }] : [])), usageCacheText);
      },
    },
    job: {
      summary: "A Botkins Router job's whole cost: its turns, subagents, teammates, tasks and stages, counted once, with each step's trace",
      usage: "botkins usage job <id>",
      details: "The id is the routed run that began the job. The saving is an estimate against the frontier pool model, includes router overhead and can be negative; a part with no known price makes it unknown (-), never $0.",
      async run(context) {
        if (context.args.length !== 1) throw usage("Name the job by its id (the routed run that began it).");
        context.print(await context.client.call("usage.job", context.args[0]), jobText);
      },
    },
    prices: {
      summary: "Where the prices come from, your price overrides, and one model's price; set or unset an override",
      usage: "botkins usage prices [<model>] | botkins usage prices set <model> --input <usd> --output <usd> [--cache-read <usd>] [--cache-write <usd>] | botkins usage prices unset <model> [--yes]",
      options: {
        input: { type: "string", value: "usd", about: "For set: the input price per 1M tokens" },
        output: { type: "string", value: "usd", about: "For set: the output price per 1M tokens" },
        "cache-read": { type: "string", value: "usd", about: "For set: the cache read price per 1M tokens (the default is the input price)" },
        "cache-write": { type: "string", value: "usd", about: "For set: the cache write price per 1M tokens (the default is the input price)" },
        ...YES,
      },
      details: "Prices are LiteLLM's public list prices, refreshed once a day. An override wins over them for that model id, as the turn recorded it, from the next turn on.",
      async run(context) {
        const [verb, model, ...extra] = context.args;
        if (verb === "set") {
          if (!model || extra.length) throw usage("Name one model: botkins usage prices set <model> --input <usd> --output <usd>.");
          const prices = { input: priceOption(context, "input", true), output: priceOption(context, "output", true) };
          const read = priceOption(context, "cache-read"), write = priceOption(context, "cache-write");
          if (read !== undefined) prices.cacheRead = read;
          if (write !== undefined) prices.cacheWrite = write;
          return void context.print(await context.client.call("usage.prices.set", model, prices), pricesText);
        }
        if (verb === "unset") {
          if (!model || extra.length) throw usage("Name one model: botkins usage prices unset <model>.");
          if (!(await confirm(context, "Take away the price override for " + safe(model) + "?"))) return EXIT.failed;
          return void context.print(await context.client.call("usage.prices.unset", model), pricesText);
        }
        if (context.args.length > 1) throw usage("Name one model, or none.");
        context.print(await context.client.call("usage.prices", ...(verb ? [verb] : [])), pricesText);
      },
    },
    export: {
      summary: "Export usage as CSV, PNG or HTML: each turn, a tab of the Usage screen, or the full report",
      usage: "botkins usage export [--days <1|7|30|90>] [--harness <id>] [--format <csv|png|html>] [--tab <tab>] [--scope <view|full>] [--orientation <portrait|landscape>] [--output <path>] [--yes]",
      options: {
        ...REPORT_DAYS,
        ...HARNESS,
        format: { type: "string", value: "csv|png|html", about: "The kind of file. Without --format, --tab or --scope it is one CSV row for each turn" },
        tab: { type: "string", value: "overview|context|harnesses|models|bots|activity|limits", about: "The Usage tab to export (the default is overview)" },
        scope: { type: "string", value: "view|full", about: "view: the tab with --days and --harness. full: every tab, every harness" },
        orientation: { type: "string", value: "portrait|landscape", about: "For PNG and HTML: as the phone shows it (portrait) or as the computer does (landscape, the default)" },
        output: { type: "string", value: "path", about: "Write the file here. Without it a CSV or HTML goes to standard output; a PNG needs --output" },
        ...YES,
      },
      details: "Without --format, --tab or --scope, the rows hold the time, bot, chat, title, model, tokens, cost and harness of each turn. With --json and no --output the answer is { name, days, text } (a PNG has base64 in place of text). A file that is there already is overwritten only after a yes (--yes when there is no terminal). A new file can be read by you only.",
      async run(context) {
        const { format, tab, scope, orientation } = context.options;
        const shaped = format !== undefined || tab !== undefined || scope !== undefined || orientation !== undefined;
        if (format !== undefined && !["csv", "png", "html"].includes(format)) throw usage("--format is csv, png or html.");
        if (scope !== undefined && !["view", "full"].includes(scope)) throw usage("--scope is view or full.");
        if (orientation !== undefined && !["portrait", "landscape"].includes(orientation)) throw usage("--orientation is portrait or landscape.");
        if (tab !== undefined && !["overview", "context", "harnesses", "models", "bots", "activity", "limits"].includes(tab)) throw usage("--tab is overview, context, harnesses, models, bots, activity or limits.");
        const path = context.options.output;
        if (format === "png" && path === undefined && !context.json) throw usage("A PNG needs --output <path>.");
        const args = usageArgs(context);
        const file = shaped
          ? await context.client.call("usage.export", args[0] ?? 30, args[1] ?? null, { format: format ?? "csv", tab: tab ?? "overview", scope: scope ?? "view", ...(orientation && { orientation }) })
          : await context.client.call("usage.export", ...args);
        const bytes = typeof file.text === "string" ? Buffer.from(file.text, "utf8") : Buffer.from(file.base64, "base64");
        if (path === undefined) {
          if (context.json) return void context.print(file);
          return void context.stdout.write(file.text);
        }
        if (existsSync(path) && !(await confirm(context, "Replace " + path + "?"))) return EXIT.failed;
        try {
          writeFileSync(path, bytes, { mode: 0o600 });
        } catch (error) {
          throw new CliError("The file " + path + " cannot be written: " + error.message);
        }
        context.print({ name: file.name, days: file.days, saved: path, bytes: bytes.length }, (done) => "Saved " + done.name + " (" + number(done.bytes) + " bytes) to " + safe(path) + ".");
      },
    },
  },
};

// ── The cache ───────────────────────────────────────────────────────────────────────────────────
const cacheText = (info) => "The window's cache: " + number(info.bytes) + " bytes" + (info.bytes === 0 ? " (this host has none)" : "") + ". Bot menus kept: " + info.catalogs + ".";
const cacheGroup = {
  summary: "Show and clear what Botkins keeps to be quick",
  commands: {
    show: {
      summary: "Show the size of the cache and how many bot menus are kept",
      usage: "botkins cache show",
      async run(context) {
        context.print(await context.client.call("cache.info"), cacheText);
      },
    },
    clear: {
      summary: "Clear the cache",
      usage: "botkins cache clear [--yes]",
      options: YES,
      details: "The bot menus (what a chat offers when you type \"/\") are built again the next time they are used, so the first look is slower. Open chats stay open. No chat, bot or setting is touched.",
      async run(context) {
        if (!(await confirm(context, "Clear the cache?"))) return EXIT.failed;
        context.print(await context.client.call("cache.clear"), (info) => "The cache is clear. " + cacheText(info));
      },
    },
  },
};

// ── The Mac tools ───────────────────────────────────────────────────────────────────────────────
const MAC_NAMES = { imessage: "iMessage", mail: "Mail" };
const LEVELS = ["off", "read", "interact"];
const LEVEL_WORDS = { on: "read", off: "off", read: "read", interact: "interact" };
const GRANTS = {
  imessage: {
    read: "list your recent chats, read the messages of any chat, and search all of your message history (imessage_chats, imessage_history, imessage_search). They do not ask you first.",
    interact: "send an iMessage or SMS as you (imessage_send), and the same reading. A send asks you in the chat first, and a bot can send only a few in one reply.",
  },
  mail: {
    read: "list your mailboxes, search your mail, and read the text of any email (mail_mailboxes, mail_search, mail_read). They do not ask you first.",
    interact: "send email from your default account and mark email read or unread (mail_send, mail_mark_read), and the same reading. Each of these asks you in the chat first, and a bot can send only a few in one reply.",
  },
};
const RUNS = { imessage: "Botkins runs the imsg program on this Mac to do this.", mail: "Botkins runs /usr/bin/osascript with its own fixed scripts on this Mac to do this." };
const PERMISSIONS = { fullDisk: "Full Disk Access (to read Messages)", messagesAutomation: "Automation of Messages", mailAutomation: "Automation of Mail" };
const macText = (status) => {
  if (!status.available) return "iMessage and Mail tools work only in Botkins on a Mac. This computer is not one.";
  const missing = Object.entries(status.permissions ?? {}).filter(([, allowed]) => !allowed).map(([name]) => PERMISSIONS[name] ?? name);
  return [
    ...Object.keys(MAC_NAMES).map((tool) => MAC_NAMES[tool].padEnd(9) + (status.levels?.[tool] ?? "off")),
    "",
    status.imsg?.found ? "The imsg program is installed." : "The imsg program is not installed. iMessage needs it: " + safe(status.imsg?.install?.command ?? "brew install steipete/tap/imsg") + ".",
    ...(missing.length ? ["macOS has not allowed Botkins: " + missing.join(", ") + ". Allow it in System Settings › Privacy & Security."] : []),
  ].join("\n");
};
const macGroup = {
  summary: "Let bots use iMessage and Mail on this Mac",
  commands: {
    status: {
      summary: "Show the level of each tool, whether imsg is installed, and which permissions macOS has given",
      usage: "botkins mac-tools status",
      details: "The two tools work on a Mac only. On another computer the answer says so. For a tool that is on, the permission is checked by asking the app a harmless question with /usr/bin/osascript.",
      async run(context) {
        context.print(await context.client.call("macTools.status"), macText);
      },
    },
    set: {
      summary: "Set a tool to off, read, or interact",
      usage: "botkins mac-tools set <tool> <off|on|read|interact> [--yes]",
      arguments: [{ name: "tool", required: true }, { name: "level", required: true }],
      options: YES,
      details: [
        "The tools are imessage and mail. A name that starts the same way works when only one tool starts so.",
        "  off        bots have no tool of it",
        "  read       bots can read",
        "  interact   bots can read, and can send and change (each send asks you first)",
        "  on         the same as read",
        "A level that gives bots more than the one now shows what it gives (on standard error, with --yes and --json too), and needs your yes (--yes when there is no terminal). Off, or a lower level, needs none. On another computer than a Mac the app refuses a level above off, and that is the answer.",
      ].join("\n"),
      async run(context) {
        if (context.args.length !== 2) throw usage("Give the tool (imessage or mail) and the level (off, on, read or interact).");
        const [ref, word] = context.args;
        const level = LEVEL_WORDS[word.trim().toLowerCase()];
        if (!level) throw usage("A level is off, on, read or interact.");
        const status = await context.client.call("macTools.status");
        // Which tool: the service finds it by name. Here only to show what it would give, so the same rule is used.
        const wanted = ref.trim().toLowerCase();
        const matches = Object.keys(MAC_NAMES).filter((tool) => tool === wanted || MAC_NAMES[tool].toLowerCase() === wanted);
        const tool = matches[0] ?? (Object.keys(MAC_NAMES).filter((id) => id.startsWith(wanted)).length === 1 ? Object.keys(MAC_NAMES).find((id) => id.startsWith(wanted)) : undefined);
        // A computer that is not a Mac gets no question: the app's own refusal is the answer.
        // What it gives is shown on standard error with --yes and --json too. The call carries the mark of the yes.
        let agreed = false;
        if (tool && status.available && LEVELS.indexOf(level) > LEVELS.indexOf(status.levels?.[tool] ?? "off")) {
          show(context, "This lets bots use " + MAC_NAMES[tool] + " on this Mac. At the level " + level + ", bots can " + GRANTS[tool][level] + "\n" + RUNS[tool]);
          if (!(await confirm(context, "Let bots use " + MAC_NAMES[tool] + " at the level " + level + "?"))) return EXIT.failed;
          agreed = true;
        }
        const done = await context.client.call("macTools.set", ref, level, ...(agreed ? [{ agreed: true }] : []));
        context.print(done, (now) => now.name + " is " + (now.levels?.[now.tool] ?? level) + ".\n\n" + macText(now));
      },
    },
  },
};

// ── Workspace storage & pruning ─────────────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return Math.max(0, Math.round(bytes || 0)) + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}
function parseWhole(raw, name, min, max) {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw usage(`--${name} must be a whole number from ${min} to ${max}.`);
  return n;
}
const workspaceStatsText = (stats) => {
  const lines = [
    `Workspace file: ${formatBytes(stats.bytes)} (${formatBytes(stats.runsBytes)} in runs)`,
    `Runs: ${number(stats.runCount)} across ${number(stats.chatCount)} chats${stats.trimmedRuns ? ` (${number(stats.trimmedRuns)} already trimmed)` : ""}`,
  ];
  if (stats.oldestRunAt) lines.push(`Oldest run: ${new Date(stats.oldestRunAt).toISOString().slice(0, 10)}`);
  if (stats.archiveDir) lines.push(`Archive folder: ${safe(stats.archiveDir)}`);
  return lines.join("\n");
};
const workspacePruneText = (result) => {
  const verb = result.mode === "delete" ? "delete" : "trim";
  const past = result.mode === "delete" ? "Deleted" : "Trimmed";
  const affected = result.affectedCount;
  if (result.dryRun) {
    if (!affected) return `Nothing to ${verb} (keep ${result.keepDays} days, newest ${result.keepRuns} runs; workspace is ${formatBytes(result.beforeBytes)}).`;
    return [
      `Dry run (${result.mode}, keep ${result.keepDays} days, newest ${result.keepRuns} runs):`,
      `  Would ${verb}: ${number(affected)} run${affected === 1 ? "" : "s"}`,
      `  Size: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)} (saves ${formatBytes(result.savedBytes)})`,
      ...(result.archivePath ? [`  Archive would be written to: ${safe(result.archivePath)}`] : []),
    ].join("\n");
  }
  if (!affected) return `Nothing to ${verb}. Workspace stays ${formatBytes(result.beforeBytes)}.`;
  return [
    `${past} ${number(affected)} run${affected === 1 ? "" : "s"} (mode: ${result.mode}, keep ${result.keepDays} days, newest ${result.keepRuns} runs).`,
    `Size: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)} (saved ${formatBytes(result.savedBytes)}).`,
    ...(result.archivePath ? [`Archive: ${safe(result.archivePath)}`] : []),
  ].join("\n");
};
const workspaceGroup = {
  summary: "Inspect workspace storage size and prune old run payloads",
  commands: {
    stats: {
      summary: "Show workspace.json size, run count, and archive location",
      usage: "botkins workspace stats",
      async run(context) {
        if (context.args.length) throw usage("This command takes no arguments.");
        context.print(await context.client.call("workspace.stats"), workspaceStatsText);
      },
    },
    prune: {
      summary: "Trim tool payloads from old runs or delete old runs (writes a gzip archive first)",
      usage: "botkins workspace prune --keep-days <N> [--keep-runs <N>] [--mode <trim|delete>] [--dry-run] [--yes]",
      options: {
        "keep-days": { type: "string", value: "days", about: "Keep runs from the last N days (1 to 3650, default 30)" },
        "keep-runs": { type: "string", value: "count", about: "Also always keep the newest N runs overall (0 to 100000, default 200)" },
        mode: { type: "string", value: "trim|delete", about: "trim (drop step inputs/outputs, default) or delete (remove old runs)" },
        "dry-run": { type: "boolean", about: "Preview what would be pruned without changing workspace.json" },
        ...YES,
      },
      details: [
        "Never touches working/queued runs, the newest run of each chat, or runs referenced by pending approvals, tasks, or workflow runs.",
        "Before mutating workspace.json, writes a gzip archive under data/archive/workspace-runs-<timestamp>.json.gz.",
      ].join("\n"),
      async run(context) {
        if (context.args.length) throw usage("Use options (--keep-days, --keep-runs, --mode, --dry-run, --yes) instead of positional arguments.");
        const opts = {};
        if (context.options["keep-days"] !== undefined) opts.keepDays = parseWhole(context.options["keep-days"], "keep-days", 1, 3650);
        if (context.options["keep-runs"] !== undefined) opts.keepRuns = parseWhole(context.options["keep-runs"], "keep-runs", 0, 100_000);
        if (context.options.mode !== undefined) {
          const m = String(context.options.mode).trim().toLowerCase();
          if (m !== "trim" && m !== "delete") throw usage("--mode must be trim or delete.");
          opts.mode = m;
        }
        const dryRun = context.options["dry-run"] === true;
        if (dryRun) {
          const preview = await context.client.call("workspace.prune", { ...opts, dryRun: true });
          context.print(preview, workspacePruneText);
          return;
        }
        // Preview first so the confirmation names the exact counts, bytes saved and archive path.
        const preview = await context.client.call("workspace.prune", { ...opts, dryRun: true });
        if (!preview.affectedCount) {
          context.print({ ...preview, dryRun: false, archivePath: null }, workspacePruneText);
          return;
        }
        const verb = preview.mode === "delete" ? "Delete" : "Trim";
        const msg = `${verb} ${number(preview.affectedCount)} run${preview.affectedCount === 1 ? "" : "s"} to save ~${formatBytes(preview.savedBytes)}?${preview.archivePath ? " Archive: " + safe(preview.archivePath) : ""}`;
        if (!(await confirm(context, msg))) return EXIT.failed;
        const result = await context.client.call("workspace.prune", { ...opts, dryRun: false });
        context.print(result, workspacePruneText);
      },
    },
  },
};

const browserGroup = {
  summary: "Manage the built-in Chromium browser profile",
  commands: {
    "clear-profile": {
      summary: "Clear saved cookies, logins, and site data from the built-in Chromium profile",
      usage: "botkins browser clear-profile [--yes]",
      options: YES,
      details: "Stops the built-in Chromium browser if it is running and deletes its persistent profile folder. Your personal Chrome or Edge profile is never touched.",
      async run(context) {
        if (context.args.length) throw usage("This command takes no arguments.");
        if (!(await confirm(context, "Clear built-in browser data (cookies, logins, and site storage)?"))) return EXIT.failed;
        context.print(await context.client.call("browser.clearProfile"), () => "Built-in browser data cleared.");
      },
    },
  },
};

// ── Orchestration rules ─────────────────────────────────────────────────────────────────────────
const ORCHESTRATION_ROLES = ["subagent", "teammate", "task", "pipeline", "draft", "review", "revise", "escalate"];
const ruleWhat = (rule) => [rule.role, rule.workType && "stage " + rule.workType, rule.botId && "bot " + rule.botId, rule.provider, rule.model ?? (rule.family && rule.family + "*")].filter(Boolean).map(safe).join(" ") || "all delegated work";
const rulePrefers = (rule) => [rule.preferredModel && "use " + rule.preferredModel, rule.defaultEffort && rule.defaultEffort + " by default", rule.allowedEfforts?.length && "allows " + rule.allowedEfforts.join(",")].filter(Boolean).map(safe).join("; ");
const RULE_SCOPE = {
  role: { type: "string", value: ORCHESTRATION_ROLES.join("|"), about: "Only this kind of delegated work" },
  stage: { type: "string", value: "key", about: "Only this pipeline stage or work type" },
  bot: { type: "string", value: "id", about: "Only work handed to this bot" },
};
const orchestrationGroup = {
  summary: "List and preview the model and thinking rules for delegated work",
  details: "Change these rules in Settings › Model defaults or ask your bot in a private chat. They never apply to the main chat.",
  commands: {
    list: {
      summary: "List the orchestration rules",
      usage: "botkins orchestration list",
      async run(context) {
        if (context.args.length) throw usage("This command takes no words.");
        context.print(await context.client.call("orchestration.list"), (list) => list.length
          ? table(["ID", "COVERS", "PREFERS", "ON", "SAVED BY"], list.map((rule) => [rule.id, ruleWhat(rule), rulePrefers(rule), rule.enabled === false ? "no" : "yes", rule.by?.kind === "bot" ? safe(rule.by.name ?? rule.by.id) : "you"]))
          : "No orchestration rules. Delegated work follows the usual model defaults.");
      },
    },
    preview: {
      summary: "Show what delegated work would run on under the rules",
      usage: "botkins orchestration preview [--bot <id>] [--role <role>] [--stage <key>] [--provider <id>] [--model <id>] [--effort <level>]",
      options: {
        bot: RULE_SCOPE.bot,
        role: RULE_SCOPE.role,
        stage: RULE_SCOPE.stage,
        provider: { type: "string", value: "id", about: "The provider the work would ask for" },
        model: { type: "string", value: "id", about: "The model the work would ask for" },
        effort: { type: "string", value: "level", about: "The thinking level the work would ask for" },
      },
      async run(context) {
        if (context.args.length) throw usage("This command takes no words.");
        const o = context.options;
        if (o.role !== undefined && !ORCHESTRATION_ROLES.includes(o.role)) throw usage("--role is " + ORCHESTRATION_ROLES.join(", ") + ".");
        const input = Object.fromEntries([["botId", o.bot], ["role", o.role], ["workType", o.stage], ["provider", o.provider], ["model", o.model], ["effort", o.effort]].filter(([, value]) => value !== undefined));
        context.print(await context.client.call("orchestration.preview", input), (p) => !p.matched.length
          ? "No rule applies: it follows the usual model defaults."
          : "Runs on " + safe([p.provider, p.model].filter(Boolean).join("/") || "the usual model") + (p.effort ? " · " + safe(p.effort) : "") + " · rules " + p.matched.map(safe).join(", ") + (p.fallback ? " · " + safe(p.fallback) : "") + ".");
      },
    },
  },
};

export const prefsCommands = {
  preferences,
  orchestration: orchestrationGroup,
  usage: usageGroup,
  cache: cacheGroup,
  browser: browserGroup,
  workspace: workspaceGroup,
  "mac-tools": macGroup,
};

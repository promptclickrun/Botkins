// More of a bot, and templates: the commands (cli/commands/index.mjs adds them).
// `botsCommands` maps a top-level word to a group `{ summary, commands }`. A group whose word is there
// already (`bots`, `routines`, `providers`, …) gets these commands added to its own.
//
// Here: `botkins bots duplicate|order|primary|flags|memory|learning|sections|import|export|import-file` and `botkins templates`.
//
// Three rules hold in this file:
//  - A long text (a bot's memory, a template) comes from `--file <path>`, or `-` for standard
//    input. It is never only typed into an editor.
//  - Words from elsewhere that then steer a bot (an agent's instructions, a template file) are
//    shown before they are brought in, and a person says yes (`--yes` when there is no terminal).
//  - A text that is shown has each character that hides or turns text written as its number
//    (`safe`). `--json` gives the text as it is.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CliError, EXIT, table, usage } from "../output.mjs";
import { confirm, readAll } from "./input.mjs";
import { safe, shellWord } from "./tools.mjs";

const YES = { yes: { type: "boolean", about: "Don't ask first" } };
const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
const call = (context, method, ...args) => context.client.call(method, ...args);
/** What must be seen is written to standard error whatever --json is: a caller that reads JSON still shows its person what it brings in. */
const show = (context, text) => void context.stderr.write(text + "\n");
/** A long text as it can be shown: each line safe, a tab as spaces. */
const safeLines = (text) => String(text).replace(/\r\n?/g, "\n").split("\n").map((line) => safe(line.replaceAll("\t", "    "))).join("\n");
const indent = (text, by) => safeLines(text).split("\n").map((line) => (line ? by + line : line)).join("\n");
/** A file's text, or standard input for "-". */
async function textFrom(context, path, what) {
  if (path === "-") return readAll(context.stdin);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError("The " + what + " " + path + " can't be read: " + error.message);
  }
}
/** The text comes from standard input, so a question cannot be asked of the person: the yes must be in the command. */
const stdinMeansYes = (context, path) => {
  if (path === "-" && !context.options.yes) throw usage("The text comes from standard input, so there is no way to ask first. Run it again with --yes.");
};
const count = (number, word) => number + " " + word + (number === 1 ? "" : "s");
/** A name written for a person: its words are safe, and one that is not plain gets quotes. */
const named = (name) => safe(name);
/** A command that Botkins prints for someone to run names a bot by a word that a shell reads as one word. */
const botWord = (name) => shellWord(name, "<the bot>");

const placeText = (bot) =>
  [
    named(bot.name) + (bot.primary ? " (the primary bot)" : "") + "   " + bot.id,
    "Pinned: " + (bot.pinned ? "yes" : "no"),
    "Hidden: " + (bot.hidden ? "yes" : "no"),
    "Teamwork: " + (bot.teamwork ? "on (other bots may ask it for help)" : "off (it is left out when bots ask each other for help)"),
    "Section: " + (bot.section ? named(bot.section.name) : "none"),
  ].join("\n");

/** A bot's self-improvement as `bots learning` shows it. */
const learningText = (view) => {
  const state = !view.hostOn ? "off on this computer (`botkins preferences set selfImprovement on`)" : view.on ? "on" + (view.running ? ", reviewing now" : "") : "off";
  const lines = [named(view.name) + ": self-improvement is " + state + ". " + count(view.turns30, "turn") + " in the last 30 days." + (view.report ? "" : " Feed posts are off.")];
  if (view.upkeepHostOn !== undefined) {
    const upkeepState = !view.upkeepHostOn
      ? "off on this computer (`botkins preferences set upkeep on`)"
      : view.upkeep !== false
        ? "on" + (view.upkeepActivePass ? ", running " + safe(view.upkeepActivePass.passId) : "")
        : "off";
    const spend = Number(view.upkeepSpendToday ?? 0).toFixed(2);
    lines.push("Background upkeep: " + upkeepState + ". Today's spend: $" + spend + " at API rates.");
  }
  lines.push("Changes per review: " + view.maxChanges + (view.maxChangesFrom === "bot" ? " (this bot's own)" : view.maxChangesFrom === "computer" ? " (the computer's default)" : " (the default)") + ".");
  if (view.lastRetro) lines.push("Last review: " + view.lastRetro.at.slice(0, 16).replace("T", " ") + " (" + view.lastRetro.mode + ", " + (view.lastRetro.status ?? "done") + ")" + (view.lastRetro.error ? ": " + safe(view.lastRetro.error) : "") + ".");
  if (view.upkeepPasses?.length) lines.push("", "Background passes:", table(["PASS", "CADENCE", "ENABLED", "LAST RUN"], view.upkeepPasses.map((p) => [safe(p.id), safe(p.cadence), p.enabled ? "on" : "off", p.lastRun ? p.lastRun.slice(0, 16).replace("T", " ") : "-"])));
  const repairs = view.repairs?.length ? view.repairs : view.openRepairs ?? [];
  if (repairs.length)
    lines.push(
      "",
      "Repair threads:",
      table(
        ["ID", "LABEL", "STATUS", "OPENED", "REFS", "CHANGED"],
        repairs.slice(0, 15).map((r) => [
          safe(r.id),
          safe(r.label).slice(0, 40),
          safe(r.status),
          String(r.openedAt ?? "").slice(0, 10),
          String(r.source?.length ?? 0),
          safe(r.changed ?? (r.closedAt ? "closed " + String(r.closedAt).slice(0, 10) : "-")).slice(0, 44),
        ]),
      ),
    );
  if (view.upkeepRuns?.length) lines.push("", "Recent upkeep runs:", table(["PROMOTE ID", "PASS", "STATUS", "COST", "TIME", "CHANGES"], view.upkeepRuns.slice(0, 15).map((r) => [safe(r.promoteId ?? "-"), safe(r.passId ?? ""), safe(r.status ?? ""), r.cost != null ? "$" + Number(r.cost).toFixed(4) : "-", String(r.at ?? "").slice(0, 16).replace("T", " "), safe(r.summary ?? "").slice(0, 50)])));
  lines.push("", view.pending.length ? "Waiting to review:" : "Nothing waiting to review.");
  if (view.pending.length) lines.push(table(["PATTERN", "KIND", "TIMES", "CHATS", "LAST"], view.pending.slice(0, 10).map((p) => [safe(p.key).slice(0, 48), p.kind, String(p.count), String(p.chats.length), p.last.slice(0, 10)])));
  lines.push("", view.open.length ? "Changes being watched:" : "No changes being watched.");
  if (view.open.length) lines.push(table(["ID", "TARGET", "VERDICT", "CHANGE"], view.open.map((c) => [c.id, safe(c.target).slice(0, 20), c.verdict + " (" + safe(c.reason) + ")", safe(c.change).slice(0, 60)])));
  if (view.learnedSkills?.length)
    lines.push(
      "",
      "Learned skills:",
      table(
        ["NAME", "STATUS", "TREND", "NEXT REVIEW", "WHEN TO USE"],
        view.learnedSkills.map((s) => [
          safe(s.name),
          safe(s.measure?.status ?? s.verdict ?? "legacy"),
          safe(s.trend?.summary ?? "-").slice(0, 32),
          s.nextReview ? String(s.nextReview).slice(0, 10) : "-",
          safe(s.description).slice(0, 50),
        ]),
      ),
    );
  if (view.recent.length) lines.push("", "Recently decided:", table(["ID", "TARGET", "VERDICT", "CHANGE"], view.recent.map((c) => [c.id, safe(c.target).slice(0, 20), c.verdict, safe(c.change).slice(0, 60)])));
  return lines.join("\n");
};

const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
function activeHoursPatch(options, current) {
  const hours = options["active-hours"]?.trim().toLowerCase(), days = options["active-days"]?.trim().toLowerCase();
  if (hours === undefined && days === undefined) return {};
  if (!current) throw usage("Update the computer running Botkins to set active hours.");
  const next = { ...current };
  if (hours === "off") next.enabled = false;
  else if (hours !== undefined) {
    const [from, to, ...rest] = hours.split("-");
    const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (rest.length || !clock.test(from) || !clock.test(to) || from === to) throw usage("--active-hours takes two different times, like 07:00-22:00, or off.");
    Object.assign(next, { enabled: true, from, to });
  }
  if (days === "all") delete next.days;
  else if (days !== undefined) {
    const selected = days.split(",").map(day => weekdays.indexOf(day.trim()));
    if (selected.includes(-1)) throw usage("--active-days takes a list like mon,wed,fri or all.");
    next.days = [...new Set(selected)].sort();
  }
  return { activeHours: next };
}

function checkTime(status) {
  const { paused, zone, nextAt } = status;
  const reason = { active_hours: "outside active hours", quiet_hours: "quiet hours", off: "turned off", busy: "check in progress" }[paused];
  if (!nextAt) return reason ? `Paused (${reason}).` : "No check scheduled.";
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(nextAt);
  return (reason ? "Paused until " : "Next check ") + when + " " + safe(zone) + (reason ? ` (${reason})` : "") + ".";
}

/** A bot's Proactive agent as `bots proactive` shows it. */
const proactiveText = (view) =>
  [
    named(view.name) + ": the Proactive agent is " + (view.enabled ? "on" : "off") + (view.enabled && !view.computerOn ? " but paused (the computer's switch is off: `botkins preferences set proactive.enabled on`)" : view.enabled && !view.setUp ? " but not set up yet (`botkins bots proactive " + shellWord(view.name) + " on` finishes its setup)" : "") + ".",
    "Looks out for: " + (view.people?.length ? view.people.map((person) => named(person.name) + (person.on ? "" : " (off)") + (person.notify ? "" : " (not notified)")).join(", ") : "nobody yet") + ".",
    "Checks for changes every " + view.every + " minutes. " + (view.sweepHours ? "Looks around its own sources every " + view.sweepHours + " hours." : "Never looks around its own sources.") + " Preferred alerts per day: " + view.maxPerDay + ".",
    ...(view.activeHours ? ["Active hours: " + (view.activeHours.enabled ? `${safe(view.activeHours.from)}-${safe(view.activeHours.to)} (${view.activeHours.days?.map(day => weekdays[day]).join(",") ?? "every day"})` : "off") + "."] : []),
    "Alerts go to " + (view.deliver === "feed" ? "each person's Feed" : "its chat with each person") + ". Watches: " + (view.watch.length ? view.watch.join(", ") : "nothing") + ".",
    ...(view.nextReviewAt ? ["Planned follow-up: " + new Date(view.nextReviewAt).toLocaleString()] : []),
    ...(view.learning?.rated ? ["Rated suggestions: " + view.learning.rated,
      ...view.learning.preferred.map((r) => "Preferred approach: " + safe(r)), ...view.learning.retired.map((r) => "Less helpful: " + safe(r))] : []),
    ...(view.instructions ? ["Rules: " + safe(view.instructions).replace(/\s+/g, " ").slice(0, 200)] : []),
    ...(view.pings !== undefined && view.enabled ? ["Alerts today: " + view.pings + "."] : []),
    ...(view.checkStatus ? [checkTime(view.checkStatus)] : []),
  ].join("\n");

const agentLine = (agent) => agent.added ? "a bot already" : agent.problem ? "can't be added" : "new";

/** What bringing in the agents shows: each one's own words, as they will steer the bot. */
function agentBlock(agents) {
  return agents.flatMap((agent) => [
    "  " + named(agent.name) + " (" + named(agent.role) + ")",
    "      from " + named(agent.providerName) + (agent.file ? ", the file " + JSON.stringify(safe(agent.file)) : ""),
    ...(agent.model ? ["      model: " + named(agent.model)] : []),
    ...(agent.missingModel ? ["      The agent names the model " + named(agent.missingModel) + ", which this account does not offer. The bot gets the default model."] : []),
    ...(agent.ownTools ? ["      The agent has its own tool settings. The bot does not take them over."] : []),
    "      Instructions (" + count(agent.instructions.length, "character") + "):",
    indent(agent.instructions, "        "),
  ]);
}

function bundleLines(bundle) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const lines = [];
  for (const skill of bundle?.skills ?? []) {
    lines.push("", "Skill for this bot: " + named(skill.name), "  " + named(skill.description), indent(skill.instructions, "  "));
  }
  for (const routine of bundle?.routines ?? []) {
    const { kind, time, days: selected } = routine.cadence;
    const when = kind === "weekly" ? selected.map(day => days[day]).join(", ") : kind === "weekdays" ? "Weekdays" : "Daily";
    lines.push("", "Paused routine: " + named(routine.name), "  " + when + " at " + safe(time) + " (host time)", indent(routine.instructions, "  "));
  }
  return lines;
}

async function readTemplate(context, ref) {
  try {
    return await call(context, "templates.get", ref);
  } catch (error) {
    if (!ref.includes("@")) throw error;
    return call(context, "templates.market", ref, 2);
  }
}

const cadenceWords = (cadence) => {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  if (cadence.kind === "custom") return "cron " + safe(cadence.cron);
  if (cadence.kind === "once") return safe(cadence.date) + " at " + safe(cadence.time);
  return (cadence.kind === "weekly" ? cadence.days.map((day) => days[day]).join(", ") : cadence.kind === "weekdays" ? "Weekdays" : "Daily") + " at " + safe(cadence.time);
};

/** What `bots import-file` shows before it makes the bot: the words that will steer it, and each script in full. */
const agentFileText = (found) =>
  [
    "This file makes a new bot. Its words steer the bot:",
    "",
    "  " + named(found.name) + (found.renamed ? " (a bot has the file's name, so this one gets a number)" : ""),
    "      Role: " + named(found.role),
    ...(found.summary ? ["      About: " + named(found.summary)] : []),
    ...(found.model ? ["      Model: " + named(found.model)] : []),
    ...(found.skills.length ? ["      Skills of its own: " + found.skills.map(named).join(", ")] : []),
    ...(found.profileFiles.length ? ["      Profile files: " + found.profileFiles.join(", ") + (found.userProfile ? " (USER.md describes the person who exported it)" : "")] : []),
    ...(found.memory ? ["      Memory: yes"] : []),
    ...(found.mcpServers.length ? ["      MCP servers it uses: " + found.mcpServers.map(named).join(", ")] : []),
    "      Projects: " + (found.projects.all ? "all" : found.projects.names.length ? found.projects.names.map(named).join(", ") : "none"),
    "      Instructions (" + count(found.instructions.length, "character") + "):",
    indent(found.instructions, "        "),
    ...found.routines.flatMap((routine) => ["", "Paused routine: " + named(routine.name), "  " + cadenceWords(routine.cadence), ...(routine.script ? ["  Script (runs on this computer, outside any sandbox):", indent(routine.script, "    ")] : [])]),
    ...unmappedLines(found.unmapped),
    ...(found.harnessDiffers ? ["", "It was made on a computer whose harness is " + named(found.harnessDiffers.file) + ". Here it is " + named(found.harnessDiffers.here) + "."] : []),
  ].join("\n");

const unmappedLines = (unmapped) => [
  ...(unmapped.mcpServers.length ? ["", "Not on this computer, so the bot goes without them: MCP servers " + unmapped.mcpServers.map(named).join(", ") + "."] : []),
  ...(unmapped.projects.length ? ["", "No project here has these names, so the bot isn't given them: " + unmapped.projects.map(named).join(", ") + "."] : []),
  ...(unmapped.catalogSkills.length ? ["", "Marketplace skills to install yourself (`botkins marketplace`): " + unmapped.catalogSkills.map(named).join(", ") + "."] : []),
];

const templateText = (template) =>
  [
    named(template.name) + "   " + template.id,
    "Role: " + named(template.role),
    ...(template.summary ? ["About: " + named(template.summary)] : []),
    "From: " + (template.source === "imported" ? "a file that was imported" + (template.from ? " (" + named(template.from) + ")" : "") : "a bot of this computer"),
    ...(template.instructions !== undefined ? ["", "Instructions:", indent(template.instructions, "  ")] : []),
    ...bundleLines(template.bundle),
  ].join("\n");

/** A marketplace template, as `templates show` and `templates use` show it. */
const marketText = (template) =>
  [
    named(template.name) + "   " + template.id,
    "Role: " + named(template.role),
    ...(template.summary ? ["About: " + named(template.summary)] : []),
    "From: " + named(template.marketplaceName) + (template.categoryName ? " · " + template.categoryName : "") + (template.version ? " · v" + named(template.version) : "") + (template.builtIn ? "" : " (someone else wrote these instructions: read them first)"),
    "",
    "Instructions:",
    indent(template.instructions, "  "),
    ...bundleLines(template.bundle),
  ].join("\n");

export const botsCommands = {
  bots: {
    summary: "List, add, change and remove bots",
    commands: {
      duplicate: {
        summary: "Make a copy of a bot",
        usage: "botkins bots duplicate <bot>",
        details: "The copy has the same role, instructions and model, and the name \"<name> copy\". It has no chats and no memory of its own yet.",
        async run(context) {
          context.print(await call(context, "bots.duplicate", one(context, "Name the bot (its name or id).")), (copy) => "Copied " + named(copy.from.name) + " as " + named(copy.name) + ". Change its name with `botkins bots edit " + botWord(copy.name) + " --name <text>`.");
        },
      },
      "reload-tools": {
        summary: "Reconnect a bot's tools in all its chats",
        usage: "botkins bots reload-tools <bot>",
        details: "Each of the bot's chats starts its harness afresh at its next turn, so it connects to Botkins' own tools and the bot's MCP servers again. Conversations and messages stay. A chat in a turn reloads when the turn ends. In one chat, type /reload-tools.",
        async run(context) {
          context.print(await call(context, "bots.reloadTools", one(context, "Name the bot (its name or id).")), (found) => "Reloaded the tools of " + named(found.name) + ". Each chat reconnects at its next reply.");
        },
      },
      order: {
        summary: "Show the order of the bots, or put some first",
        usage: "botkins bots order [<bot>…]",
        arguments: [{ name: "bot", required: false, many: true }],
        details: "With no bot, this lists the bots in their order. The bots that you name go first, in the order that you give them. The other bots follow in the order they have now. The first bot is the primary bot.",
        async run(context) {
          const list = context.args.length ? await call(context, "bots.order", context.args) : await call(context, "bots.list");
          context.print(list, (bots) => table(["#", "NAME", "ID"], bots.map((bot, index) => [index + 1, named(bot.name) + (index === 0 ? " (primary)" : ""), bot.id])));
        },
      },
      primary: {
        summary: "Make a bot the primary bot",
        usage: "botkins bots primary <bot>",
        details: "The primary bot is the first one. It is never hidden, and it cannot be hidden while it is the first.",
        async run(context) {
          context.print(await call(context, "bots.primary", one(context, "Name the bot (its name or id).")), (bot) => named(bot.name) + " is the primary bot now.");
        },
      },
      flags: {
        summary: "Show or change whether a bot is pinned, hidden, open to teamwork, and its section",
        usage: "botkins bots flags <bot> [--pin | --unpin] [--hide | --show] [--teamwork | --no-teamwork] [--section <section> | --no-section]",
        options: {
          pin: { type: "boolean", about: "Pin the bot in the list" },
          unpin: { type: "boolean", about: "Take the pin away" },
          hide: { type: "boolean", about: "Hide the bot from the list (the primary bot cannot be hidden)" },
          show: { type: "boolean", about: "Show a hidden bot again" },
          teamwork: { type: "boolean", about: "Other bots may ask this bot for help" },
          "no-teamwork": { type: "boolean", about: "Leave this bot out when bots ask each other for help" },
          section: { type: "string", value: "section", about: "Put the bot in this section, by its name or id (see `botkins bots sections list`)" },
          "no-section": { type: "boolean", about: "Take the bot out of its section" },
        },
        details: "With no option, this shows the flags. Only what you name changes.",
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          const o = context.options;
          const pair = (on, off, flags) => {
            if (o[on] && o[off]) throw usage("Give " + flags + ", not both.");
            return o[on] ? true : o[off] ? false : undefined;
          };
          const pinned = pair("pin", "unpin", "--pin or --unpin");
          const hidden = pair("hide", "show", "--hide or --show");
          const teamwork = pair("teamwork", "no-teamwork", "--teamwork or --no-teamwork");
          if (o.section !== undefined && o["no-section"]) throw usage("Give --section or --no-section, not both.");
          const patch = { ...(pinned !== undefined && { pinned }), ...(hidden !== undefined && { hidden }), ...(teamwork !== undefined && { teamwork }), ...(o.section !== undefined && { section: o.section }), ...(o["no-section"] && { section: null }) };
          context.print(Object.keys(patch).length ? await call(context, "bots.flags.set", ref, patch) : await call(context, "bots.flags", ref), placeText);
        },
      },
      proactive: {
        summary: "Show or change a bot's Proactive agent (experimental)",
        usage: "botkins bots proactive <bot> [on | off] [--add <person>] [--remove <person>] [--person <person>] [--alerts <on|off>] [--notify <on|off>] [--every <minutes>] [--look-around <hours>] [--active-hours <HH:MM-HH:MM|off>] [--active-days <list|all>] [--max-alerts <n>] [--deliver <chat|feed>] [--watch <runs,tasks,requests,context|none>] [--rules <text> | --rules-file <path>] [--reset] [--yes]",
        arguments: [{ name: "bot", required: true }, { name: "state", required: false }],
        options: {
          add: { type: "string", value: "person", about: "Look out for this person too: owner, or a team member's name or id (their role must see the bot)" },
          remove: { type: "string", value: "person", about: "Stop looking out for this person" },
          person: { type: "string", value: "person", about: "The person --alerts and --notify are for. Without it they are for the owner" },
          alerts: { type: "string", value: "on|off", about: "Turn that person's own check on or off" },
          notify: { type: "string", value: "on|off", about: "Whether that person is notified of an alert. Off still delivers it, quietly" },
          every: { type: "string", value: "minutes", about: "Minutes between its checks for changes: 15, 30, 60 or 120 (a check with nothing new uses no model)" },
          "look-around": { type: "string", value: "hours", about: "Hours between its looks around its own sources: 0 (never), 1, 2, 3, 6 or 12 (each look uses the model)" },
          "max-alerts": { type: "string", value: "n", about: "Preferred alerts per day per person: 3, 6, 10 or 20. The bot can send more when needed" },
          "active-hours": { type: "string", value: "HH:MM-HH:MM|off", about: "Only check in this window, e.g. 07:00-22:00, in the computer's Proactive time zone. Overnight windows are allowed" },
          "active-days": { type: "string", value: "list|all", about: "Opening days for active hours, e.g. mon,wed,fri or all" },
          deliver: { type: "string", value: "chat|feed", about: "Where alerts go: the bot's chat with the person, or their Feed" },
          watch: { type: "string", value: "list", about: "What Botkins watches for it: runs, tasks, requests, context, or none" },
          rules: { type: "string", value: "text", about: "Your own rules for what is worth telling you (up to 2000 characters)" },
          "rules-file": { type: "string", value: "path", about: "Read the rules from a file. \"-\" reads standard input" },
          reset: { type: "boolean", about: "Forget this bot's Proactive settings and routine" },
          ...YES,
        },
        details: "Each bot has its own Proactive agent: with no option this shows it. `on` finishes its setup and turns it on (for the owner, when it looks out for nobody yet); `off` turns the bot's agent off for everyone. The computer's switch is the preference `proactive.enabled` and pauses every bot's agent without forgetting its settings. Turning an agent on is shown first and needs your yes (--yes with no terminal), because the bot then wakes with nobody watching, reads what its tools reach and messages you. A bot looks out for several people: --add and --remove say who, and --alerts and --notify set one person's own check and whether they are notified (an alert goes only to the person it is about). Botkins keeps one routine for each person, named \"<bot> looks out for <person>\" in `botkins routines list`; `botkins routines run` on it checks now. `botkins bots alert` acts on an alert. Only what you name changes.",
        async run(context) {
          const [ref, word, ...extra] = context.args;
          if (ref === undefined || extra.length) throw usage("Name the bot (its name or id), and on or off to turn its agent on or off.");
          const o = context.options;
          if (word !== undefined && !["on", "off"].includes(word.toLowerCase())) throw usage("Say on or off, or leave it out.");
          if (o.rules !== undefined && o["rules-file"] !== undefined) throw usage("Give --rules or --rules-file, not both.");
          const number = (flag, what) => {
            if (o[flag] === undefined) return {};
            if (!/^\d{1,4}$/.test(o[flag].trim())) throw usage("--" + flag + " takes a number of " + what + ".");
            return { [flag]: Number(o[flag]) };
          };
          const given = { ...number("every", "minutes"), ...number("look-around", "hours"), ...number("max-alerts", "alerts") };
          const onOff = (flag) => {
            if (o[flag] === undefined) return undefined;
            const said = o[flag].trim().toLowerCase();
            if (!["on", "off"].includes(said)) throw usage("--" + flag + " takes on or off.");
            return said === "on";
          };
          const alerts = onOff("alerts");
          const notify = onOff("notify");
          if (o.person !== undefined && alerts === undefined && notify === undefined) throw usage("Give --alerts or --notify with --person.");
          const people = {
            ...(o.add !== undefined && { [o.add]: { on: true } }),
            ...(o.remove !== undefined && { [o.remove]: null }),
            ...((alerts !== undefined || notify !== undefined) && { [o.person ?? "owner"]: { ...(alerts !== undefined && { on: alerts }), ...(notify !== undefined && { notify }) } }),
          };
          const before = await call(context, "bots.proactive", ref);
          const turningOn = word !== undefined && word.toLowerCase() === "on";
          // `on` stands for the setup steps of the app: the bot is set up, and looks out for the owner when it looks out for nobody.
          if (turningOn && !before.people.length && !Object.keys(people).length) people.owner = { on: true };
          const patch = {
            ...(word !== undefined && { enabled: turningOn }),
            ...(turningOn && !before.setUp && { setUp: true }),
            ...(Object.keys(people).length && { people }),
            ...(given.every !== undefined && { every: given.every }),
            ...(given["look-around"] !== undefined && { sweepHours: given["look-around"] }),
            ...(given["max-alerts"] !== undefined && { maxPerDay: given["max-alerts"] }),
            ...activeHoursPatch(o, before.activeHours),
            ...(o.deliver !== undefined && { deliver: o.deliver.trim().toLowerCase() }),
            ...(o.watch !== undefined && { watch: o.watch.trim().toLowerCase() === "none" ? [] : o.watch.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean) }),
            ...(o.rules !== undefined && { instructions: o.rules }),
            ...(o["rules-file"] !== undefined && { instructions: (await textFrom(context, o["rules-file"], "file")).replace(/\r?\n$/, "") }),
          };
          stdinMeansYes(context, o["rules-file"]);
          if (o.reset && Object.keys(patch).length) throw usage("Give --reset alone, or the settings to change.");
          let agreed = false;
          if ((patch.enabled === true && !before.enabled) || patch.setUp === true) {
            show(context, "Turning on a bot's Proactive agent lets " + named(before.name) + " wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model.");
            if (!(await confirm(context, "Turn on the Proactive agent for " + named(before.name) + "?"))) return EXIT.failed;
            agreed = true;
          }
          const shown = o.reset ? await call(context, "bots.proactive.set", ref, null) : Object.keys(patch).length ? await call(context, "bots.proactive.set", ref, patch, ...(agreed ? [{ agreed: true }] : [])) : before;
          context.print(shown, (view) => proactiveText(view));
        },
      },
      alert: {
        summary: "List recent recommendations. Choose a reply or snooze the topic for a day.",
        usage: "botkins bots alert <bot> [<alert> <take | alternative | later>]",
        arguments: [{ name: "bot", required: true }, { name: "alert", required: false }, { name: "action", required: false }],
        details: "With only the bot, this lists recent alerts with their IDs and available actions. `take` starts the first action. `alternative` starts the second if one is listed. Both open a new private chat. Tools still ask for approval as usual. `later` holds the topic back for a day. Each alert is acted on once. These are the owner's alerts: a team member acts on theirs in the app.",
        async run(context) {
          const [ref, alert, action, ...extra] = context.args;
          if (ref === undefined || extra.length || (alert !== undefined && action === undefined)) throw usage("Name the bot. To act on an alert, give its id and take, alternative or later.");
          if (alert === undefined) {
            const view = await call(context, "bots.proactive", ref);
            return void context.print(view.alerts, (list) => list.length ? table(["ALERT", "SENT", "TAKE", "ALTERNATIVE", "CHOSEN"], list.map((entry) => [
              entry.runId, new Date(entry.at).toLocaleString(), entry.offer ? safe(entry.offer) : "-", entry.alternative ? safe(entry.alternative) : "-",
              entry.selected ?? entry.chosen ?? "-",
            ])) : named(view.name) + " has sent you no alert lately.");
          }
          const chosen = action.toLowerCase();
          if (!["take", "alternative", "later"].includes(chosen)) throw usage("Say take, alternative or later.");
          context.print(await call(context, "bots.proactive.act", ref, alert, chosen), (done) => (chosen !== "later" ? named(done.name) + " is taking care of it in chat " + done.chatId + ". Its tools ask for approval as usual." : named(done.name) + " will hold this topic for a day."));
        },
      },
      memory: {
        summary: "Show, search, explain, preview imports for, or replace a bot's memory",
        usage: "botkins bots memory <bot> [--file <path> | --clear | --history | --search <query> | --explain <id-or-query> | --forget <entry-id> | --undo <entry-id> | --share <default|on|off> | --import-summary <path> | --import-zip <path> | --import-connectors | --import-cancel <id>] [--kind <kind>] [--provider <auto|chatgpt|claude|gemini>] [--yes]",
        options: {
          file: { type: "string", value: "path", about: "Replace MEMORY.md with the text of this file. \"-\" reads standard input" },
          clear: { type: "boolean", about: "Clear MEMORY.md" },
          history: { type: "boolean", about: "Show tiered memory history (bank, daily logs, and recent forgotten entries)" },
          search: { type: "string", value: "query", about: "Search tiered memory entries for this bot" },
          explain: { type: "string", value: "id-or-query", about: "Explain provenance and supersede history for an entry id or query" },
          kind: { type: "string", value: "kind", about: "Filter --history or --search by kind (world, experience, opinion, rule, reflection, episode, person)" },
          forget: { type: "string", value: "entry-id", about: "Forget a bank memory entry (30-day undo tombstone)" },
          undo: { type: "string", value: "entry-id", about: "Restore a forgotten bank memory entry within 30 days" },
          share: { type: "string", value: "default|on|off", about: "Set this bot's memory sharing override (default, on, or off)" },
          "import-summary": { type: "string", value: "path", about: "Read-only preview of candidate memories from a Markdown summary file (\"-\" for stdin)" },
          "import-zip": { type: "string", value: "path", about: "Read-only preview of candidate memories from a ChatGPT, Claude, or Gemini export ZIP" },
          "import-connectors": { type: "boolean", about: "Show mail and calendar connectors available for 30-day import scan in the app" },
          "import-cancel": { type: "string", value: "id", about: "Cancel an in-flight memory import preview or staged upload" },
          provider: { type: "string", value: "auto|chatgpt|claude|gemini", about: "Export provider override for --import-zip (default: auto)" },
          ...YES,
        },
        details: "With no option, this prints MEMORY.md (--json gives the text as it is). Use --history, --search, or --explain to inspect tiered bank and daily entries with sources. --forget marks a bank entry forgotten (restorable with --undo for 30 days). --import-summary and --import-zip run read-only previews and discard the preview session; saving imported memories and running the 30-day mail/calendar scan require direct owner confirmation in the Botkins desktop or phone app (Bot > Memory > Import).",
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          const o = context.options;
          const modes = [
            o.file !== undefined,
            Boolean(o.clear),
            Boolean(o.history),
            o.search !== undefined,
            o.explain !== undefined,
            o.forget !== undefined,
            o.undo !== undefined,
            o.share !== undefined,
            o["import-summary"] !== undefined,
            o["import-zip"] !== undefined,
            Boolean(o["import-connectors"]),
            o["import-cancel"] !== undefined,
          ].filter(Boolean).length;
          if (modes > 1) throw usage("Give only one memory action at a time.");
          if (o["import-cancel"] !== undefined) {
            const targetId = String(o["import-cancel"]).trim();
            if (!targetId) throw usage("Give the import or operation id to cancel.");
            const done = await call(context, "bots.memory.import.cancel", ref, targetId);
            return void context.print(done, (d) => `Cancelled import ${safe(d.targetId)} for ${named(d.name)}.`);
          }
          if (o["import-connectors"]) {
            const status = await call(context, "bots.memory.import.connectors", ref);
            return void context.print(status, (s) => {
              const names = [...(s.mail ?? []), ...(s.calendar ?? [])];
              const modelNote = s.modelLabel ? ` Extraction model: ${safe(s.modelLabel)}.` : "";
              if (!s.available) {
                return `No mail or calendar connectors are enabled for ${named(s.name)}.${modelNote}`;
              }
              return `Available for 30-day scan on ${named(s.name)}: ${names.map((n) => safe(n)).join(", ")}.${modelNote} Run and review the scan in the Botkins desktop or phone app (Bot > Memory > Import).`;
            });
          }
          if (o["import-summary"] !== undefined || o["import-zip"] !== undefined) {
            if (o.yes) {
              throw usage("CLI memory import is preview-only. Review and save imported memories in the Botkins desktop or phone app (Bot > Memory > Import).");
            }
            const parseInput =
              o["import-summary"] !== undefined
                ? { mode: "summary", text: await textFrom(context, o["import-summary"], "summary"), background: true }
                : (() => {
                    const prov = o.provider ? String(o.provider).trim().toLowerCase() : "auto";
                    if (!["auto", "chatgpt", "claude", "gemini"].includes(prov)) {
                      throw usage("Choose auto, chatgpt, claude, or gemini for --provider.");
                    }
                    return { mode: "zip", path: String(o["import-zip"]), provider: prov, background: true };
                  })();
            let parsed = await call(context, "bots.memory.import.parse", ref, parseInput);
            if (parsed?.pending && parsed.operationId) {
              const opId = parsed.operationId;
              for (;;) {
                const st = await call(context, "bots.memory.import.status", ref, opId);
                if (st.status === "ready" && st.result) {
                  parsed = { id: st.id, name: st.name, ...st.result };
                  break;
                }
                if (st.status === "error") throw new CliError(st.error || "Import preview failed.", EXIT.failed);
                if (st.status === "cancelled" || st.status === "missing") {
                  throw new CliError("Import preview was cancelled.", EXIT.failed);
                }
                await new Promise((r) => setTimeout(r, 250));
              }
            }
            // Preview-only over CLI: discard temporary session immediately so nothing lingers or can be confirmed via socket.
            if (parsed?.importId) {
              await call(context, "bots.memory.import.cancel", ref, parsed.importId).catch(() => {});
            }
            const candidates = parsed.candidates ?? [];
            const formatCandidatePreview = (p) => {
              if (!candidates.length) {
                return p.emptyReason || "No new candidate memories found for " + named(p.name) + ".";
              }
              const lines = [
                `Preview for ${named(p.name)} (provider: ${safe(p.provider)}, read-only preview, nothing saved)`,
                "",
              ];
              for (const c of candidates) {
                const src = c.source?.file ? `${c.source.provider}:${c.source.file}${c.source.line ? ":" + c.source.line : ""}` : c.source?.provider || "";
                lines.push(`[${safe(c.id)}] (${safe(c.group)} / ${safe(c.kind)}) [${safe(src)}]`);
                lines.push(`  Text: ${safe(c.text)}`);
                if (c.person) {
                  const meta = [
                    `name=${safe(c.person.name)}`,
                    ...(c.person.relation ? [`relation=${safe(c.person.relation)}`] : []),
                    ...(c.person.aliases?.length ? [`aliases=${c.person.aliases.map((a) => safe(a)).join(", ")}`] : []),
                  ];
                  lines.push(`  Person: ${meta.join(" | ")}`);
                }
              }
              lines.push("");
              lines.push("To review and save imported memories, open Bot > Memory > Import in the Botkins desktop or phone app.");
              return lines.join("\n");
            };
            return void context.print(parsed, formatCandidatePreview);
          }
          if (o.history) {
            const res = await call(context, "bots.memory.history", ref, { ...(o.kind && { kind: o.kind }) });
            const srcLabel = (s) => (s?.chatTitle ? `chat: ${s.chatTitle}` : (s?.note ?? s?.type ?? ""));
            return void context.print(res, (h) =>
              h.entries.length
                ? table(
                    ["ID", "KIND", "STATUS", "CONF", "SOURCE", "TEXT"],
                    h.entries.map((e) => [safe(e.id), safe(e.kind), safe(e.status), e.confidence != null ? Number(e.confidence).toFixed(2) : "-", safe(srcLabel(e.source)).slice(0, 32), safe(e.text).slice(0, 64)]),
                  )
                : named(h.name) + " has no memory history yet.",
            );
          }
          if (o.search !== undefined) {
            const res = await call(context, "bots.memory.search", ref, { query: o.search, ...(o.kind && { kind: o.kind }) });
            const srcLabel = (s) => (s?.chatTitle ? `chat: ${s.chatTitle}` : (s?.note ?? s?.type ?? ""));
            return void context.print(res, (r) =>
              r.entries.length
                ? table(
                    ["ID", "STORE", "KIND", "CONF", "SOURCE", "TEXT"],
                    r.entries.map((e) => [safe(e.id), safe(e.store), safe(e.kind), e.confidence != null ? Number(e.confidence).toFixed(2) : "-", safe(srcLabel(e.source)).slice(0, 32), safe(e.text).slice(0, 64)]),
                  )
                : "No memories matched for " + named(r.name) + ".",
            );
          }
          if (o.explain !== undefined) {
            const target = String(o.explain).trim();
            const opts = /^(mem|day|ppl)_/.test(target) ? { id: target } : { query: target };
            const res = await call(context, "bots.memory.explain", ref, opts);
            const srcLabel = (s) => (s?.chatTitle ? `chat: ${s.chatTitle}` : (s?.note ?? s?.type ?? "unknown"));
            return void context.print(res, (r) => {
              if (!r.entries.length) return "No matching memory to explain for " + named(r.name) + ".";
              return r.entries
                .map((e) => {
                  const lines = [
                    `${safe(e.id)} [${safe(e.kind)}, ${safe(e.status)}, conf=${Number(e.confidence ?? 0).toFixed(2)}]: ${safe(e.text)}`,
                    `  Source: ${safe(srcLabel(e.source))}`,
                  ];
                  if (e.chain?.length > 1) {
                    lines.push("  History chain:");
                    for (const step of e.chain) {
                      lines.push(`    - ${safe(step.id)}: ${safe(step.text)} (${safe(srcLabel(step.source))})`);
                    }
                  }
                  return lines.join("\n");
                })
                .join("\n\n");
            });
          }
          if (o.forget !== undefined) {
            const entryId = String(o.forget).trim();
            if (!(await confirm(context, "Forget memory entry " + safe(entryId) + " (restorable for 30 days)?"))) return EXIT.failed;
            const res = await call(context, "bots.memory.forget", ref, entryId);
            return void context.print(res, (done) => "Forgotten " + safe(done.id) + " for " + named(done.name) + " (restorable for 30 days).");
          }
          if (o.undo !== undefined) {
            const entryId = String(o.undo).trim();
            const res = await call(context, "bots.memory.undoForget", ref, entryId);
            return void context.print(res, (done) => "Restored " + safe(done.entryId) + " for " + named(done.name) + ".");
          }
          if (o.share !== undefined) {
            const val = String(o.share).trim().toLowerCase();
            if (!["default", "on", "off"].includes(val)) throw usage("Choose default, on, or off for --share.");
            const res = await call(context, "bots.memory.share", ref, val === "default" ? null : val);
            return void context.print(res, (done) => "Memory sharing for " + named(done.name) + ": " + (done.continuityShare ?? "host default") + ".");
          }
          const before = await call(context, "bots.memory", ref);
          if (o.file === undefined && !o.clear) return void context.print(before, (memory) => (memory.text.trim() ? safeLines(memory.text.replace(/\n+$/, "")) : named(memory.name) + " has no memory yet."));
          stdinMeansYes(context, o.file);
          const text = o.clear ? "" : await textFrom(context, o.file, "file");
          // A memory with nothing in it loses nothing; one with text is replaced for good.
          if (before.characters && !(await confirm(context, "Replace the memory of " + named(before.name) + " (" + count(before.characters, "character") + ") with " + (text.trim() ? count(text.trim().length, "character") : "nothing") + "?"))) return EXIT.failed;
          context.print(await call(context, "bots.memory.set", ref, text), (done) => (done.characters ? "Saved the memory of " + named(done.name) + " (" + count(done.characters, "character") + ")." : "The memory of " + named(done.name) + " is clear."));
        },
      },
      profile: {
        summary: "Show a bot's profile files, or replace one from a file",
        usage: "botkins bots profile <bot> [<file>] [--file <path>] [--yes]",
        options: {
          file: { type: "string", value: "path", about: "Replace the profile file with the text of this file. \"-\" reads standard input" },
          ...YES,
        },
        details: "A bot's profile files are AGENTS.md, USER.md, IDENTITY.md, PERSONALITY.md, TOOLS.md and PROACTIVE_PREFERENCES.md. With only the bot, this lists them; with a file's name, it prints that file (--json gives the text as it is). --file replaces it and asks first when it has text. With no terminal, or with the text on standard input, it needs --yes.",
        async run(context) {
          if (!context.args.length || context.args.length > 2) throw usage("Name the bot (its name or id), and a profile file to show or replace.");
          const [ref, name] = context.args;
          const o = context.options;
          const view = await call(context, "bots.profile", ref);
          if (name === undefined) {
            if (o.file !== undefined) throw usage("Name the profile file to replace.");
            return void context.print(view, (v) => table(["FILE", "CHARACTERS", "FOR"], v.files.map((f) => [f.file, f.error ? "can't be read" : String(f.text.length), safe(f.purpose)])));
          }
          const held = view.files.find((f) => f.file.toLowerCase() === name.toLowerCase());
          if (!held) throw usage("Choose a profile file: " + view.files.map((f) => f.file).join(", ") + ".");
          if (held.error) throw new CliError(held.error);
          if (o.file === undefined) return void context.print({ id: view.id, name: view.name, file: held.file, text: held.text }, (f) => (f.text.trim() ? safeLines(f.text.replace(/\n+$/, "")) : named(f.name) + " has no " + f.file + " yet."));
          stdinMeansYes(context, o.file);
          const text = await textFrom(context, o.file, "file");
          if (held.text.trim() && !(await confirm(context, "Replace " + held.file + " of " + named(view.name) + " (" + count(held.text.length, "character") + ") with " + count(text.length, "character") + "?"))) return EXIT.failed;
          context.print(await call(context, "bots.profile.set", ref, held.file, held.text, text), (done) => "Saved " + done.file + " of " + named(done.name) + " (" + count(done.characters, "character") + ").");
        },
      },
      traces: {
        summary: "Show a bot's proactive checks and skipped wakes, or one trace by run or card",
        usage: "botkins bots traces <bot> [--run <runId>] [--card <cardId>] [--topic <text>] [--since <iso>] [--until <iso>] [--limit <1-50>]",
        options: {
          run: { type: "string", value: "id", about: "Look up a run or a skipped wake by run or trace id" },
          card: { type: "string", value: "id", about: "Filter by delivered card id" },
          topic: { type: "string", value: "text", about: "Filter by topic word or phrase" },
          since: { type: "string", value: "iso", about: "Only traces at or after this ISO time" },
          until: { type: "string", value: "iso", about: "Only traces at or before this ISO time" },
          limit: { type: "string", value: "n", about: "Maximum traces to return (1 to 50)" },
        },
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          const o = context.options;
          if (o.run && !o.card && !o.topic && !o.since && !o.until && !o.limit) {
            const trace = await call(context, "bots.trace", ref, o.run);
            context.print(trace, (entry) => entry ? [
              entry.id + "  " + (entry.observedAt ?? entry.createdAt ?? "") + "  " + entry.outcome + "  (" + entry.wakeReason + ")",
              entry.topic ? "Topic: " + safe(entry.topic) : null,
              "Sources: " + (entry.sources?.length ? entry.sources.map((s) => safe(s.tool)).join(", ") : "none"),
              "Candidates: " + (entry.candidates?.length ?? 0),
              entry.delivery?.to ? "Delivered to: " + safe(entry.delivery.to) : null,
              entry.filters?.length ? "Filters: " + entry.filters.map((f) => f.name + "=" + f.result + (f.reason ? "(" + safe(f.reason) + ")" : "") + (f.detailCode ? ": " + safe(f.detailCode) : "")).join(", ") : null,
              ...(entry.candidates ?? []).map(c => [safe(c.status), c.detailCode && safe(c.detailCode), c.title && safe(c.title), c.body && safe(c.body)].filter(Boolean).join(": ")),
            ].filter(Boolean).join("\n") : "No proactive trace found for that run.");
            return;
          }
          const query = {};
          if (o.run) query.runId = o.run;
          if (o.card) query.cardId = o.card;
          if (o.topic) query.topic = o.topic;
          if (o.since) query.since = o.since;
          if (o.until) query.until = o.until;
          if (o.limit !== undefined) {
            const n = Number(String(o.limit).trim());
            if (!Number.isInteger(n) || n < 1 || n > 50) throw usage("--limit must be a whole number from 1 to 50.");
            query.limit = n;
          }
          const result = await call(context, "bots.traces", ref, query);
          context.print(result, (data) => (data.traces?.length
            ? table(
                ["TIME", "OUTCOME", "WAKE", "SOURCES", "FILTERS", "DELIVERY", "RUN OR TRACE"],
                data.traces.map((entry) => [
                  entry.observedAt ?? entry.createdAt ?? "",
                  entry.outcome,
                  entry.wakeReason,
                  (entry.sources ?? []).map((s) => safe(s.tool)).join(", ") || "-",
                  (entry.filters ?? []).map((f) => f.name + ":" + f.result + (f.detailCode ? ":" + safe(f.detailCode) : "")).join(", ") || "-",
                  entry.delivery?.to || "-",
                  entry.runId || entry.id,
                ]),
              )
            : "No matching proactive traces."));
        },
      },
      "voice-context": {
        summary: "Show or rebuild a bot's compiled voice context digest",
        usage: "botkins bots voice-context <bot> [--rebuild]",
        options: {
          rebuild: { type: "boolean", about: "Rebuild the voice context digest now from the bot's sources" },
        },
        details: "Shows the short compiled brief the bot uses in live voice calls, or rebuilds it from IDENTITY.md, USER.md, MEMORY.md, PROACTIVE_PREFERENCES.md and any continuity files.",
        async run(context) {
          if (context.args.length !== 1) throw usage("Name the bot (its name or id).");
          const [ref] = context.args;
          const result = await call(context, context.options.rebuild ? "bots.voiceContext.rebuild" : "bots.voiceContext", ref);
          context.print(result, (v) => (v.body ? safeLines(v.body) : named(v.name) + " has no compiled voice digest yet."));
        },
      },
      learning: {
        summary: "Show what a bot learned from your corrections and its failures, or turn it on or off",
        usage: "botkins bots learning <bot> [--on | --off] [--feed <on|off>] [--max-changes <1-10|default>] [--upkeep <on|off>] [--pass <id=on|off>]... [--runs] [--undo <promoteId>] [--history] [--undo-change <changeId>] [--stop] [--keep-skill <name>] [--retire-skill <name>] [--restore-skill <name>] [--forget-skill <name>] [--reset] [--yes]",
        options: {
          on: { type: "boolean", about: "Turn the bot's self-improvement on" },
          off: { type: "boolean", about: "Turn it off: nothing is recorded and no review runs" },
          feed: { type: "string", value: "on|off", about: "Post one Feed item when a review changes something" },
          "max-changes": { type: "string", value: "n", about: "Changes one review may make: 1 to 10, or default (the computer's, else 3)" },
          upkeep: { type: "string", value: "on|off", about: "Turn background memory and learning upkeep passes on or off for this bot" },
          pass: { type: "string", multiple: true, value: "id=on|off", about: "Turn one background upkeep pass on or off for this bot (repeat for more)" },
          runs: { type: "boolean", about: "List recent background upkeep runs for this bot" },
          undo: { type: "string", value: "promoteId", about: "Undo one promoted background upkeep run" },
          history: { type: "boolean", about: "List what the bot learned, why, and whether Undo can take it back" },
          "undo-change": { type: "string", value: "changeId", about: "Take back one learned change; later edits stay, and a change edited since is left as it is" },
          stop: { type: "boolean", about: "Stop the background upkeep pass currently running for this bot" },
          "keep-skill": { type: "string", value: "name", about: "Mark one learned skill as kept" },
          "retire-skill": { type: "string", value: "name", about: "Retire one learned skill (moved aside, restorable)" },
          "restore-skill": { type: "string", value: "name", about: "Restore one retired learned skill to trial" },
          "forget-skill": { type: "string", value: "name", about: "Remove one skill the bot learned" },
          reset: { type: "boolean", about: "Forget every signal, change and count it kept" },
          ...YES,
        },
        details: "Each bot notes the times you correct it, state a rule, or one of its tools fails, with no model. When a pattern comes back (3 times in 2 chats within 30 days), when you state a rule outright, or when an earlier change can be judged, it reviews itself quietly and changes only its own memory, USER.md, AGENTS.md and its own learned skills (a shared skill's name makes a private version for this bot only), at most --max-changes changes at a time (3 unless the bot or the preference `selfImprovementMaxChanges` says otherwise), each with how to undo it. Background upkeep runs registered passes during quiet moments and overnight (`botkins preferences set upkeep on|off` is the computer switch), including the daily `skills-review` pass that evaluates trial skills when their review window closes. Anything other bots read comes to you as an Idea. --history lists each learned change with its reason; --undo-change takes one back without touching later edits. --undo, --undo-change, --retire-skill, --forget-skill and --reset ask first (--yes with no terminal).",
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          const o = context.options;
          if (o.on && o.off) throw usage("Give --on or --off, not both.");
          if (o.feed !== undefined && !["on", "off"].includes(o.feed)) throw usage("--feed is on or off.");
          if (o.upkeep !== undefined && !["on", "off"].includes(o.upkeep)) throw usage("--upkeep is on or off.");
          const skillFlags = ["keep-skill", "retire-skill", "restore-skill", "forget-skill"].filter((k) => o[k] !== undefined);
          if (skillFlags.length > 1) throw usage("Give only one of --keep-skill, --retire-skill, --restore-skill or --forget-skill at a time.");
          if (o.undo !== undefined) {
            const id = String(o.undo).trim();
            if (!id) throw usage("Give the promoteId of the upkeep run to undo.");
            const view = await call(context, "bots.upkeep", ref);
            if (!(view.runs ?? []).some((r) => r.promoteId === id)) {
              throw usage("No upkeep run " + safe(id) + " was found for " + named(view.name ?? ref) + ".");
            }
            if (!(await confirm(context, "Undo upkeep run " + safe(id) + "?"))) return EXIT.failed;
            const res = await call(context, "bots.upkeep.undo", id);
            return void context.print(res, (r) => (r.ok ? "Undid upkeep run " + safe(r.promoteId ?? id) + "." : "Could not undo " + safe(id) + ": " + safe(r.reason ?? "unknown error") + "."));
          }
          if (o["undo-change"] !== undefined) {
            const id = String(o["undo-change"]).trim();
            const before = await call(context, "bots.learning", ref);
            const entry = (before.history ?? []).find((h) => h.id === id);
            if (!before.history) throw usage("Learning history isn't available on this computer yet.");
            if (!entry) throw usage("No learned change " + safe(id) + " was found for " + named(before.name ?? ref) + ". See --history.");
            if (!(await confirm(context, "Undo “" + safe(entry.change).slice(0, 80) + "” for " + named(before.name) + "? Only what was learned is taken back."))) return EXIT.failed;
            const view = await call(context, "bots.learning.set", ref, { undo: id });
            return void context.print(view, (v) => ((v.history ?? []).find((h) => h.id === id)?.status === "reverted" ? "Undid " + safe(id) + "." : learningText(v)));
          }
          if (o.history) {
            const view = await call(context, "bots.learning", ref);
            if (!view.history) throw usage("Learning history isn't available on this computer yet.");
            return void context.print(view, (v) =>
              v.history?.length
                ? table(["CHANGE ID", "WHEN", "STATUS", "UNDO", "CHANGE", "WHY"], v.history.map((h) => [safe(h.id), String(h.at ?? "").slice(0, 16).replace("T", " "), safe(h.status), h.canUndo ? "yes" : "-", safe(h.change).slice(0, 50), safe(h.why ?? "").slice(0, 50)]))
                : "Nothing learned yet.",
            );
          }
          if (o.stop) {
            const res = await call(context, "bots.upkeep.stop", ref);
            return void context.print(res, (r) => (r.stopped?.length ? "Stopped the active upkeep pass for " + named(r.name ?? ref) + "." : "No background upkeep pass is currently running for " + named(r.name ?? ref) + "."));
          }
          if (o.runs) {
            const view = await call(context, "bots.upkeep", ref);
            return void context.print(view, (v) =>
              v.runs?.length
                ? table(["PROMOTE ID", "PASS", "STATUS", "COST", "TIME", "CHANGES"], v.runs.map((r) => [safe(r.promoteId ?? "-"), safe(r.passId ?? ""), safe(r.status ?? ""), r.cost != null ? "$" + Number(r.cost).toFixed(4) : "-", String(r.at ?? "").slice(0, 16).replace("T", " "), safe(r.summary ?? "").slice(0, 60)]))
                : "No background upkeep runs yet.",
            );
          }
          const max = o["max-changes"];
          if (max !== undefined && max !== "default" && !/^(?:[1-9]|10)$/.test(String(max).trim())) throw usage("--max-changes is a whole number from 1 to 10, or default.");
          let passes;
          if (o.pass?.length) {
            passes = {};
            for (const item of o.pass) {
              const match = /^([a-z0-9._-]+)=(on|off)$/i.exec(String(item).trim());
              if (!match) throw usage("--pass expects <id>=on or <id>=off.");
              passes[match[1]] = match[2].toLowerCase() === "on";
            }
          }
          const patch = {
            ...(max !== undefined && { maxChanges: max === "default" ? null : Number(String(max).trim()) }),
            ...(o.on && { on: true }),
            ...(o.off && { on: false }),
            ...(o.feed !== undefined && { report: o.feed === "on" }),
            ...(o.upkeep !== undefined && { upkeep: o.upkeep === "on" }),
            ...(passes && { passes }),
          };
          if (o["keep-skill"] !== undefined) {
            const before = await call(context, "bots.learning", ref);
            const skill = before.learnedSkills.find((s) => s.name === o["keep-skill"]);
            if (!skill) throw usage(named(before.name) + " has no learned skill named " + safe(String(o["keep-skill"])) + ".");
            patch.keepSkill = skill.name;
          }
          if (o["retire-skill"] !== undefined) {
            const before = await call(context, "bots.learning", ref);
            const skill = before.learnedSkills.find((s) => s.name === o["retire-skill"]);
            if (!skill) throw usage(named(before.name) + " has no learned skill named " + safe(String(o["retire-skill"])) + ".");
            if (!(await confirm(context, "Retire the skill " + safe(skill.name) + " for " + named(before.name) + "? It stops loading in sessions and stays restorable."))) return EXIT.failed;
            patch.retireSkill = skill.name;
          }
          if (o["restore-skill"] !== undefined) {
            const before = await call(context, "bots.learning", ref);
            const skill = before.learnedSkills.find((s) => s.name === o["restore-skill"]);
            if (!skill) throw usage(named(before.name) + " has no learned skill named " + safe(String(o["restore-skill"])) + ".");
            patch.restoreSkill = skill.name;
          }
          if (o["forget-skill"] !== undefined) {
            const before = await call(context, "bots.learning", ref);
            const skill = before.learnedSkills.find((s) => s.name === o["forget-skill"]);
            if (!skill) throw usage(named(before.name) + " has no learned skill named " + safe(String(o["forget-skill"])) + ".");
            if (!(await confirm(context, "Remove the skill " + safe(skill.name) + " that " + named(before.name) + " learned? Its other skills stay."))) return EXIT.failed;
            patch.forgetSkill = skill.name;
          }
          if (o.reset) {
            const before = await call(context, "bots.learning", ref);
            if (!(await confirm(context, "Forget everything " + named(before.name) + " noted for self-improvement (" + count(before.pending.length, "pattern") + " waiting, " + count(before.open.length, "change") + " being watched)? Its memory and profile stay as they are."))) return EXIT.failed;
            patch.reset = true;
          }
          const view = Object.keys(patch).length ? await call(context, "bots.learning.set", ref, patch) : await call(context, "bots.learning", ref);
          context.print(view, learningText);
        },
      },
      sections: {
        summary: "List, add, rename and remove the sections that group the bots",
        commands: {
          list: {
            summary: "List the sections and the bots in each",
            usage: "botkins bots sections list",
            async run(context) {
              context.print(await call(context, "bots.sections"), (list) => (list.length ? table(["NAME", "BOTS", "ID"], list.map((entry) => [named(entry.name), entry.bots.map((bot) => named(bot.name)).join(", "), entry.id])) : "No sections yet. Add one with `botkins bots sections add <name>`."));
            },
          },
          add: {
            summary: "Add a section",
            usage: "botkins bots sections add <name>",
            async run(context) {
              context.print(await call(context, "bots.sections.add", one(context, "Give the section a name.")), (made) => "Added the section " + named(made.name) + ". Put a bot in it with `botkins bots flags <bot> --section " + shellWord(made.name, "<the section>") + "`.");
            },
          },
          rename: {
            summary: "Rename a section",
            usage: "botkins bots sections rename <section> <name>",
            async run(context) {
              if (context.args.length !== 2) throw usage("Name the section (its name or id), then its new name.");
              context.print(await call(context, "bots.sections.rename", context.args[0], context.args[1]), (done) => "Renamed it to " + named(done.name) + ".");
            },
          },
          move: {
            summary: "Move a section to a place on Home (1 is the top)",
            usage: "botkins bots sections move <section> <place>",
            async run(context) {
              if (context.args.length !== 2) throw usage("Name the section (its name or id), then its place (1 is the top).");
              context.print(await call(context, "bots.sections.move", context.args[0], context.args[1]), (list) => list.map((entry, at) => at + 1 + ". " + named(entry.name)).join("\n"));
            },
          },
          remove: {
            summary: "Remove a section. Its bots stay, in no section",
            usage: "botkins bots sections remove <section> [--yes]",
            details: "Give the whole name, or the id. The start of a name is not enough for a removal.",
            options: YES,
            async run(context) {
              const found = await call(context, "bots.sections.get", one(context, "Name the section (its name or id)."), { exact: true });
              if (!(await confirm(context, "Remove the section " + named(found.name) + "? " + (found.bots.length ? "Its " + count(found.bots.length, "bot") + " stay, in no section." : "It has no bots.")))) return EXIT.failed;
              context.print(await call(context, "bots.sections.remove", found.id), (gone) => "Removed the section " + named(gone.name) + ".");
            },
          },
        },
      },
      import: {
        summary: "List the agents that a provider has, and bring some in as bots",
        usage: "botkins bots import [<agent>…] [--yes]",
        arguments: [{ name: "agent", required: false, many: true }],
        options: YES,
        details: [
          "With no agent, this lists the agents of the providers that are on (for Copilot, the files in ~/.copilot/agents), and whether each is a bot already.",
          "With one or more agents, by name, this makes a bot of each. The bot is a copy: later changes to the agent do not reach it. An agent that is a bot already is left out.",
          "An agent's instructions are someone else's words, and they steer the bot. So the command shows each agent first: its role, its model and its whole instructions. It then asks. With no terminal it needs --yes. The text is printed on standard error with --yes and with --json too.",
        ].join("\n"),
        async run(context) {
          if (!context.args.length) {
            return void context.print(await call(context, "bots.importable"), (list) =>
              list.length
                ? table(["NAME", "ROLE", "FROM", "STATE", "KEY"], list.map((agent) => [named(agent.name), named(agent.role), named(agent.providerName), agentLine(agent), safe(agent.key)])) + "\nBring one in with `botkins bots import <agent>`."
                : "No provider that is on has an agent to bring in. For Copilot, the agents are the files in ~/.copilot/agents.",
            );
          }
          const found = await call(context, "bots.import.preview", context.args);
          const broken = found.find((agent) => agent.problem);
          if (broken) throw new CliError(safe(broken.name) + " can't be added. " + safe(broken.problem));
          const fresh = found.filter((agent) => agent.willAdd);
          const skipped = found.filter((agent) => agent.added).map((agent) => agent.name);
          if (!fresh.length) return void context.print({ added: [], skipped }, () => "Nothing to add: " + skipped.map(named).join(", ") + (skipped.length === 1 ? " is a bot already." : " are bots already."));
          show(context, ["This makes " + (fresh.length === 1 ? "a bot" : count(fresh.length, "bot")) + " from " + (fresh.length === 1 ? "this agent" : "these agents") + ". Their instructions are words from elsewhere, and they steer the bot:", "", ...agentBlock(fresh), ...(skipped.length ? ["", "Left out, because it is a bot already: " + skipped.map(named).join(", ") + "."] : [])].join("\n"));
          if (!(await confirm(context, "Make " + (fresh.length === 1 ? "this bot" : "these " + count(fresh.length, "bot")) + "?"))) return EXIT.failed;
          context.print(await call(context, "bots.import", context.args), (done) => (done.added.length ? "Added " + done.added.map((bot) => named(bot.name)).join(", ") + "." : "Nothing was added.") + (done.skipped.length ? " Left out: " + done.skipped.map(named).join(", ") + " (a bot already)." : ""));
        },
      },
      export: {
        summary: "Write a bot as a portable agent file, to import on another computer",
        usage: "botkins bots export <bot> [--output <file>] [--include-memory] [--include-routines] [--include-scripts] [--no-user-profile] [--format bundle|json] [--yes]",
        options: {
          output: { type: "string", value: "file", about: "Write the file here. \"-\" prints it. Without it, <bot-name>.botkins-agent.json in this folder" },
          "include-memory": { type: "boolean", about: "Add the bot's memory (MEMORY.md)" },
          "include-routines": { type: "boolean", about: "Add the bot's routines: name, cadence, instructions and where results go. Not their scripts" },
          "include-scripts": { type: "boolean", about: "With --include-routines, add routine scripts too. A script runs on the computer that imports it, outside any sandbox" },
          "no-user-profile": { type: "boolean", about: "Leave out USER.md, which describes you" },
          format: { type: "string", value: "bundle|json", about: "bundle (the default) is the whole bot. json is a plain template file, as `botkins templates export` writes it" },
          ...YES,
        },
        details: [
          "The file holds the bot's name, role, about text, look, instructions, model, its IDENTITY.md, AGENTS.md and USER.md, its tool settings, its own skills (by their text), marketplace skills (by name and version), the names of the MCP servers it uses and the names of the projects it may use.",
          "It never holds a credential or its id, a key or token, a sign-in or connection, a chat, a device or pairing, or a path of this computer: paths and text shaped like a key are taken out, and the export stops if a saved credential's value is in the bot's words. Skills the bot learned by itself stay here.",
          "USER.md describes you. It is in the file unless you give --no-user-profile: read the file before you share it.",
          "Bring it in on another computer with `botkins bots import-file <file>`. An existing file is replaced only after a yes.",
        ].join("\n"),
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          const o = context.options;
          if (o["include-scripts"] && !o["include-routines"]) throw usage("--include-scripts goes with --include-routines.");
          if (o.format !== undefined && !["bundle", "json"].includes(o.format)) throw usage("--format is bundle or json.");
          if (o.format === "json" && (o["include-memory"] || o["include-routines"] || o["no-user-profile"])) throw usage("--format json is a plain template: it has no memory, routines or profile files.");
          const file = await call(context, "bots.export", ref, {
            memory: o["include-memory"] === true,
            routines: o["include-routines"] === true,
            scripts: o["include-scripts"] === true,
            userProfile: o["no-user-profile"] !== true,
            ...(o.format !== undefined && { format: o.format }),
          });
          for (const line of file.warnings) show(context, "Note: " + safe(line));
          if (o.output === "-") return void context.stdout.write(file.text);
          const path = o.output ?? join(context.cwd, file.file);
          if (existsSync(path) && !(await confirm(context, "Replace the file " + JSON.stringify(safe(path)) + "?"))) return EXIT.failed;
          try {
            writeFileSync(path, file.text, { mode: 0o600 });
          } catch (error) {
            throw new CliError("The file " + path + " can't be written: " + error.message);
          }
          context.print({ name: file.name, path, warnings: file.warnings }, () => "Wrote " + named(file.name) + " to " + safe(path) + ". Bring it in on another computer with `botkins bots import-file " + shellWord(path, "<file>") + "`.");
        },
      },
      "import-file": {
        summary: "Make a new bot from an agent file that `botkins bots export` wrote",
        usage: "botkins bots import-file <file> [--name <text>] [--yes]",
        options: { name: { type: "string", value: "text", about: "The new bot's name (the file's without it)" }, ...YES },
        details: [
          "\"-\" reads standard input. A plain template file (`botkins templates export`) works too.",
          "This always makes a new bot and never changes one you have. When a bot has the name already, the new one gets a number (\"Scout 2\"). Its routines come in paused: turn them on with `botkins routines resume`.",
          "The file holds someone's words, and they steer the bot. So the command shows the bot's role, model, instructions, routines and each routine script in full first, and asks. With no terminal, or with the file on standard input, it needs --yes. A routine script runs on this computer outside any sandbox.",
          "MCP servers and projects are matched by name. What this computer doesn't have, and marketplace skills to install, are listed after.",
        ].join("\n"),
        async run(context) {
          const path = one(context, "Name the agent file, or - for standard input.");
          stdinMeansYes(context, path);
          const file = { ...(path !== "-" && { name: basename(path) }), text: await textFrom(context, path, "file") };
          const name = context.options.name ?? null;
          const found = await call(context, "bots.importFile.preview", file, name);
          show(context, agentFileText(found));
          if (found.routines.some((routine) => routine.script)) show(context, "\nThe scripts above run on this computer, outside any sandbox, when you turn their routines on.");
          if (!(await confirm(context, "Make this bot?"))) return EXIT.failed;
          const made = await call(context, "bots.importFile", file, name, { agreed: true });
          context.print(made, (done) =>
            ["Added " + named(done.name) + "." + (done.report.routines?.length ? " Its " + count(done.report.routines.length, "routine") + " are paused." : ""),
              ...(done.report.skipped.length ? ["Left out: " + done.report.skipped.map(safe).join("; ") + "."] : []),
              ...unmappedLines(done.report.unmapped).filter(Boolean),
              "Talk to it with `botkins chat " + botWord(done.name) + "`."].join("\n"));
        },
      },
    },
  },
  templates: {
    summary: "Save, share and remove bot templates",
    details: "A template holds a bot's name, role, about text, instructions, look, and any bundled skills and routines. Save one from a bot, export it as a file, or import one that someone shared.",
    commands: {
      list: {
        summary: "List the templates",
        usage: "botkins templates list",
        async run(context) {
          context.print(await call(context, "templates.list"), (list) => (list.length ? table(["NAME", "ROLE", "FROM", "ID"], list.map((entry) => [named(entry.name), named(entry.role), entry.source === "imported" ? "imported" + (entry.from ? " (" + named(entry.from) + ")" : "") : "saved", entry.id])) : "No templates yet. Save one from a bot with `botkins templates save <bot>`."));
        },
      },
      show: {
        summary: "Show one template, with its instructions",
        usage: "botkins templates show <template>",
        details: "A template of your own by its name or id, or one from a marketplace by its id from `botkins templates browse` (name@marketplace).",
        async run(context) {
          const ref = one(context, "Name the template (its name or id, or name@marketplace from `botkins templates browse`).");
          const found = await readTemplate(context, ref);
          context.print(found, found.marketplace ? marketText : templateText);
        },
      },
      browse: {
        summary: "List the agent templates the marketplaces offer",
        usage: "botkins templates browse [<search>] [--category <id>] [--marketplace <id>]",
        options: {
          category: { type: "string", value: "id", about: "Only this category (writing, productivity, …)" },
          marketplace: { type: "string", value: "id", about: "Only this marketplace" },
        },
        details: "The same templates as Marketplace › Agents. Show one with `botkins templates show <id>`, and make a bot from it with `botkins templates use <id>`.",
        async run(context) {
          if (context.args.length > 1) throw usage("Give at most one search.");
          const o = context.options;
          const found = await call(context, "templates.browse", { ...(context.args[0] && { query: context.args[0] }), ...(o.category && { category: o.category }), ...(o.marketplace && { marketplace: o.marketplace }) });
          context.print(found, (result) => (result.agents.length ? table(["NAME", "ROLE", "CATEGORY", "FROM", "ID"], result.agents.map((agent) => [named(agent.name), named(agent.role), agent.categoryName ?? "", named(agent.marketplaceName), agent.id])) : "No agent templates match."));
        },
      },
      use: {
        summary: "Make a bot from a saved or marketplace template",
        usage: "botkins templates use <template> [--name <text>] [--yes]",
        options: { name: { type: "string", value: "text", about: "The bot's name (the template's without it)" }, ...YES },
        details: "Shows the template, including any skills and paused routines, before asking to create the bot. With no terminal it needs --yes. Change the bot afterwards with `botkins bots edit`.",
        async run(context) {
          const ref = one(context, "Name a template from `botkins templates list` or `botkins templates browse`.");
          const found = await readTemplate(context, ref);
          show(context, ["This template's words steer the bot that is made from it:", "", found.marketplace ? marketText(found) : templateText(found)].join("\n"));
          if (!(await confirm(context, "Make a bot from it?"))) return EXIT.failed;
          context.print(await call(context, "templates.use", found.id, context.options.name, { version: 2, saved: !found.marketplace, template: found }), (made) => "Added " + named(made.name) + " (" + named(made.role) + "). Talk to it with `botkins chat " + shellWord(made.name, "<the bot>") + "`.");
        },
      },
      save: {
        summary: "Save a bot's setup as a template",
        usage: "botkins templates save <bot> [--name <text>]",
        options: { name: { type: "string", value: "text", about: "The template's name (the bot's name without it)" } },
        async run(context) {
          const ref = one(context, "Name the bot (its name or id).");
          context.print(await call(context, "templates.save", ref, context.options.name), (template) => "Saved the template " + named(template.name) + ". Share it with `botkins templates export " + shellWord(template.name, "<the template>") + " --file <path>`.");
        },
      },
      rename: {
        summary: "Rename a template",
        usage: "botkins templates rename <template> <name>",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the template (its name or id), then its new name.");
          context.print(await call(context, "templates.rename", context.args[0], context.args[1]), (template) => "Renamed it to " + named(template.name) + ".");
        },
      },
      remove: {
        summary: "Remove a template",
        usage: "botkins templates remove <template> [--yes]",
        details: "Give the whole name, or the id. The start of a name is not enough for a removal.",
        options: YES,
        async run(context) {
          const found = await call(context, "templates.get", one(context, "Name the template (its name or id)."), { exact: true });
          if (!(await confirm(context, "Remove the template " + named(found.name) + "?"))) return EXIT.failed;
          context.print(await call(context, "templates.remove", found.id), (gone) => "Removed the template " + named(gone.name) + ".");
        },
      },
      export: {
        summary: "Write a template, or a bot as a template, as a file that can be shared",
        usage: "botkins templates export [<template>] [--bot <bot>] [--file <path>] [--yes]",
        arguments: [{ name: "template", required: false }],
        options: {
          bot: { type: "string", value: "bot", about: "Export this bot's setup, not a saved template" },
          file: { type: "string", value: "path", about: "Write the file here. \"-\", or no --file, prints it" },
          ...YES,
        },
        details: "Give a template, or --bot. The file is JSON. It holds the name, role, about text, instructions, look, and any bundled skills and routines. Printed as text, it has each character that hides or turns text written as its number; --file and --json give it as it is. An existing file is replaced only after a yes. The app also keeps a copy among the bot's files.",
        async run(context) {
          const o = context.options;
          if (context.args.length > 1 || (context.args.length === 1) === (o.bot !== undefined)) throw usage("Name one template, or give --bot <bot>, one of them.");
          const toFile = o.file !== undefined && o.file !== "-";
          // The question comes first: a refused replace makes no export.
          if (toFile && existsSync(o.file) && !(await confirm(context, "Replace the file " + JSON.stringify(safe(o.file)) + "?"))) return EXIT.failed;
          const file = await call(context, "templates.export", context.args.length ? { template: context.args[0] } : { bot: o.bot });
          if (!toFile) return void context.print(file, (made) => safeLines(made.text.replace(/\n+$/, "")));
          try {
            writeFileSync(o.file, file.text);
          } catch (error) {
            throw new CliError("The file " + o.file + " can't be written: " + error.message);
          }
          context.print({ name: file.name, path: o.file }, () => "Wrote " + safe(o.file) + ".");
        },
      },
      import: {
        summary: "Save the template of a file that someone shared",
        usage: "botkins templates import <file> [--yes]",
        options: YES,
        details: "\"-\" reads standard input. A template file holds someone else's words, and they steer a bot made from it. So the command shows the name, role, about text and whole instructions first, and asks. With no terminal, or with the file on standard input, it needs --yes. The text is printed on standard error with --yes and with --json too. This saves a template only; no bot is made.",
        async run(context) {
          const path = one(context, "Name the template file, or - for standard input.");
          stdinMeansYes(context, path);
          const text = await textFrom(context, path, "file");
          const file = { ...(path !== "-" && { name: basename(path) }), text };
          const found = await call(context, "templates.import.preview", file);
          show(context, ["This file holds a template. Its words steer a bot that is made from it:", "", "  " + named(found.name), "      Role: " + named(found.role), ...(found.summary ? ["      About: " + named(found.summary)] : []), "      Instructions (" + count(found.instructions.length, "character") + "):", indent(found.instructions, "        "), ...bundleLines(found.bundle), ...(found.exists ? ["", "A template with this name is saved already. This one is saved beside it."] : [])].join("\n"));
          if (!(await confirm(context, "Save this template?"))) return EXIT.failed;
          context.print(await call(context, "templates.import", file), (template) => "Saved the template " + named(template.name) + ".");
        },
      },
    },
  },
};

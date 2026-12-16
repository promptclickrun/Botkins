// Routines: the commands (cli/commands/index.mjs adds them).
// `routinesCommands` maps a top-level word to a group `{ summary, commands }`. A group whose word is there
// already (`bots`, `routines`, `providers`, …) gets these commands added to its own.
//
// A routine runs a bot on a schedule, with nobody watching. So `routines add` and `routines edit` show the
// whole routine as it will be (the bot, the schedule in words with the next two times, the prompt) before
// they save, and ask. With no terminal they need --yes. What is shown goes to standard error, with --yes and
// with --json too, so a caller that reads JSON still shows its person what will run.
// A schedule that runs more often than a bot's own routine tool allows has one more line in that text: how
// often it runs, and that each run uses the model and can cost money. The socket refuses such a schedule
// unless the call carries { fastSchedule: true }; the command sends that only after the yes.
import { readFileSync } from "node:fs";
import { ago, CliError, EXIT, table, usage } from "../output.mjs";
import { confirm, readAll, secret } from "./input.mjs";
import { safe, shellWord } from "./tools.mjs";

const YES = { yes: { type: "boolean", about: "Don't ask first" } };
const show = (context, text) => void context.stderr.write(text + "\n");
const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
/** A file's text, or standard input for "-". */
async function textFrom(context, path, what) {
  if (path === "-") return readAll(context.stdin);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError("The " + what + " " + path + " can't be read: " + error.message);
  }
}
/** A time, written in the zone that it is in: "Sat, Nov 22, 2026, 9:00 AM UTC". */
const at = (time, zone) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(time));
  } catch {
    return String(time);
  }
};
const zoneLine = (zone) => "Time zone: " + safe(zone);
/** One run in full, as `routines runs --run` prints it. */
const runText = (run) => {
  const seconds = run.finished ? Math.round((Date.parse(run.finished) - Date.parse(run.started)) / 1000) : null;
  const block = (title, body) => (body ? ["", title + ":", ...String(body).split(/\r?\n/).map((line) => "    " + safe(line))] : []);
  return [
    safe(run.outcome) + " · " + (run.trigger === "manual" ? "Run now" : "Scheduled") + " · " + ago(run.started) + (seconds === null ? "" : " · " + seconds + " s"),
    ...(run.model ? ["Model: " + safe(run.model) + (run.tokens ? " · " + run.tokens.toLocaleString("en-US") + " tokens" : "")] : []),
    ...(run.script ? ["Script exit code: " + (run.script.exitCode ?? "none") + (run.script.timedOut ? " (timed out)" : "")] : []),
    ...(run.delivery ? ["Sent to: " + safe(run.delivery)] : []),
    ...(run.detail ? [safe(run.detail)] : []),
    ...block("Script output", run.scriptOutput),
    ...block("Reply", run.reply),
  ].join("\n");
};
/** A routine as a word for a command: its id when its name cannot be written as one. */
const word = (name) => shellWord(name, "<its id>");

const CADENCE_OPTIONS = {
  cadence: { type: "string", value: "kind", about: "How often: once, daily, weekdays, weekly or custom" },
  at: { type: "string", value: "HH:MM", about: "The time of day, as 24-hour time such as 09:00" },
  days: { type: "string", value: "list", about: "For weekly: the days, such as mon,wed,fri" },
  date: { type: "string", value: "YYYY-MM-DD", about: "For once: the day" },
  cron: { type: "string", value: "five fields", about: "A cron line: minute, hour, day of the month, month, day of the week. It means --cadence custom" },
  timezone: { type: "string", value: "zone", about: "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins" },
};
const CADENCE_DETAILS = "The schedule is a kind with its fields: once (--date and --at), daily or weekdays (--at), weekly (--at and --days), or a cron line (--cron). Every time is in the routine's time zone: --timezone, else the zone of the computer that runs Botkins. The command prints the zone.";
const PROMPT_OPTIONS = {
  prompt: { type: "string", value: "text", about: "What the bot does at each time (up to 4,000 characters)" },
  file: { type: "string", value: "path", about: "Read the prompt from a file. \"-\" reads standard input" },
};
const RUN_OPTIONS = {
  script: { type: "string", value: "text", about: "A script that runs on the computer with no model, in place of the prompt (up to 20,000 characters)" },
  "script-file": { type: "string", value: "path", about: "Read the script from a file. \"-\" reads standard input" },
  "follow-up": { type: "boolean", about: "With a script: after it, the bot follows the prompt, with the script's output" },
  model: { type: "string", value: "provider/model", about: "The routine's own model (see `botkins models`). \"default\" uses the Default routines model" },
  effort: { type: "string", value: "level", about: "With --model: the thinking level, such as low, medium or high" },
};
const RUN_DETAILS = " A routine runs its prompt as a bot's turn, or a script on the computer that runs Botkins (--script or --script-file), with no model, in your shell, in the bot's folder, for up to 10 minutes. With --follow-up the bot then follows the prompt with the script's output. A script is shown whole before it is saved. --model gives the routine its own model; without one it uses the Default routines model (`botkins models --routines`).";
const RESULT_OPTIONS = {
  deliver: { type: "string", value: "where", about: "Where the result goes: routine (its own chat, the usual way), none, chat, feed, idea or goal" },
  chat: { type: "string", value: "chat", about: "With --deliver chat: which chat (its id or title). Without it: the bot's latest chat" },
  category: { type: "string", value: "name", about: "With --deliver goal: the category (health, relationships, finance, career, interests, productivity or other)" },
};

/** The schedule that the options give, as { kind?, time?, days?, date?, cron? }; undefined when none is named. `needed`: it must name a kind. */
function cadenceFrom(o, needed) {
  const named = ["cadence", "at", "days", "date", "cron"].some((name) => o[name] !== undefined);
  if (!named) {
    if (needed) throw usage("Say when it runs: --cadence once, daily, weekdays or weekly with --at <HH:MM> (weekly also --days, once also --date), or --cron <five fields>.");
    return undefined;
  }
  if (o.cron !== undefined && o.cadence !== undefined && o.cadence !== "custom") throw usage("--cron is for --cadence custom.");
  const kind = o.cadence ?? (o.cron !== undefined ? "custom" : undefined);
  if (needed && !kind) throw usage("Say which kind of schedule: --cadence once, daily, weekdays or weekly, or --cron <five fields>.");
  return {
    ...(kind && { kind }),
    ...(o.at !== undefined && { time: o.at }),
    ...(o.days !== undefined && { days: o.days.split(/[\s,]+/).filter(Boolean) }),
    ...(o.date !== undefined && { date: o.date }),
    ...(o.cron !== undefined && { cron: o.cron }),
  };
}
/** Where the result goes, from the options: { to, chat?, category? }, or undefined. */
function deliverFrom(o) {
  if (o.deliver === undefined) {
    if (o.chat !== undefined || o.category !== undefined) throw usage("--chat and --category go with --deliver: --deliver chat --chat <chat>, or --deliver goal --category <name>.");
    return undefined;
  }
  return { to: o.deliver, ...(o.chat !== undefined && { chat: o.chat }), ...(o.category !== undefined && { category: o.category }) };
}
/** The prompt, from --prompt, --file or standard input (the word "-"); undefined when none is given and none is needed. */
async function promptFrom(context, needed) {
  const o = context.options;
  const stdin = context.args.includes("-");
  if ([o.prompt !== undefined, o.file !== undefined, stdin].filter(Boolean).length > 1) throw usage("Give the prompt one way: --prompt <text>, --file <path>, or - for standard input.");
  if (o.prompt === undefined && o.file === undefined && !stdin) {
    if (needed) throw usage("Give the prompt: --prompt <text>, --file <path>, or - to read standard input. The prompt is what the bot does at each time.");
    return undefined;
  }
  const prompt = o.prompt ?? (await textFrom(context, stdin ? "-" : o.file, "prompt file"));
  if (!prompt.trim()) throw usage("The prompt is empty.");
  return prompt;
}
/** The script, from --script or --script-file; undefined when none is given. */
async function scriptFrom(context) {
  const o = context.options;
  if (o.script !== undefined && o["script-file"] !== undefined) throw usage("Give the script one way: --script <text> or --script-file <path>.");
  if (o["script-file"] === "-" && (context.args.includes("-") || o.file === "-")) throw usage("Only one of the prompt and the script can come from standard input.");
  const script = o.script ?? (o["script-file"] !== undefined ? await textFrom(context, o["script-file"], "script file") : undefined);
  if (script !== undefined && !script.trim()) throw usage("The script is empty.");
  return script;
}
/** The model options as the socket takes them: { model, effort? }, or nothing. */
/** One channel destination for a routine's notifications: `<channel>:<conversation>` (see `botkins channels destinations`). */
const CHANNEL_OPTION = { type: "string", multiple: true, value: "channel:conversation", about: "Also notify this approved channel conversation (`botkins channels destinations`). Give it again for each one; these replace the list" };
function channelsFrom(o) {
  if (!o.channel?.length) return undefined;
  return o.channel.map((text) => {
    const at = String(text).indexOf(":");
    if (at <= 0 || at === text.length - 1) throw usage("Give --channel as <channel>:<conversation>, as `botkins channels destinations` lists them.");
    return { connectionId: text.slice(0, at), conversationId: text.slice(at + 1) };
  });
}
const modelFrom = (o) => (o.model !== undefined ? { model: o.model, ...(o.effort !== undefined && { effort: o.effort }) } : o.effort !== undefined ? { effort: o.effort } : {});

/** The one name of `routines add` and the one routine of the others, without the "-" that means standard input. */
function words(context, what) {
  const given = context.args.filter((arg) => arg !== "-");
  if (given.length !== 1) throw usage(what);
  return given[0];
}

const WHERE = {
  routine: "in the routine's own chat",
  none: "nowhere: the bot does the work and gives no reply",
  chat: "as a message in a chat with the bot",
  feed: "in the Feed",
  idea: "in Ideas",
  goal: "in Goals",
};
const resultLine = (routine) => {
  const to = routine.deliver?.to ?? "routine";
  const chat = to === "chat" ? (routine.deliverChat ? " (" + JSON.stringify(safe(routine.deliverChat)) + ")" : " (the bot's latest chat)") : "";
  return (WHERE[to] ?? to) + chat + (routine.deliver?.category ? ", category " + safe(routine.deliver.category) : "");
};
const timesLines = (routine, label) => {
  if (!routine.next.length) return [label + ": none (its time has passed)"];
  return routine.next.map((time, index) => (index === 0 ? label + ": " : " ".repeat(label.length + 2)) + at(time, routine.timezone));
};
/** A prompt for a screen: each line shown safely, indented. */
const promptLines = (prompt) => String(prompt).split(/\r?\n/).map((line) => "    " + safe(line.replaceAll("\t", "    ")));
/** What a routine runs, its model and its prompt, as lines: a script whole, because it runs on the computer. */
const runLines = (routine) =>
  routine.scriptCommand
    ? ["Runs: the script command /" + safe(routine.scriptCommand.name) + " on this computer, with no model", "Words it gets: " + (routine.scriptCommand.args ? JSON.stringify(safe(routine.scriptCommand.args)) : "none"), "Prompt:", ...promptLines(routine.instructions), "See its script with `botkins skills show " + shellWord(routine.scriptCommand.name, "<the command>") + "`."]
    : routine.script
    ? [
        "Runs: a script on the computer, with no model" + (routine.followUp ? ", then a follow-up action" : ""),
        ...(routine.scriptInput ? ["Standard input: GET " + safe(routine.scriptInput.url) + " using a saved API key (" + safe(routine.scriptInput.header ?? "Authorization: Bearer") + "). Change in a private chat."] : []),
        "Script:",
        ...promptLines(routine.script),
        ...(routine.followUp ? [...modelLine(routine), "Follow-up prompt:", ...promptLines(routine.instructions)] : []),
      ]
    : [...modelLine(routine), "Prompt:", ...promptLines(routine.instructions)];
/** The routine's own model, as a line; none when it uses the Default routines model. A review sends it as words already. */
const modelLine = ({ model }) =>
  model ? ["Model: " + safe(typeof model === "string" ? model : (model.provider ? model.provider + "/" : "") + model.model + (model.reasoningEffort ? " · " + model.reasoningEffort : ""))] : [];
const whenLine = (routine) => safe(routine.meaning) + (routine.meaning !== routine.cadence && routine.schedule?.kind === "custom" ? "   (" + safe(routine.cadence) + ")" : "");

/** A routine as it is, for `routines show`. */
const routineText = (routine) =>
  [
    safe(routine.name) + "   " + routine.id,
    "Bot: " + safe(routine.bot ?? "none"),
    "When: " + whenLine(routine),
    zoneLine(routine.timezone),
    "State: " + (routine.running ? "running" : routine.finished ? "finished" : routine.enabled ? "on" : "paused"),
    ...timesLines(routine, routine.enabled ? "Next" : "Next, when it is on"),
    routine.lastRun ? "Last run: " + safe(routine.lastRun) : null,
    "Result goes: " + resultLine(routine),
    "Notifies: " + (routine.notify === false ? "no, it runs quietly" : "yes"),
    ...(routine.deleteAfterRun ? ["After running: deletes itself"] : []),
    ...(routine.lightContext ? ["Context: light (skips profile and memory)"] : []),
    ...(routine.notifyChannelsSummary?.length ? ["Channels: " + routine.notifyChannelsSummary.map(safe).join(", ")] : []),
    ...runLines(routine),
  ]
    .filter((line) => line !== null)
    .join("\n");

/** The cost of a schedule that runs often: how often, and what each run is. Null for a slower one. */
const costLine = (routine) => {
  const minutes = routine.fastMinutes;
  return minutes ? "Cost: this runs as often as every " + (minutes === 1 ? "minute" : minutes + " minutes") + ". Each run uses one model turn, and a model turn can cost money." : null;
};
/** The mark that the person agreed to a fast schedule, for the call that follows the yes. */
const agreedFast = (routine) => {
  // A routine that is a script command runs that script with no model: the person's yes (this command asked) goes with the call.
  const mark = { ...(routine.fastMinutes && { fastSchedule: true }), ...(routine.scriptCommand && { agreed: true }) };
  return Object.keys(mark).length ? [mark] : [];
};

/** The routine as it will be, shown before it is saved. */
const reviewText = (routine, adding) =>
  [
    (routine.script
      ? adding
        ? "This routine runs a script on this computer on a schedule, with nobody watching. Read the script. It will be saved as:"
        : "This changes a routine that runs a script on this computer on a schedule, with nobody watching. Read the script. After the change it is:"
      : adding
        ? "This routine runs a bot on a schedule, with nobody watching. It will be saved as:"
        : "This changes a routine that runs a bot on a schedule, with nobody watching. After the change it is:"),
    "  Name: " + safe(routine.name),
    "  Bot: " + safe(routine.bot),
    "  When: " + whenLine(routine),
    "  " + zoneLine(routine.timezone),
    ...timesLines(routine, "Next").map((line) => "  " + line),
    ...(costLine(routine) ? ["  " + costLine(routine)] : []),
    "  Result goes: " + resultLine(routine),
    "  Notifies: " + (routine.notify ? "yes" : "no, it runs quietly"),
    ...(routine.deleteAfterRun ? ["  After running: deletes itself"] : []),
    ...(routine.lightContext ? ["  Context: light (skips profile and memory)"] : []),
    ...(routine.channels?.length ? ["  Channels: " + routine.channels.map(safe).join(", ")] : []),
    ...(adding ? [] : ["  Changes: " + routine.changes.join(", "), ...(routine.enabled ? [] : ["  It is paused. Turn it on with `botkins routines resume " + word(routine.name) + "`."])]),
    ...runLines(routine).map((line) => "  " + line),
  ].join("\n");

const clip = (text, length) => {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > length ? line.slice(0, length - 1) + "…" : line;
};
const stateOf = (entry) => (entry.enabled ? "on" : "paused");

export const routinesCommands = {
  routines: {
    summary: "List routines, run one now, and pause or resume one",
    details: "A routine is work a bot does on a schedule, with nobody watching. Make one with `routines add`; `routines when` says what a schedule means before you use it.",
    commands: {
      show: {
        summary: "Show one routine whole: its bot, its schedule, its next times and its prompt",
        usage: "botkins routines show <routine>",
        details: "The times are in the routine's time zone, and the zone is printed.",
        async run(context) {
          context.print(await context.client.call("routines.get", one(context, "Name the routine (its name or id).")), routineText);
        },
      },
      runs: {
        summary: "List a routine's latest runs: how each ended and what it said",
        usage: "botkins routines runs <routine> [--limit <n>] [--run <id>]",
        options: { limit: { type: "string", value: "n", about: "How many runs, 1 to 50 (10)" }, run: { type: "string", value: "id", about: "Show this one run in full: its length, model, tokens, script output and reply" } },
        details: "Newest first. A run that its script ended with {\"wakeAgent\": false} is `silent`. In a routine's own script, `botkins routines runs \"$BOTKINS_ROUTINE_ID\" --json` reads its earlier runs.",
        async run(context) {
          const ref = one(context, "Name the routine (its name or id).");
          if (context.options.run !== undefined) {
            if (context.options.limit !== undefined) throw usage("Use --run or --limit, not both.");
            return context.print(await context.client.call("routines.runDetail", ref, context.options.run), runText);
          }
          const limit = context.options.limit === undefined ? undefined : Number(context.options.limit);
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) throw usage("--limit is a whole number from 1 to 50.");
          context.print(await context.client.call("routines.runs", ref, ...(limit === undefined ? [] : [limit])), (list) =>
            list.length ? table(["WHEN", "STATUS", "TRIGGER", "REPLY"], list.map((run) => [ago(run.time), run.silent ? "silent" : run.status, run.trigger ?? "", clip(safe(run.reply ?? run.detail ?? ""), 60)])) : "This routine has not run yet.",
          );
        },
      },
      when: {
        summary: "Say what a schedule or a cron line means, and when it would run next",
        usage: "botkins routines when [<cron line>] [--cadence <kind>] [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] [--cron <five fields>] [--timezone <zone>]",
        arguments: [{ name: "cron line", required: false }],
        options: CADENCE_OPTIONS,
        details: CADENCE_DETAILS + " A cron line may be given as the one word of the command: `botkins routines when \"0 9 * * 1-5\"`. It prints the next five times. Nothing is saved.",
        async run(context) {
          if (context.args.length > 1) throw usage("Give the cron line as one word, in quotes.");
          const o = { ...context.options };
          if (context.args.length) {
            if (o.cron !== undefined) throw usage("Give the cron line once: as the word or with --cron.");
            o.cron = context.args[0];
          }
          const cadence = cadenceFrom(o, true);
          const result = await context.client.call("routines.when", cadence, o.timezone);
          context.print(result, (when) =>
            [
              safe(when.meaning),
              zoneLine(when.timezone) + (o.timezone === undefined ? " (the zone of the computer that runs Botkins)" : ""),
              when.repeats ? "It repeats." : "It runs one time.",
              ...timesLines(when, "Next times"),
            ].join("\n"),
          );
        },
      },
      add: {
        summary: "Make a routine: a bot does a prompt on a schedule",
        usage: "botkins routines add <name> --bot <bot> (--prompt <text> | --file <path> | - | --script <text> | --script-file <path>) [--follow-up] [--model <provider/model>] [--effort <level>] (--cadence <kind> [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] | --cron <five fields>) [--timezone <zone>] [--deliver <where>] [--chat <chat>] [--category <name>] [--quiet] [--channel <channel>:<conversation>] [--allow-ready-tasks] [--delete-after-run] [--light-context] [--yes]",
        arguments: [{ name: "name", required: true }],
        options: {
          bot: { type: "string", value: "bot", about: "The bot that does the work (its name or id)" },
          ...PROMPT_OPTIONS,
          ...RUN_OPTIONS,
          ...CADENCE_OPTIONS,
          ...RESULT_OPTIONS,
          quiet: { type: "boolean", about: "No notification when a run ends" },
          channel: CHANNEL_OPTION,
          "allow-ready-tasks": { type: "boolean", about: "Let this routine create Ready tasks assigned to a bot (starts automatically)" },
          "delete-after-run": { type: "boolean", about: "For --cadence once: delete this routine automatically after it finishes" },
          "light-context": { type: "boolean", about: "Run with a lighter context (skips AGENTS.md, USER.md, IDENTITY.md and MEMORY.md)" },
          ...YES,
        },
        details: CADENCE_DETAILS + RUN_DETAILS + " The prompt is a long text: give it with --prompt, with --file, or on standard input with the word -. The command shows the whole routine first (the bot, the schedule in words, the next two times and the prompt), because the bot then runs with nobody watching, and asks. With no terminal it needs --yes. A schedule that runs more often than a bot's own routine tool allows has one more line: how often it runs, and that each run uses the model and can cost money.",
        async run(context) {
          const name = words(context, "Give the routine a name, as one word in quotes.");
          const o = context.options;
          if (o.bot === undefined) throw usage("Name the bot that does the work: --bot <bot>.");
          const script = await scriptFrom(context);
          if (o["follow-up"] && script === undefined) throw usage("--follow-up goes with a script: --script <text> or --script-file <path>.");
          // A script alone needs no prompt; its follow-up action does.
          const prompt = await promptFrom(context, script === undefined || o["follow-up"] === true);
          const data = {
            bot: o.bot,
            name,
            ...(prompt !== undefined && { prompt }),
            ...(script !== undefined && { script, followUp: o["follow-up"] === true }),
            ...modelFrom(o),
            cadence: cadenceFrom(o, true),
            ...(o.timezone !== undefined && { timezone: o.timezone }),
            ...(deliverFrom(o) && { deliver: deliverFrom(o) }),
            ...(o.quiet && { notify: false }),
            ...(channelsFrom(o) && { notifyChannels: channelsFrom(o) }),
            ...(o["allow-ready-tasks"] && { allowReadyTasks: true }),
            ...(o["delete-after-run"] && { deleteAfterRun: true }),
            ...(o["light-context"] && { lightContext: true }),
          };
          const review = await context.client.call("routines.review", null, data);
          show(context, reviewText(review, true));
          if (!(await confirm(context, "Save this routine?"))) {
            context.note("Nothing was saved.");
            return EXIT.failed;
          }
          context.print(await context.client.call("routines.add", data, ...agreedFast(review)), (routine) => "Added " + safe(routine.name) + " (" + routine.id + "). It is on" + (routine.next[0] ? ", and runs next at " + at(routine.next[0], routine.timezone) : "") + ".");
        },
      },
      edit: {
        summary: "Change a routine",
        usage: "botkins routines edit <routine> [-] [--name <text>] [--prompt <text>] [--file <path>] [--script <text> | --script-file <path> | --no-script] [--follow-up | --no-follow-up] [--model <provider/model|default>] [--effort <level>] [--cadence <kind>] [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] [--cron <five fields>] [--timezone <zone>] [--deliver <where>] [--chat <chat>] [--category <name>] [--quiet] [--notify] [--channel <channel>:<conversation>] [--no-channels] [--allow-ready-tasks] [--no-ready-tasks] [--delete-after-run | --keep-after-run] [--light-context | --full-context] [--yes]",
        arguments: [{ name: "routine", required: true }],
        options: {
          name: { type: "string", value: "text", about: "A new name" },
          ...PROMPT_OPTIONS,
          ...RUN_OPTIONS,
          "no-script": { type: "boolean", about: "Take the script away: the routine runs its prompt as a bot's turn" },
          "no-follow-up": { type: "boolean", about: "With a script: no follow-up action after it" },
          ...CADENCE_OPTIONS,
          ...RESULT_OPTIONS,
          quiet: { type: "boolean", about: "No notification when a run ends" },
          notify: { type: "boolean", about: "Notify when a run ends (the usual way)" },
          channel: CHANNEL_OPTION,
          "no-channels": { type: "boolean", about: "Stop notifying every channel destination" },
          "allow-ready-tasks": { type: "boolean", about: "Let this routine create Ready tasks assigned to a bot" },
          "no-ready-tasks": { type: "boolean", about: "Keep tasks created by this routine in Later (default)" },
          "delete-after-run": { type: "boolean", about: "For a one-time routine: delete it automatically after it finishes" },
          "keep-after-run": { type: "boolean", about: "Keep a one-time routine listed under Finished after it runs" },
          "light-context": { type: "boolean", about: "Run with a lighter context (skips AGENTS.md, USER.md, IDENTITY.md and MEMORY.md)" },
          "full-context": { type: "boolean", about: "Run with the bot's full profile and memory context (default)" },
          ...YES,
        },
        details: "Only what you name changes." + RUN_DETAILS + " A schedule option changes that part of the schedule: `--at 10:00` moves a daily routine to ten o'clock, and a new --cadence replaces the schedule, so give its fields too. " + CADENCE_DETAILS + " The prompt can come from --prompt, --file, or standard input with the word -. The command shows the whole routine as it will be, and asks. With no terminal it needs --yes. A routine that is paused stays paused (`botkins routines resume`). A schedule that runs more often than a bot's own routine tool allows has one more line in what it shows: how often it runs, and that each run uses the model and can cost money.",
        async run(context) {
          const ref = words(context, "Name the routine (its name or id).");
          const o = context.options;
          if (o.quiet && o.notify) throw usage("Give --quiet or --notify, not both.");
          if (o.channel?.length && o["no-channels"]) throw usage("Give --channel or --no-channels, not both.");
          if (o["follow-up"] && o["no-follow-up"]) throw usage("Give --follow-up or --no-follow-up, not both.");
          if (o["allow-ready-tasks"] && o["no-ready-tasks"]) throw usage("Give --allow-ready-tasks or --no-ready-tasks, not both.");
          if (o["delete-after-run"] && o["keep-after-run"]) throw usage("Give --delete-after-run or --keep-after-run, not both.");
          if (o["light-context"] && o["full-context"]) throw usage("Give --light-context or --full-context, not both.");
          const script = await scriptFrom(context);
          if (script !== undefined && o["no-script"]) throw usage("Give a script or --no-script, not both.");
          const prompt = await promptFrom(context, false);
          const patch = {
            ...(o.name !== undefined && { name: o.name }),
            ...(prompt !== undefined && { prompt }),
            ...(script !== undefined && { script }),
            ...(o["no-script"] && { script: null }),
            ...((o["follow-up"] || o["no-follow-up"]) && { followUp: o["follow-up"] === true }),
            ...modelFrom(o),
            ...(cadenceFrom(o, false) && { cadence: cadenceFrom(o, false) }),
            ...(o.timezone !== undefined && { timezone: o.timezone }),
            ...(deliverFrom(o) && { deliver: deliverFrom(o) }),
            ...((o.quiet || o.notify) && { notify: o.notify === true }),
            ...(channelsFrom(o) && { notifyChannels: channelsFrom(o) }),
            ...(o["no-channels"] && { notifyChannels: null }),
            ...((o["allow-ready-tasks"] || o["no-ready-tasks"]) && { allowReadyTasks: o["allow-ready-tasks"] === true }),
            ...((o["delete-after-run"] || o["keep-after-run"]) && { deleteAfterRun: o["delete-after-run"] === true }),
            ...((o["light-context"] || o["full-context"]) && { lightContext: o["light-context"] === true }),
          };
          if (!Object.keys(patch).length) throw usage("Say what to change. `botkins help routines edit` lists the options.");
          const review = await context.client.call("routines.review", ref, patch);
          if (!review.changes.length) return void context.print({ ...review, saved: false }, () => "Nothing changes: the routine is already so.");
          show(context, reviewText(review, false));
          if (!(await confirm(context, "Save this change?"))) {
            context.note("Nothing was saved.");
            return EXIT.failed;
          }
          context.print(await context.client.call("routines.edit", review.id, patch, ...agreedFast(review)), (routine) => "Saved " + safe(routine.name) + ".");
        },
      },
      remove: {
        summary: "Remove a routine with its chat and every run it kept",
        usage: "botkins routines remove <routine> [--yes]",
        options: YES,
        details: "This cannot be undone. A routine you only want to stop is paused: `botkins routines pause`.",
        async run(context) {
          const routine = await context.client.call("routines.get", one(context, "Name the routine (its name or id)."));
          show(context, "This removes the routine " + JSON.stringify(safe(routine.name)) + " of " + safe(routine.bot ?? "no bot") + " with its own chat and every run it kept.");
          if (!(await confirm(context, "Remove it?"))) return EXIT.failed;
          context.print(await context.client.call("routines.remove", routine.id), (gone) => "Removed " + safe(gone.name) + ".");
        },
      },
      duplicate: {
        summary: "Make a copy of a routine, for the same bot or for another",
        usage: "botkins routines duplicate <routine> [--bot <bot>] [--name <text>] [--yes]",
        arguments: [{ name: "routine", required: true }],
        options: {
          ...YES,
          bot: { type: "string", value: "bot", about: "The bot of the copy (its name or id). Without it: the same bot" },
          name: { type: "string", value: "text", about: "A name for the copy. Without it the copy has the same name, and you name it by its id" },
        },
        details: "The copy has the same prompt, schedule, time zone and result, and its own id. A chat that was chosen for the result is kept only for the same bot. The copy runs on its own schedule, with nobody watching: the command prints it. When the schedule runs more often than a bot's own routine tool allows, the command shows how often and that each run can cost money, and asks first; with no terminal it needs --yes.",
        async run(context) {
          const source = await context.client.call("routines.get", one(context, "Name the routine (its name or id)."));
          if (source.fastMinutes) {
            show(context, ["This copies the routine " + JSON.stringify(safe(source.name)) + ", which runs a bot on a schedule with nobody watching. The copy has the same schedule:", "  When: " + whenLine(source), "  " + zoneLine(source.timezone), "  " + costLine(source)].join("\n"));
            if (!(await confirm(context, "Make the copy?"))) {
              context.note("Nothing was copied.");
              return EXIT.failed;
            }
          }
          const copy = await context.client.call("routines.duplicate", source.id, context.options.bot, context.options.name, ...agreedFast(source));
          context.print(copy, (routine) => "Copied to " + safe(routine.name) + " (" + routine.id + ") for " + safe(routine.bot) + (routine.next[0] ? ". It runs next at " + at(routine.next[0], routine.timezone) : "") + ".");
        },
      },
      schedules: {
        summary: "List the prompts that chats scheduled for themselves (with /every or /after)",
        usage: "botkins routines schedules [--bot <bot>]",
        options: { bot: { type: "string", value: "bot", about: "Only this bot's" } },
        details: "These are not routines. Change one with `botkins routines schedule`.",
        async run(context) {
          context.print(await context.client.call("routines.schedules", context.options.bot), (list) =>
            list.length
              ? table(["CHAT", "NUMBER", "BOT", "WHEN", "STATE", "NEXT", "PROMPT", "CHAT ID"], list.map((entry) => [safe(clip(entry.chat, 30)), entry.id, safe(entry.bot ?? ""), safe(entry.when), stateOf(entry), entry.nextRun ? at(entry.nextRun, entry.timezone ?? undefined) : "", safe(clip(entry.prompt, 40)), entry.chatId]))
              : "No chat has a schedule.",
          );
        },
      },
      schedule: {
        summary: "Pause, resume or delete one schedule of a chat",
        usage: "botkins routines schedule <chat> <number> <pause|resume|delete> [--yes]",
        arguments: [{ name: "chat", required: true }, { name: "number", required: true }, { name: "action", required: true }],
        options: YES,
        details: "The chat is its id or its title, and the number is the one that `botkins routines schedules` shows. Deleting asks first. A routine's own schedule is changed with `routines pause`, `resume` and `remove`.",
        async run(context) {
          if (context.args.length !== 3) throw usage("Give the chat, the number of its schedule, and pause, resume or delete.");
          const [chat, number, action] = context.args;
          if (!["pause", "resume", "delete"].includes(action)) throw usage("Say pause, resume or delete.");
          if (action === "delete") {
            const entry = (await context.client.call("routines.schedules")).find((item) => (item.chatId === chat || item.chat.toLowerCase() === chat.toLowerCase()) && String(item.id) === String(number));
            if (entry) show(context, "This deletes the schedule " + entry.id + " of the chat " + JSON.stringify(safe(entry.chat)) + ": " + safe(entry.when) + ", " + JSON.stringify(safe(clip(entry.prompt, 80))) + ".");
            if (!(await confirm(context, "Delete it?"))) return EXIT.failed;
          }
          context.print(await context.client.call("routines.schedule", chat, number, action), (done) => (done.removed ? "Deleted" : done.enabled ? "Resumed" : "Paused") + " schedule " + done.id + " of " + safe(done.chat) + ".");
        },
      },
    },
  },
  workflows: {
    summary: "Manage event-based workflows",
    commands: {
      list: {
        summary: "List workflows and their status",
        usage: "botkins workflows list",
        async run(context) {
          context.print(await context.client.call("workflows.list"), (list) =>
            list.length
              ? table(["NAME", "STATE", "STEPS", "ID"], list.map((w) => [safe(w.name), w.enabled ? "Active" : "Paused", String((w.nodes ?? []).length), w.id]))
              : "No workflows yet.",
          );
        },
      },
      pipelines: {
        summary: "List the task pipelines: the built-in Software pipeline and your own",
        usage: "botkins workflows pipelines [--project <project id>]",
        options: { project: { type: "string", value: "project id", about: "Only the pipelines this project can bind" } },
        details: "A task pipeline is a workflow of stages. Bind one to a project (`botkins projects pipeline`) or an epic (`botkins tasks pipeline`), and the tasks under it move through its stages, each with an entry action and a gate.",
        async run(context) {
          context.print(await context.client.call("workflows.pipelines", context.options.project ?? null), (list) =>
            table(["NAME", "STAGES", "ID"], list.map((p) => [safe(p.name) + (p.builtin ? " (built in)" : ""), p.stages.map((s) => safe(s.name)).join(" → "), p.id])),
          );
        },
      },
      "pipeline-save": {
        summary: "Create or change a task pipeline from a JSON file",
        usage: "botkins workflows pipeline-save <file>",
        details: "The file is { id?, name, description?, projectId?, stages: [{ name, mappedStatus, entryAction: { kind, actor?, where?, prompt? }, exitGate: { kind, sendBackTo? } }] }. mappedStatus is later, ready, working, review or done. entryAction.kind is none, run, review or ship. exitGate.kind is auto, person_approval, reviewers_all, reviewers_any, checks_pass or merged. Saving a built-in pipeline's id makes a copy of your own.",
        async run(context) {
          const raw = await textFrom(context, one(context, "Give a JSON file (or - for stdin)."), "pipeline file");
          const saved = await context.client.call("workflows.pipelineSave", JSON.parse(raw));
          context.print(saved, (p) => "Saved the pipeline " + safe(p.name) + " (" + p.id + "): " + p.stages.map((s) => safe(s.name)).join(" → ") + ".");
        },
      },
      "pipeline-delete": {
        summary: "Delete a task pipeline",
        usage: "botkins workflows pipeline-delete <id> [--yes]",
        options: YES,
        details: "Projects and epics bound to it fall back to none. Its tasks keep their stage history and move on the plain lanes.",
        async run(context) {
          const id = one(context, "Give the pipeline's id.");
          if (!(await confirm(context, "Delete pipeline " + id + "?"))) return EXIT.failed;
          context.print(await context.client.call("workflows.pipelineDelete", id), () => "Deleted the pipeline.");
        },
      },
      add: {
        summary: "Create a workflow from a JSON definition file",
        usage: "botkins workflows add <file>",
        async run(context) {
          const raw = await textFrom(context, one(context, "Give a JSON file (or - for stdin)."), "workflow file");
          const created = await context.client.call("workflows.add", JSON.parse(raw));
          context.print(created, (w) => "Created workflow " + safe(w.name) + " (" + w.id + ").");
        },
      },
      edit: {
        summary: "Update a workflow from a JSON patch file",
        usage: "botkins workflows edit <id> <file>",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the workflow id and a JSON patch file.");
          const [id, file] = context.args;
          const raw = await textFrom(context, file, "workflow patch file");
          const updated = await context.client.call("workflows.edit", id, JSON.parse(raw));
          context.print(updated, (w) => "Updated workflow " + safe(w.name) + ".");
        },
      },
      remove: {
        summary: "Delete a workflow and its run history",
        usage: "botkins workflows remove <id> [--yes]",
        options: YES,
        async run(context) {
          const id = one(context, "Give the workflow id.");
          if (!(await confirm(context, "Remove workflow " + id + "?"))) return EXIT.failed;
          context.print(await context.client.call("workflows.remove", id), (done) => "Removed workflow " + safe(done.name) + ".");
        },
      },
      pause: {
        summary: "Pause a workflow (stops event and schedule triggers; manual runs still work)",
        usage: "botkins workflows pause <id>",
        async run(context) {
          const id = one(context, "Give the workflow id.");
          context.print(await context.client.call("workflows.pause", id), (w) => "Paused " + safe(w.name) + ".");
        },
      },
      resume: {
        summary: "Resume a paused workflow",
        usage: "botkins workflows resume <id>",
        async run(context) {
          const id = one(context, "Give the workflow id.");
          context.print(await context.client.call("workflows.resume", id), (w) => "Resumed " + safe(w.name) + ".");
        },
      },
      run: {
        summary: "Run a workflow manually",
        usage: "botkins workflows run <id>",
        async run(context) {
          const id = one(context, "Give the workflow id.");
          context.print(await context.client.call("workflows.run", id, {}), (run) => "Started run " + run.id + " (" + run.status + ").");
        },
      },
      retry: {
        summary: "Retry a failed workflow run from the failed step",
        usage: "botkins workflows retry <runId> [--allow-uncertain]",
        options: {
          "allow-uncertain": {
            type: "boolean",
            about: "Override githubUncertain guard on an interrupted GitHub output step (may double-post)",
          },
        },
        async run(context) {
          const runId = one(context, "Give the run id.");
          const allowUncertainRetry = context.options["allow-uncertain"] === true;
          const result = allowUncertainRetry
            ? await context.client.call("workflows.retry", runId, null, { allowUncertainRetry: true })
            : await context.client.call("workflows.retry", runId);
          context.print(result, (run) =>
            allowUncertainRetry
              ? "Retrying run " + run.id + " (allowing uncertain GitHub retry)."
              : "Retrying run " + run.id + ".",
          );
        },
      },
      approve: {
        summary: "Approve or reject a workflow step waiting for approval",
        usage: "botkins workflows approve <runId> <approved|rejected> [--note <text>]",
        options: { note: { type: "string", value: "text", about: "Optional note passed to downstream steps" } },
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the run id and approved or rejected.");
          const [runId, decision] = context.args;
          context.print(await context.client.call("workflows.approve", runId, undefined, decision, context.options.note ?? ""), (run) => "Recorded " + decision + " on run " + run.id + ".");
        },
      },
      cancel: {
        summary: "Cancel a running or waiting workflow run",
        usage: "botkins workflows cancel <runId>",
        async run(context) {
          const runId = one(context, "Give the run id.");
          context.print(await context.client.call("workflows.cancel", runId), (run) => "Cancelled run " + run.id + ".");
        },
      },
      export: {
        summary: "Export a workflow as portable JSON (no secrets)",
        usage: "botkins workflows export <id>",
        async run(context) {
          const id = one(context, "Give the workflow id.");
          const json = await context.client.call("workflows.export", id);
          context.print(json, (text) => text);
        },
      },
      import: {
        summary: "Import a workflow from a portable JSON file (starts paused)",
        usage: "botkins workflows import <file>",
        async run(context) {
          const raw = await textFrom(context, one(context, "Give a workflow JSON file (or - for stdin)."), "workflow file");
          const res = await context.client.call("workflows.import", raw, {});
          context.print(res, (r) => "Imported workflow " + safe(r.workflow.name) + " (paused).");
        },
      },
      deliveries: {
        summary: "List recent GitHub webhook/poll deliveries recorded for a workflow",
        usage: "botkins workflows deliveries <id> [--node <nodeId>] [--limit <n>]",
        options: {
          node: { type: "string", about: "Filter deliveries to one GitHub trigger node id" },
          limit: { type: "string", about: "Maximum number of deliveries to return (1-200)" },
        },
        async run(context) {
          const id = one(context, "Give the workflow id.");
          const nodeId = context.options.node || null;
          const limit = context.options.limit ? Number(context.options.limit) : 50;
          const rows = await context.client.call("workflows.deliveries", id, nodeId, limit);
          context.print(rows, (list) =>
            list.length
              ? list
                  .map(
                    (d) =>
                      `${d.outcome}${d.reason ? `/${d.reason}` : ""}\t${d.event}\t${d.repository || "-"}${d.number ? `#${d.number}` : ""}\t${d.deliveryId}`,
                  )
                  .join("\n")
              : "No GitHub deliveries recorded yet.",
          );
        },
      },
      replay: {
        summary: "Replay the last recorded GitHub event on a workflow",
        usage: "botkins workflows replay <id> [--node <nodeId>]",
        options: {
          node: { type: "string", about: "Replay from a specific GitHub trigger node id" },
        },
        async run(context) {
          const id = one(context, "Give the workflow id.");
          const nodeId = context.options.node || null;
          const res = await context.client.call("workflows.replay", id, nodeId);
          context.print(
            res,
            (run) =>
              `Replayed ${run.context?.event || "github"} (${run.context?.repository || "-"}${run.context?.number ? `#${run.context.number}` : ""}) -> run ${run.id} (${run.status}).`,
          );
        },
      },
      webhook: {
        summary: "Inspect or configure a workflow's webhook trigger (auth mode and provided secret)",
        usage: "botkins workflows webhook <id> [--node <nodeId>] [--auth <standard|none|legacy>] [--set-secret]",
        options: {
          node: { type: "string", value: "nodeId", about: "Target a specific webhook trigger node id" },
          auth: { type: "string", value: "standard|none|legacy", about: "Set webhook auth mode (standard, none, or legacy)" },
          "set-secret": { type: "boolean", about: "Read a provided webhook secret from stdin or a hidden prompt (never as a flag)" },
        },
        details: "Secrets are read from standard input or a hidden prompt and stored in the vault. Without --auth or --set-secret, prints the webhook trigger's path and auth mode.",
        async run(context) {
          const id = one(context, "Give the workflow id.");
          const nodeId = context.options.node || undefined;
          const authMode = context.options.auth;
          if (authMode !== undefined && !["standard", "none", "legacy"].includes(authMode)) {
            throw usage("--auth must be standard, none, or legacy.");
          }
          const wantsSecret = context.options["set-secret"] === true;
          if (authMode === undefined && !wantsSecret) {
            const listed = await context.client.call("workflows.list");
            const workflows = Array.isArray(listed) ? listed : Array.isArray(listed?.workflows) ? listed.workflows : [];
            const wf = workflows.find((w) => w.id === id);
            if (!wf) throw new CliError("Workflow not found.", EXIT.failed);
            const triggers = (wf.nodes ?? []).filter((n) => n.kind === "trigger" && n.triggerKind === "webhook");
            if (!triggers.length) throw new CliError("This workflow has no webhook trigger.", EXIT.failed);
            const node = nodeId ? triggers.find((n) => n.id === nodeId) : triggers.length === 1 ? triggers[0] : null;
            if (!node) {
              throw new CliError(
                nodeId ? `Webhook trigger "${nodeId}" not found.` : "This workflow has more than one webhook trigger. Pass --node <nodeId>.",
                EXIT.failed,
              );
            }
            const info = {
              workflowId: wf.id,
              name: wf.name,
              nodeId: node.id,
              routeId: node.config?.routeId ?? null,
              path: node.config?.routeId ? `/botkins/v1/webhooks/${node.config.routeId}` : null,
              authMode: node.config?.authMode ?? "legacy",
              hasSecret: Boolean(node.config?.hasSecret),
            };
            context.print(info, (w) =>
              [
                `${safe(w.name)} (${w.nodeId})`,
                `Path: ${w.path ?? "(pending)"}`,
                `Auth: ${w.authMode}`,
                `Secret: ${w.authMode === "none" ? "not used (no authentication)" : w.hasSecret ? "configured in vault" : "not set"}`,
              ].join("\n"),
            );
            return;
          }
          let providedSecret;
          if (wantsSecret) {
            providedSecret = await secret(context, "Webhook secret (not shown): ");
          }
          const res = await context.client.call("workflows.webhook", id, {
            ...(nodeId ? { nodeId } : {}),
            ...(authMode !== undefined ? { authMode } : {}),
            ...(providedSecret !== undefined ? { secret: providedSecret } : {}),
          });
          context.print(res, (w) =>
            [
              `Updated webhook trigger on ${safe(w.name)} (${w.nodeId}).`,
              `Path: ${w.path ?? "(pending)"}`,
              `Auth: ${w.authMode}`,
              `Secret: ${w.authMode === "none" ? "not used (anyone with the URL can start this workflow)" : w.hasSecret ? "configured in vault" : "not set"}`,
            ].join("\n"),
          );
        },
      },
    },
  },
};

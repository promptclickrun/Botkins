// Standalone hooks from the command line (cli/commands/index.mjs adds them). A hook is a person's own
// shell command for one event of a chat (desktop/hooks.mjs), run on this computer as the user that
// runs Botkins. So every command that saves a command, makes one run for more bots, switches one on,
// runs one now or installs one from a marketplace shows the whole command first, on standard error
// (also with --json), and needs a yes: an answer at a terminal, or --yes. A hook from a marketplace
// needs more: --yes with the --token that `hooks market show` printed, so the caller looked at it.
//
// A bot's shell has BOTKINS_BOT_ID or BOTKINS_BOT_SHELL set. A bot does not add, change, switch on, test or install a
// hook from here: its hook tools put the whole command on a card and ask the person.
import { readFileSync } from "node:fs";
import { ago, CliError, EXIT, table, usage } from "../output.mjs";
import { confirm, readAll } from "./input.mjs";
import { safe, shellWord } from "./tools.mjs";
import { EVENTS } from "../../desktop/plugin-reading.mjs";
import { inBotShell } from "../../desktop/terminal/reach.mjs";

const EVENT_NAMES = Object.keys(EVENTS);
const TOOL_EVENTS = ["preToolUse", "postToolUse", "postToolUseFailure"];
const YES = { yes: { type: "boolean", about: "Don't ask first. Give it only after the person saw the whole command" } };
const show = (context, text) => void context.stderr.write(text + "\n");
const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
const word = (hook) => shellWord(hook.id, "<its id>");
const list = (text) => [...new Set(String(text).split(/[,\n]/).map((part) => part.trim()).filter(Boolean))];
const plural = (n, unit) => n + " " + unit + (n === 1 ? "" : "s");

/** A bot's shell is refused, with the tool that asks the person. */
function notForBots(context, tool) {
  // BOTKINS_BOT_ID is set by the Botkins harness; the launcher on every bot's PATH sets BOTKINS_BOT_SHELL on all of them.
  if (context.env.BOTKINS_BOT_ID || inBotShell(context.env)) throw new CliError("A hook runs a shell command on this computer, so a bot does not do this from the command line. Use the " + tool + " tool: it shows the person the whole command and asks.", EXIT.failed, "NOT_FOR_BOTS");
}

const botsLine = (hook) => (hook.bots === "all" ? "every bot, also new ones" : hook.botNames?.length ? hook.botNames.map(safe).join(", ") : "no bot");
const conditionsLine = (conditions) => [conditions?.tools?.length && "tools " + conditions.tools.map(safe).join(", "), conditions?.files?.length && "files " + conditions.files.map(safe).join(", ")].filter(Boolean).join("; ");
/** The command whole, each line shown safely and indented. */
const commandLines = (command, pad = "    ") => String(command).split(/\r?\n/).map((line) => pad + safe(line));
const stateOf = (hook) => (hook.enabled === false ? "off" : "on");
const outcomeOf = (run) => ({ ok: "ran", failed: "failed", timedOut: "timed out", error: "couldn't start", skipped: "skipped" })[run.outcome] ?? safe(run.outcome);

/** A hook whole, as `hooks show` prints it and as a review shows it before a yes. */
const hookLines = (hook) => [
  "Event: " + safe(hook.event),
  "Only for: " + (conditionsLine(hook.conditions) || "every " + (TOOL_EVENTS.includes(hook.event) ? "tool call" : "time")),
  "Bots: " + botsLine(hook),
  "Time limit: " + hook.timeoutSec + " s",
  "Command (runs on this computer, as the user that runs Botkins, in the chat's folder):",
  ...commandLines(hook.command),
];
const hookText = (hook) =>
  [
    safe(hook.name) + "   " + hook.id,
    ...(hook.description ? [safe(hook.description)] : []),
    "State: " + stateOf(hook),
    ...(hook.source ? ["From: " + safe(hook.source.listing) + " " + safe(hook.source.version)] : []),
    ...hookLines(hook),
    "Runs kept: " + (hook.runCount ?? 0) + (hook.lastRun ? ", the last " + ago(hook.lastRun.started) + ": " + outcomeOf(hook.lastRun) : ""),
  ].join("\n");

/** The hook as it will be, before a yes. */
const reviewText = (review, adding) =>
  [
    adding ? "This hook runs a shell command on this computer at each matching event of a chat. It will be saved as:" : "This changes a hook that runs a shell command on this computer. After the change it is:",
    "  Name: " + safe(review.name),
    ...(review.description ? ["  About: " + safe(review.description)] : []),
    "  State: " + stateOf(review),
    ...(adding ? [] : ["  Changes: " + review.changes.join(", ")]),
    ...hookLines(review).map((line) => "  " + line),
  ].join("\n");

/** The command, from --command, --command-file or standard input (the word "-"); undefined when none is given. */
async function commandFrom(context) {
  const o = context.options;
  const stdin = context.args.includes("-") || o["command-file"] === "-";
  const ways = [o.command !== undefined, o["command-file"] !== undefined, context.args.includes("-")].filter(Boolean).length;
  if (ways > 1) throw usage("Give the command one way: --command <text>, --command-file <path>, or - for standard input.");
  if (!ways) return undefined;
  let text = o.command;
  if (text === undefined) {
    if (stdin) {
      // Standard input that holds the command cannot also answer the question.
      if (!o.yes) throw usage("The command comes from standard input, which cannot also answer the question. Show the person the command, then give --yes.");
      text = await readAll(context.stdin);
    } else {
      try {
        text = readFileSync(o["command-file"], "utf8");
      } catch (error) {
        throw new CliError("The command file " + o["command-file"] + " can't be read: " + error.message);
      }
    }
    text = text.replace(/\r?\n$/, "");
  }
  if (!text.trim()) throw usage("The command is empty.");
  return text;
}

/** The fields of a hook that the options give. `before` is the hook an edit starts from. */
async function fieldsFrom(context, before) {
  const o = context.options;
  if (o.bot?.length && o["all-bots"]) throw usage("Give --bot or --all-bots, not both.");
  if (o["clear-conditions"] && (o.tools !== undefined || o.files !== undefined)) throw usage("Give --tools and --files, or --clear-conditions, not both.");
  const command = await commandFrom(context);
  let timeoutSec;
  if (o.timeout !== undefined) {
    timeoutSec = Number(o.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec < 0.25 || timeoutSec > 30) throw usage("--timeout is a number of seconds from 0.25 to 30.");
  }
  const conditions =
    o["clear-conditions"] ? null
    : o.tools !== undefined || o.files !== undefined
      ? Object.fromEntries(Object.entries({ tools: o.tools !== undefined ? list(o.tools) : before?.conditions?.tools, files: o.files !== undefined ? list(o.files) : before?.conditions?.files }).filter(([, value]) => value?.length))
      : undefined;
  return {
    ...(o.name !== undefined && { name: o.name }),
    ...(o.description !== undefined && { description: o.description || null }),
    ...(o.event !== undefined && { event: o.event }),
    ...(command !== undefined && { command }),
    ...(conditions !== undefined && { conditions: conditions && Object.keys(conditions).length ? conditions : null }),
    ...(o["all-bots"] && { bots: "all" }),
    ...(o.bot?.length && { bots: o.bot }),
    ...(timeoutSec !== undefined && { timeoutSec }),
    ...(o.off && { enabled: false }),
  };
}

const HOOK_OPTIONS = {
  name: { type: "string", value: "text", about: "The hook's name (up to 80 characters)" },
  description: { type: "string", value: "text", about: "One line about what it does" },
  event: { type: "string", value: "event", about: "When it runs: " + EVENT_NAMES.join(", ") },
  command: { type: "string", value: "text", about: "The shell command that runs (up to 4,000 characters)" },
  "command-file": { type: "string", value: "path", about: "Read the command from a file. \"-\" reads standard input" },
  tools: { type: "string", value: "a,b", about: "For a tool event: only for these tools (names or patterns such as edit,write)" },
  files: { type: "string", value: "patterns", about: "For a tool event: only when the call names a file that matches, such as '*.ts,src/**'" },
  bot: { type: "string", multiple: true, value: "bot", about: "Only for this bot (its name or id). Give it again for each one" },
  "all-bots": { type: "boolean", about: "For every bot, also new ones (the usual way)" },
  timeout: { type: "string", value: "sec", about: "Stop the command after this many seconds, 0.25 to 30 (10)" },
  off: { type: "boolean", about: "Save it switched off" },
};
const HOOK_USAGE = "[--name <text>] [--description <text>] [--event <event>] [--command <text> | --command-file <path> | -] [--tools <a,b>] [--files <patterns>] [--bot <bot>]… [--all-bots] [--timeout <sec>] [--off]";
const HOOK_DETAILS =
  "The events: " + EVENT_NAMES.join(", ") + ". --tools and --files are only for the tool events (" + TOOL_EVENTS.join(", ") + "). The command runs in your shell, in the chat's folder, with your PATH and home folder and none of Botkins' own keys. It gets the event as JSON on standard input and can answer with a JSON object on standard output. The whole command is shown first, and you are asked; with no terminal it needs --yes. A bot cannot do this from the command line: its hook_add and hook_update tools ask the person.";

/** Asks after showing; the refusal says what to give. */
async function agreed(context, question) {
  if (!(await confirm(context, question))) {
    context.note("Nothing was changed.");
    return false;
  }
  return true;
}

const marketText = (preview) =>
  [
    safe(preview.name) + " " + safe(preview.version) + "   " + safe(preview.id),
    ...(preview.summary ? [safe(preview.summary)] : []),
    "From " + safe(preview.marketplaceName) + " at " + safe(preview.commit) + (preview.author ? ", by " + safe(preview.author) : "") + (preview.license ? ", license " + safe(preview.license) : ""),
    ...(preview.installed?.length ? ["Installed here: " + preview.installed.map((row) => row.id + " " + safe(row.version) + (row.enabled ? "" : " (off)")).join(", ")] : []),
    ...(preview.hook.description ? [safe(preview.hook.description)] : []),
    ...hookLines({ ...preview.hook, bots: "all" }).filter((line) => !line.startsWith("Bots: ")),
  ].join("\n");

export const hooksCommands = {
  hooks: {
    summary: "List, add and test hooks: your own shell commands that run at a chat's events",
    details: "A hook runs a shell command on this computer at one event of a chat: before or after a tool runs, when a message is sent, when the bot finishes, and more. Make one with `hooks add`, try it with `hooks test`, and see why it failed with `hooks runs`.",
    commands: {
      list: {
        summary: "List the hooks on this computer",
        usage: "botkins hooks list",
        async run(context) {
          context.print(await context.client.call("hooks.list"), (all) =>
            all.hooks.length
              ? table(["NAME", "EVENT", "ONLY FOR", "BOTS", "STATE", "LAST RUN", "ID"], all.hooks.map((hook) => [safe(hook.name), hook.event, conditionsLine(hook.conditions), hook.bots === "all" ? "all" : botsLine(hook), stateOf(hook), hook.lastRun ? outcomeOf(hook.lastRun) + ", " + ago(hook.lastRun.started) : "never", hook.id]))
              : "No hooks yet. Add one with `botkins hooks add`.",
          );
        },
      },
      show: {
        summary: "Show one hook whole: its event, conditions, bots and the command that runs",
        usage: "botkins hooks show <hook>",
        async run(context) {
          context.print(await context.client.call("hooks.get", one(context, "Name the hook (its id or name).")), hookText);
        },
      },
      add: {
        summary: "Add a hook: a shell command that runs at an event of a chat",
        usage: "botkins hooks add --name <text> --event <event> (--command <text> | --command-file <path> | -) [--description <text>] [--tools <a,b>] [--files <patterns>] [--bot <bot>]… [--all-bots] [--timeout <sec>] [--off] [--yes]",
        arguments: [],
        options: { ...HOOK_OPTIONS, ...YES },
        details: HOOK_DETAILS + " Without --bot it is for every bot.",
        async run(context) {
          notForBots(context, "hook_add");
          if (context.args.some((arg) => arg !== "-")) throw usage("Give the name with --name. The only word a hook takes is - for a command on standard input.");
          const o = context.options;
          if (o.name === undefined) throw usage("Give the hook a name: --name <text>.");
          if (o.event === undefined) throw usage("Say when it runs: --event <event>, one of " + EVENT_NAMES.join(", ") + ".");
          const data = await fieldsFrom(context);
          if (data.command === undefined) throw usage("Give the command: --command <text>, --command-file <path>, or - to read standard input.");
          const review = await context.client.call("hooks.review", null, data);
          show(context, reviewText(review, true));
          if (!(await agreed(context, "Save this hook?"))) return EXIT.failed;
          context.print(await context.client.call("hooks.create", data, { agreed: true }), (hook) => "Added " + safe(hook.name) + " (" + hook.id + "). It is " + stateOf(hook) + ". Try it with `botkins hooks test " + word(hook) + "`.");
        },
      },
      edit: {
        summary: "Change a hook",
        usage: "botkins hooks edit <hook> " + HOOK_USAGE + " [--clear-conditions] [--yes]",
        arguments: [{ name: "hook", required: true }],
        options: { ...HOOK_OPTIONS, "clear-conditions": { type: "boolean", about: "Take the tool and file conditions away" }, ...YES },
        details: "Only what you name changes. A change to what runs (the command, the event, the conditions, the time limit), more bots, or a hook that goes on shows the whole hook as it will be and asks. " + HOOK_DETAILS,
        async run(context) {
          notForBots(context, "hook_update");
          const refs = context.args.filter((arg) => arg !== "-");
          if (refs.length !== 1) throw usage("Name the hook (its id or name).");
          const before = await context.client.call("hooks.get", refs[0]);
          const patch = await fieldsFrom(context, before);
          if (!Object.keys(patch).length) throw usage("Say what to change. `botkins help hooks edit` lists the options.");
          const review = await context.client.call("hooks.review", before.id, patch);
          if (!review.changes.length) return void context.print({ ...review, saved: false }, () => "Nothing changes: the hook is already so.");
          show(context, reviewText(review, false));
          if (review.asks && !(await agreed(context, "Save this change?"))) return EXIT.failed;
          context.print(await context.client.call("hooks.update", before.id, patch, { agreed: review.asks }), (hook) => "Saved " + safe(hook.name) + ".");
        },
      },
      enable: {
        summary: "Switch a hook on",
        usage: "botkins hooks enable <hook> [--yes]",
        options: YES,
        details: "The hook is shown whole before it goes on, and you are asked; with no terminal it needs --yes.",
        async run(context) {
          notForBots(context, "hook_update");
          const hook = await context.client.call("hooks.get", one(context, "Name the hook (its id or name)."));
          if (hook.enabled) return void context.print(hook, () => safe(hook.name) + " is on.");
          show(context, ["This switches on a hook that runs a shell command on this computer:", hookText(hook)].join("\n"));
          if (!(await agreed(context, "Switch it on?"))) return EXIT.failed;
          context.print(await context.client.call("hooks.setEnabled", hook.id, true, { agreed: true }), (now) => safe(now.name) + " is on.");
        },
      },
      disable: {
        summary: "Switch a hook off, and keep it",
        usage: "botkins hooks disable <hook>",
        async run(context) {
          notForBots(context, "hook_disable");
          context.print(await context.client.call("hooks.setEnabled", one(context, "Name the hook (its id or name)."), false), (now) => safe(now.name) + " is off.");
        },
      },
      remove: {
        summary: "Remove a hook with its run history",
        usage: "botkins hooks remove <hook> [--yes]",
        options: YES,
        details: "This cannot be undone. A hook you only want to stop is switched off: `botkins hooks disable`.",
        async run(context) {
          notForBots(context, "hook_delete");
          const hook = await context.client.call("hooks.get", one(context, "Name the hook (its id or name)."));
          show(context, "This removes the hook " + JSON.stringify(safe(hook.name)) + " (" + hook.id + ") with its run history and its data folder.");
          if (!(await confirm(context, "Remove it?"))) return EXIT.failed;
          context.print(await context.client.call("hooks.remove", hook.id, { agreed: true }), (gone) => "Removed " + safe(gone.name) + ".");
        },
      },
      test: {
        summary: "Run a hook once now with a sample event of its kind",
        usage: "botkins hooks test <hook> [--yes]",
        options: YES,
        details: "The command runs once on this computer, in the hook's own data folder, with a sample event; nothing goes to a chat. It is shown first and you are asked; with no terminal it needs --yes. The command ends with 1 when the hook did not run well.",
        async run(context) {
          notForBots(context, "hook_test");
          const hook = await context.client.call("hooks.get", one(context, "Name the hook (its id or name)."));
          show(context, ["This runs the hook " + JSON.stringify(safe(hook.name)) + " once now, with a sample " + safe(hook.event) + " event:", ...commandLines(hook.command)].join("\n"));
          if (!(await agreed(context, "Run it?"))) return EXIT.failed;
          const result = await context.client.call("hooks.test", hook.id, { agreed: true });
          context.print(result, (done) =>
            [
              safe(done.name) + ": " + outcomeOf(done) + " in " + done.ms + " ms" + (done.code != null ? ", exit code " + done.code : ""),
              ...(done.note ? [safe(done.note)] : []),
              ...(done.result ? ["Answer: " + safe(JSON.stringify(done.result))] : []),
              ...(done.error ? ["Error output:", ...commandLines(done.error)] : []),
            ].join("\n"),
          );
          return result.outcome === "ok" ? EXIT.ok : EXIT.failed;
        },
      },
      runs: {
        summary: "List a hook's latest runs: how each ended, and why one failed",
        usage: "botkins hooks runs <hook> [--limit <n>]",
        options: { limit: { type: "string", value: "n", about: "How many runs, 1 to 50 (50)" } },
        details: "Newest first. A failed run keeps the end of its error output, with secrets replaced by [redacted].",
        async run(context) {
          const ref = one(context, "Name the hook (its id or name).");
          const limit = context.options.limit === undefined ? undefined : Number(context.options.limit);
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) throw usage("--limit is a whole number from 1 to 50.");
          context.print(await context.client.call("hooks.runs", ref, ...(limit === undefined ? [] : [limit])), (done) =>
            done.runs.length
              ? table(["WHEN", "OUTCOME", "TRIGGER", "EVENT", "TOOL", "TIME", "WHAT IT DID"], done.runs.map((run) => [ago(run.started), outcomeOf(run), run.trigger, run.event, safe(run.toolName ?? ""), run.ms + " ms", safe(run.result ?? run.note ?? run.error?.split("\n").at(-1) ?? "").slice(0, 60)]))
              : "This hook has not run yet.",
          );
        },
      },
      market: {
        summary: "Look at and install hooks that a marketplace lists",
        commands: {
          show: {
            summary: "Show a marketplace's hook whole, with the token that installs exactly this",
            usage: "botkins hooks market show <listing-id>",
            details: "The listing id is name@marketplace, from `botkins marketplace list`. It prints the whole command and a token that `hooks market install --yes --token <token>` takes, for 10 minutes.",
            async run(context) {
              const id = one(context, "Name the hook by its listing id (name@marketplace).");
              const preview = await context.client.call("market.hookPreview", id);
              context.print(preview, (p) => [marketText(p), "Token: " + p.token + "   (good for 10 minutes)", "Install exactly this: `botkins hooks market install --yes --token " + p.token + " -- " + shellWord(p.id, "<its id>") + "`"].join("\n"));
            },
          },
          install: {
            summary: "Install a hook from a marketplace, for every bot or the ones you choose",
            usage: "botkins hooks market install <listing-id> [--bot <bot>]… [--all-bots] [--off] [--revision <commit>] [--token <token>] [--yes]",
            options: {
              bot: HOOK_OPTIONS.bot,
              "all-bots": HOOK_OPTIONS["all-bots"],
              off: { type: "boolean", about: "Install it switched off" },
              revision: { type: "string", value: "commit", about: "At a terminal: the catalog commit that you looked at. The hook is refused when the catalog is another one now" },
              token: { type: "string", value: "token", about: "The token that `botkins hooks market show` printed: what you looked at. --yes needs it" },
              yes: { type: "boolean", about: "Don't ask first. Needs --token" },
            },
            asks: "--yes --token",
            details: "At a terminal the whole command is shown and you are asked. A caller that cannot be asked looks first with `botkins hooks market show <listing-id>`, then gives `--yes --token <its token>`: what is installed is what was shown. `--yes` alone is refused, also at a terminal. Nothing runs when it is installed.",
            async run(context) {
              notForBots(context, "hook_add");
              const id = one(context, "Name the hook by its listing id (name@marketplace).");
              const o = context.options;
              if (o.bot?.length && o["all-bots"]) throw usage("Give --bot or --all-bots, not both.");
              const look = "Look at it first: `botkins hooks market show -- " + shellWord(id, "<its id>") + "`. Then give the token that it prints: `botkins hooks market install --yes --token <token> -- " + shellWord(id, "<its id>") + "`.";
              if (o.yes && o.token === undefined) throw usage("--yes needs --token for a hook. " + look);
              if (o.token !== undefined && !o.yes) throw usage("--token goes with --yes.");
              if (o.token !== undefined && o.revision !== undefined) throw usage("The token names what you looked at: give --token or --revision, not both.");
              // Bots are sent only when the person chose them: an update keeps the installed hook's bots, a new install is for every bot.
              const options = { ...(o.bot?.length ? { bots: o.bot } : o["all-bots"] ? { bots: "all" } : {}), ...(o.off && { enabled: false }) };
              const forLines = ["Bots: " + (o.bot?.length ? o.bot.map(safe).join(", ") : o["all-bots"] ? "every bot, also new ones" : "every bot, also new ones (an update keeps the bots it has)"), ...(o.off ? ["It is installed switched off."] : [])];
              let token = o.token;
              const keepBots = (preview) => {
                // A service that doesn't say which bots the installed hook runs for can't keep them: an update would widen it.
                if (preview.installed?.length && preview.installed[0].bots === undefined && options.bots === undefined) throw new CliError("This service can't keep the installed hook's bots on an update. Update Botkins, or give --bot or --all-bots.");
              };
              // With --yes, the listing is read once to see whether this is an update (the token still decides what is installed).
              if (o.yes && options.bots === undefined) keepBots(await context.client.call("market.hookPreview", id));
              if (!o.yes) {
                // The token installs exactly what was shown: a new look here gives the one that this person sees now.
                const preview = await context.client.call("market.hookPreview", id);
                keepBots(preview);
                show(context, [marketText(preview), ...forLines].join("\n"));
                if (o.revision !== undefined && o.revision !== preview.commit) throw new CliError("The catalog changed after you looked at it. " + look);
                if (!context.stdin.isTTY || context.json) throw usage("This hook runs a shell command on this computer. " + look);
                if (!(await confirm(context, "Install it and let it run this command at each " + safe(preview.hook.event) + " event?"))) return EXIT.failed;
                token = preview.token;
              } else show(context, ["Installing the hook " + safe(id) + " that `hooks market show` printed with this token.", ...forLines].join("\n"));
              context.print(await context.client.call("market.hookInstall", token, { ...options, agreed: true }), (hook) => "Installed " + safe(hook.name) + " (" + hook.id + "). It is " + stateOf(hook) + ". Try it with `botkins hooks test " + word(hook) + "`.");
            },
          },
        },
      },
    },
  },
};

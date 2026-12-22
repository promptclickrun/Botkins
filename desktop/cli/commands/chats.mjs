// Chats: the commands (cli/commands/index.mjs adds them).
// `chatsCommands` maps a top-level word to a group `{ summary, commands }`. A group whose word is there
// already (`bots`, `routines`, `providers`, …) gets these commands added to its own.
//
// `botkins chats` keeps the chats that the Chats page of the window shows: rename, delete, fork, flags,
// the project, group chats, the waiting messages and the sections. To talk to a bot is `botkins chat`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ago, CliError, EXIT, table, usage } from "../output.mjs";
import { confirm, readAll } from "./input.mjs";
import { approvalAction } from "./workspace.mjs";
import { safe } from "./tools.mjs";

const YES = { yes: { type: "boolean", about: "Don't ask first" } };
const YOLO_YES = { yes: { type: "boolean", about: "Don't ask first. Needed for --mode yolo when there is no terminal" } };
const CHAT = "Name the chat (its id, or its title or the start of it).";
const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
/** The chat's name as a sentence shows it: its title, and its id. */
const named = (chat) => JSON.stringify(safe(chat.title)) + " (" + chat.id + ")";
const state = (chat) => [chat.working && "working", chat.pinned && "pinned", chat.archived && "archived", chat.unread && "unread", chat.topicChannel ? "channel" : chat.group && "group"].filter(Boolean).join(", ");
/**
 * What yolo mode gives, shown before the yes: the chat, the project and its folder, and what the mode does.
 * It goes to standard error whatever --yes and --json say, as the text of a plugin that runs commands does.
 */
const yoloText = (look) =>
  [
    "Yolo mode for this chat:",
    "  Chat: " + named(look),
    "  Project: " + (look.project ? JSON.stringify(safe(look.project)) + " (" + look.projectId + ")" : "none"),
    "  Folder: " + (look.folder ? JSON.stringify(safe(look.folder)) : "none" + (look.project ? ". A project with no folder takes no mode, so the chat stays in the mode default" : "")),
    "Each request of the bot in this chat gets a yes with no question, but for one that leaves the sandbox.",
  ].join("\n");
/** A chat as a few lines. */
const chatText = (chat) =>
  [
    safe(chat.title) + "   " + chat.id,
    chat.hostName ? "Host: " + safe(chat.hostName) : null,
    chat.topicChannel
      ? "With: " + chat.bots.map((name, i) => safe(name ?? "a bot that is gone") + (i === 0 ? " (Lead)" : "")).join(", ")
      : "With: " + (chat.group ? chat.bots.map((name) => safe(name ?? "a bot that is gone")).join(", ") + " (a group chat)" : safe(chat.bot ?? "a bot that is gone")),
    chat.topicChannel?.purpose ? "Purpose: " + safe(chat.topicChannel.purpose) : null,
    "Messages: " + chat.messages + (state(chat) ? "   (" + state(chat) + ")" : ""),
    chat.project ? "Project: " + safe(chat.project) + " (" + chat.mode + ")" : chat.mode !== "default" ? "Mode: " + chat.mode : null,
    ...(chat.forks ?? []).map(f => (f.id === chat.activeFork ? "Active fork: " : "Fork: ") + f.name + " (" + f.id + ")"),
    chat.section ? "Section: " + safe(chat.section) : null,
    chat.time ? "Last used: " + ago(chat.time) : null,
    chat.latestTurn ? "Latest turn: " + chat.latestTurn.id + (chat.latestTurn.status ? " (" + safe(chat.latestTurn.status) + ")" : "") : null,
  ]
    .filter(Boolean)
    .join("\n");
/** The text of an argument, a file or standard input: a long text is never only a word of the command line. */
async function textFrom(context, words, { what, file }) {
  if (file !== undefined) {
    if (words.length) throw usage("Give the " + what + " as words, or with --file, not both.");
    if (file === "-") return readAll(context.stdin);
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      throw new CliError("The file " + file + " can't be read: " + error.message);
    }
  }
  if (words.length === 1 && words[0] === "-") return readAll(context.stdin);
  return words.join(" ");
}
const sectionText = (list) => (list.sections.length ? table(["SECTION", "CHATS", "ID"], list.sections.map((section) => [safe(section.name), section.chats, section.id])) + "\n" + list.without + " chat" + (list.without === 1 ? " is" : "s are") + " in no section." : "No sections yet. Add one with `botkins chats sections add <name>`.");

const sections = {
  summary: "Group your chats in sections, as on the Chats page",
  details: "A section is your own way to group chats. It changes nothing about a chat, and nobody else sees it. The phone link keeps the sections, and a paired phone shows the same ones. Deleting a section keeps its chats: they are in no section then.",
  commands: {
    list: {
      summary: "List the sections in their order",
      usage: "botkins chats sections list",
      async run(context) {
        context.print(await context.client.call("chats.sections"), sectionText);
      },
    },
    add: {
      summary: "Add a section at the end of the list",
      usage: "botkins chats sections add <name>…",
      async run(context) {
        if (!context.args.length) throw usage("Give the section a name.");
        context.print(await context.client.call("chats.sections.add", context.args.join(" ")), (section) => "Added the section " + JSON.stringify(safe(section.name)) + ".");
      },
    },
    rename: {
      summary: "Give a section another name",
      usage: "botkins chats sections rename <section> <name>…",
      async run(context) {
        const [ref, ...name] = context.args;
        if (!ref || !name.length) throw usage("Name the section (its name or id), then give it the new name.");
        context.print(await context.client.call("chats.sections.rename", ref, name.join(" ")), (section) => "The section is called " + JSON.stringify(safe(section.name)) + " now.");
      },
    },
    delete: {
      summary: "Delete a section and keep its chats",
      usage: "botkins chats sections delete <section> [--yes]",
      options: YES,
      async run(context) {
        const ref = one(context, "Name the section (its name or id).");
        if (!(await confirm(context, "Delete the section " + JSON.stringify(safe(ref)) + "? Its chats stay, in no section."))) return EXIT.failed;
        context.print(await context.client.call("chats.sections.delete", ref), (gone) => "Deleted the section " + JSON.stringify(safe(gone.name)) + ".");
      },
    },
    order: {
      summary: "Put the sections in an order",
      usage: "botkins chats sections order <section>…",
      details: "Name the sections in the order you want. A section that you do not name keeps its place after the named ones.",
      async run(context) {
        if (!context.args.length) throw usage("Name the sections in the order you want.");
        context.print(await context.client.call("chats.sections.order", context.args), (list) => list.map((section, index) => index + 1 + ". " + safe(section.name)).join("\n"));
      },
    },
    set: {
      summary: "Put a chat in a section, or in none",
      usage: "botkins chats sections set <chat> [<section>] [--none]",
      options: { none: { type: "boolean", about: "Take the chat out of its section" } },
      async run(context) {
        const [ref, to, ...more] = context.args;
        if (!ref) throw usage(CHAT);
        if (more.length || (to === undefined) === (context.options.none !== true)) throw usage("Name one section, or give --none.");
        context.print(await context.client.call("chats.sections.set", ref, context.options.none ? null : to), (done) => (done.section ? "Put " + named(done) + " in the section " + JSON.stringify(safe(done.section)) + "." : named(done) + " is in no section."));
      },
    },
  },
};

const WORKER = "Name the worker by its id, or the start of it (`botkins workers list` shows them).";
const workerState = { running: "running", waiting: "waiting on you", done: "done", failed: "failed", stopped: "stopped" };
const elapsed = (child) => {
  const seconds = Math.max(0, Math.round(((child.finished ?? Date.now()) - child.started) / 1000));
  return seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m " + (seconds % 60) + "s" : Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m";
};
/** One worker in full, as a few lines and then its steps and its result. */
const workerText = (child) =>
  [
    safe(child.label) + "   " + child.id,
    "Kind: " + child.kind + (child.host ? " on " + safe(child.host) : ""),
    "Status: " + (workerState[child.status] ?? child.status) + " (" + elapsed(child) + ")",
    child.model ? "Model: " + safe(child.model) : null,
    "Chat: " + child.chatId,
    child.detail ? "Detail: " + safe(child.detail) : null,
    child.prompt ? "\nTask:\n" + safe(child.prompt) : null,
    child.log?.length ? "\nSteps:\n" + child.log.map((step) => "  " + safe(step.status ?? "") + "  " + safe(step.label)).join("\n") : null,
    child.result ? "\nResult:\n" + safe(child.result) : null,
  ]
    .filter((line) => line !== null)
    .join("\n");

const workers = {
  summary: "See, message and stop subagents, teammates and MCP tasks",
  details: "A bot's subagents (subagent_run) and the teammates it asks (ask_teammate) can keep working after the bot's reply. These commands list the ones that run now or ended in the last day, show one in full, and stop one.",
  commands: {
    list: {
      summary: "List the workers that run now or ended lately",
      usage: "botkins workers list [--chat <chat>]",
      options: { chat: { type: "string", value: "chat", about: "Only the workers of this chat" } },
      async run(context) {
        if (context.args.length) throw usage("Give no words. Use --chat to see one chat's workers.");
        context.print(await context.client.call("workers.list", context.options.chat ?? null), (list) =>
          list.length ? table(["ID", "KIND", "STATUS", "TIME", "LABEL", "LATEST"], list.map((child) => [child.id, child.kind, workerState[child.status] ?? child.status, elapsed(child), safe(child.label), safe(child.latest?.label ?? child.intent ?? "")])) : "No subagent or teammate worker ran lately.",
        );
      },
    },
    show: {
      summary: "Show one worker: its task, its steps and its result",
      usage: "botkins workers show <id>",
      async run(context) {
        context.print(await context.client.call("workers.show", one(context, WORKER)), workerText);
      },
    },
    message: {
      summary: "Write to a subagent",
      usage: "botkins workers message <id> <text>…",
      arguments: [{ name: "id", required: true }, { name: "text", required: true, many: true }],
      details: "While the subagent works, the message steers it when its harness takes one mid-turn; otherwise it waits for the turn to end. After it finished, the message continues it and its new answer goes back to the chat that started it. Teammates, tasks and router workers do not take messages.",
      async run(context) {
        const words = context.args.slice(1).join(" ").trim();
        if (!words) throw usage(WORKER + " Then give the message.");
        context.print(await context.client.call("workers.message", context.args[0], words), (done) =>
          (done.delivery === "steer" ? "Steered " : done.delivery === "queue" ? "Queued for " : "Continued ") + safe(done.label) + " (" + done.id + ").");
      },
    },
    stop: {
      summary: "Stop a worker that runs",
      usage: "botkins workers stop <id>",
      details: "The chat that started it goes on. For an MCP task this requests cancellation. Check the final status with workers show.",
      async run(context) {
        context.print(await context.client.call("workers.stop", one(context, WORKER)), (done) => (done.stopRequested ? "Requested stop for " : "Stopped ") + safe(done.label) + " (" + done.id + ").");
      },
    },
  },
};

export const chatsCommands = {
  workers,
  chats: {
    summary: "Manage chats: rename, fork, delete, group chats, waiting messages and sections",
    details: "To talk to a bot, use `botkins chat`. A chat is named by its id, or by its title: all of it, or the start of it when only one chat starts so. `botkins chats list` shows both.",
    commands: {
      list: {
        summary: "List the chats, newest first",
        usage: "botkins chats list [--bot <bot>]",
        options: { bot: { type: "string", value: "bot", about: "Only this bot's chats" } },
        async run(context) {
          context.print(await context.client.call("chats.list", { ...(context.options.bot !== undefined && { bot: context.options.bot }) }), (list) => {
            if (!list.length) return "There are no chats.";
            const withHost = list.some((chat) => chat.hostName);
            return withHost
              ? table(["TITLE", "HOST", "WITH", "STATE", "SECTION", "ID"], list.map((chat) => [safe(chat.title), safe(chat.hostName ?? ""), chat.group ? chat.bots.map((name) => safe(name ?? "?")).join(", ") : safe(chat.bot ?? "?"), state(chat), safe(chat.section ?? ""), chat.id]))
              : table(["TITLE", "WITH", "STATE", "SECTION", "ID"], list.map((chat) => [safe(chat.title), chat.group ? chat.bots.map((name) => safe(name ?? "?")).join(", ") : safe(chat.bot ?? "?"), state(chat), safe(chat.section ?? ""), chat.id]));
          });
        },
      },
      search: {
        summary: "Search the messages of every chat, on every harness",
        usage: "botkins chats search <words>… [--bot <bot>] [--chat <chat>] [--since <date>] [--before <date>] [--role user|assistant] [--limit <n>]",
        details: "Every word must appear in a message; put a phrase in quotes to keep it whole. Results are best and newest first, with the chat, the message's index and a snippet.",
        options: {
          bot: { type: "string", value: "bot", about: "Only this bot's chats" },
          chat: { type: "string", value: "chat", about: "Only this chat" },
          since: { type: "string", value: "date", about: "Only messages from this ISO 8601 date on" },
          before: { type: "string", value: "date", about: "Only messages before this ISO 8601 date" },
          role: { type: "string", value: "user|assistant", about: "Only the person's messages, or only the bots'" },
          limit: { type: "string", value: "n", about: "How many results (1 to 30, default 10)" },
        },
        async run(context) {
          if (!context.args.length) throw usage("Give some words to search for.");
          const o = context.options;
          const limit = o.limit === undefined ? undefined : Number(o.limit);
          if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 30)) throw usage("--limit is a number from 1 to 30.");
          const found = await context.client.call("chats.search", context.args.join(" "), {
            ...(o.bot !== undefined && { bot: o.bot }),
            ...(o.chat !== undefined && { chat: o.chat }),
            ...(o.since !== undefined && { since: o.since }),
            ...(o.before !== undefined && { before: o.before }),
            ...(o.role !== undefined && { role: o.role }),
            ...(limit !== undefined && { limit }),
          });
          context.print(found, (r) =>
            r.results.length
              ? r.results.map((hit) => safe(hit.title) + "  (" + hit.chatId + " #" + hit.index + ", " + hit.role + (hit.time ? ", " + ago(Date.parse(hit.time)) : "") + ")\n  " + safe(hit.snippet)).join("\n\n") + "\n\n" + r.matches + " matching message" + (r.matches === 1 ? "" : "s") + " in " + r.chats + " chat" + (r.chats === 1 ? "" : "s") + "."
              : "No messages match.",
          );
        },
      },
      approve: {
        summary: "Approve or deny a pending request by chat id, node-job id or request id",
        usage: "botkins chats approve <id>",
        async run(context) {
          const target = one(context, "Give the chat id, node-job id or request id.");
          let pending;
          try {
            pending = await context.client.call("interactions.list");
          } catch {
            pending = undefined;
          }
          let request = Array.isArray(pending)
            ? pending.find(
                (entry) =>
                  entry.id === target ||
                  entry.chatId === target ||
                  (entry.nodeJob && entry.chatId === "node-job-" + target),
              )
            : undefined;
          if (!request && !target.startsWith("node-job-")) {
            try {
              ({ request } = await context.client.call("chat.read", target));
            } catch (error) {
              if (!Array.isArray(pending)) throw error;
            }
          }
          if (request?.kind !== "permission") throw usage("There is no pending approval for " + safe(target) + ".");
          const action = await approvalAction(context, request);
          const result = await context.client.call("chat.respond", request.id, { action }, ...(action === "deny" ? [] : [{ agreed: true, ...(request.review && { reviewed: true }) }]));
          context.print(result, "Decision recorded.");
        },
      },
      show: {
        summary: "Show one chat",
        usage: "botkins chats show <chat>",
        async run(context) {
          context.print(await context.client.call("chats.get", one(context, CHAT)), chatText);
        },
      },
      goal: {
        summary: "Show or change the goal of one chat",
        usage: "botkins chats goal <chat> [show|start|edit|pause|resume|stop] [--title <title>] [--description <text>] [--link <url>]… [--yes]",
        details: "Start and edit take the full objective. Active goals can use more model turns. Pause keeps the goal. Stop clears it and asks first. Without an action, show the goal.",
        options: {
          title: { type: "string", value: "title", about: "Goal title for start or edit" },
          description: { type: "string", value: "text", about: "What the bot should accomplish" },
          link: { type: "string", multiple: true, value: "url", about: "Repeat for each reference link" },
          ...YES,
        },
        async run(context) {
          const [ref, action = "show", ...more] = context.args;
          const { title, description, link, yes } = context.options;
          const objective = action === "start" || action === "edit";
          if (!ref || more.length || (!objective && !["show", "pause", "resume", "stop"].includes(action))) throw usage(CHAT + " Choose show, start, edit, pause, resume or stop.");
          if (objective && !title?.trim()) throw usage("Give the goal a title with --title.");
          if (!objective && (title !== undefined || description !== undefined || link)) throw usage("Only start and edit take --title, --description or --link.");
          if (yes && action !== "stop") throw usage("Only stop takes --yes.");
          if (action !== "show" && (context.env.BOTKINS_BOT_ID || context.env.BOTKINS_ROUTINE)) throw new CliError("Only a person can change a chat goal.");
          const chat = await context.client.call("chats.goalLook", ref);
          const goal = chat.chatGoal;
          if (action === "show") {
            context.print(chat, () => goal
              ? [safe(goal.title) + " (" + safe(goal.status) + ")", safe(goal.description), ...goal.links.map(safe), goal.reason && safe(goal.reason)].filter(Boolean).join("\n")
              : chat.canGoal ? "This chat has no goal." : "This chat doesn't support goals.");
            return;
          }
          if (!chat.canGoal) throw new CliError("This chat doesn't support goals.");
          if (action === "stop") {
            if (!goal) throw new CliError("This chat has no goal.");
            if (!(await confirm(context, "Stop and clear the goal " + JSON.stringify(safe(goal.title)) + " in " + named(chat) + "?"))) return EXIT.failed;
          }
          const change = { action, ...(goal && { expected: goal.revision }), ...(objective && { title, description: description ?? "", links: link ?? [] }) };
          context.print(await context.client.call("chats.goal", chat.id, chat.hostId, change, { agreed: action === "stop" }), "Goal change accepted for " + named(chat) + ".");
        },
      },
      messages: {
        summary: "Print a chat's latest messages, oldest first",
        usage: "botkins chats messages <chat> [--last <n>] [--role user|assistant]",
        options: { last: { type: "string", value: "n", about: "How many messages, 1 to 100 (10)" }, role: { type: "string", value: "role", about: "Only the person's (user) or the bot's (assistant)" } },
        details: "Each message has its index, role, text and time. Check from in --json: a bot's live update or an outside agent's message has role user but did not come from a person.",
        async run(context) {
          const ref = one(context, CHAT);
          const last = context.options.last === undefined ? undefined : Number(context.options.last);
          if (last !== undefined && (!Number.isInteger(last) || last < 1 || last > 100)) throw usage("--last is a whole number from 1 to 100.");
          const options = { ...(last !== undefined && { last }), ...(context.options.role !== undefined && { role: context.options.role }) };
          context.print(await context.client.call("chats.messages", ref, options), (view) =>
            view.messages.length ? view.messages.map((message) => "[" + message.index + "] " + (message.from ? safe(message.from.name || "Agent") + (message.from.kind === "bot" ? " (bot)" : " (external agent)") : message.role) + ": " + safe(message.text.replace(/\s+/g, " ").slice(0, 300))).join("\n") : "No messages.",
          );
        },
      },
      export: {
        summary: "Export a chat's transcript as Markdown, plain text or CSV",
        usage: "botkins chats export <chat> [--format md|txt|csv] [--output <file>] [--include-tools] [--fork <id>] [--yes]",
        options: {
          format: { type: "string", value: "md|txt|csv", about: "The file's format (md)" },
          output: { type: "string", value: "file", about: "Write the transcript to this file. Without it the transcript goes to standard output" },
          "include-tools": { type: "boolean", about: "Add each reply's tool calls as short lines under it" },
          fork: { type: "string", value: "id", about: "A Main chat's fork, by its id or its name. Without it, the active fork" },
          ...YES,
        },
        details:
          "Each message is one turn, labeled Human or Agent with the speaker's name and the time in this computer's time zone. Progress messages, tool calls, reactions and Botkins' own notes are left out; a card is one line and a file is named, not put in. A CSV has the columns index, timestamp, role, speaker, text and attachments, and starts with a byte order mark so that Excel reads it as UTF-8. --json prints the turns as data instead of the file. A file that is there already is overwritten only after a yes (--yes when there is no terminal). A new file can be read by you only.",
        async run(context) {
          const ref = one(context, CHAT);
          const o = context.options;
          if (o.format !== undefined && !["md", "txt", "csv"].includes(o.format)) throw usage("--format is md, txt or csv.");
          if (o.fork !== undefined && !String(o.fork).trim()) throw usage("--fork names a fork by its id or its name.");
          const file = await context.client.call("chats.export", ref, {
            format: o.format ?? "md",
            ...(o.fork !== undefined && { fork: o.fork }),
            ...(o["include-tools"] === true && { includeTools: true }),
          });
          const path = o.output;
          const transcript = file.transcript ?? { title: file.name, count: 0, format: file.format, text: file.text };
          if (path === undefined) {
            if (context.json) return void context.print(transcript);
            return void context.stdout.write(file.text);
          }
          if (existsSync(path) && !(await confirm(context, "Replace " + path + "?"))) return EXIT.failed;
          try {
            writeFileSync(path, file.text, { mode: 0o600 });
          } catch (error) {
            throw new CliError("The file " + path + " cannot be written: " + error.message);
          }
          const done = { name: file.name, format: file.format, saved: path, bytes: Buffer.byteLength(file.text), messages: transcript.count };
          context.print(context.json ? { ...done, transcript } : done, (saved) => "Saved " + saved.messages + " message" + (saved.messages === 1 ? "" : "s") + " of " + JSON.stringify(safe(transcript.title)) + " to " + safe(path) + ".");
        },
      },
      rename: {
        summary: "Give a chat another title",
        usage: "botkins chats rename <chat> <title>…",
        details: "A title starts with a dash only after `--`. A title is up to 120 characters.",
        async run(context) {
          const [ref, ...title] = context.args;
          if (!ref || !title.length) throw usage(CHAT + " Then give the new title.");
          context.print(await context.client.call("chats.rename", ref, title.join(" ")), (chat) => "The chat is called " + JSON.stringify(safe(chat.title)) + " now.");
        },
      },
      "regenerate-title": {
        summary: "Summarize a chat into a new title",
        usage: "botkins chats regenerate-title <chat>",
        details: "Uses the same summarizer as Regenerate title in the app, even when automatic naming is off. It doesn't add a turn to the chat.",
        async run(context) {
          context.print(await context.client.call("chats.regenerateTitle", one(context, CHAT)), (chat) => "The chat is called " + JSON.stringify(safe(chat.title)) + " now.");
        },
      },
      delete: {
        summary: "Delete a chat, with its messages and its runs",
        usage: "botkins chats delete <chat> [--yes]",
        options: YES,
        details: "This cannot be undone. A chat that is working is refused: stop it first.",
        async run(context) {
          const chat = await context.client.call("chats.get", one(context, CHAT));
          if (!(await confirm(context, "Delete the chat " + named(chat) + " with its " + chat.messages + " messages? This cannot be undone."))) return EXIT.failed;
          // (By the id that was shown, so that a title that matches another chat later is not the one that goes.)
          context.print(await context.client.call("chats.delete", chat.id), (gone) => "Deleted the chat " + JSON.stringify(safe(gone.title)) + ".");
        },
      },
      react: {
        summary: "React to a message with one emoji",
        usage: "botkins chats react <chat> <message-index> <emoji>",
        async run(context) {
          const [chat, at, emoji] = context.args;
          if (context.args.length !== 3 || !/^\d+$/.test(at)) throw usage("Give the chat, zero-based message index and one emoji.");
          context.print(await context.client.call("chats.react", chat, Number(at), emoji), (result) => "Reacted " + result.emoji);
        },
      },
      card: {
        summary: "Dispatch or dismiss a workflow action card in a chat",
        usage: "botkins chats card <chat> <card-id-or-index> <dispatch|dismiss>",
        async run(context) {
          const [chat, target, action] = context.args;
          if (context.args.length !== 3 || !["dispatch", "dismiss"].includes(action)) {
            throw usage("Give the chat, card id or zero-based message index, and dispatch or dismiss.");
          }
          const parsedTarget = /^\d+$/.test(target) ? Number(target) : target;
          context.print(await context.client.call("chats.card", chat, parsedTarget, action), (result) =>
            result.state === "dispatched"
              ? `Dispatched to ${result.botName || "bot"} (${result.chatId})`
              : "Card dismissed.",
          );
        },
      },
      fork: {
        summary: "Make a new chat that holds this one up to a message",
        usage: "botkins chats fork <chat> [--at <number>]",
        options: { at: { type: "string", value: "number", about: "The message to fork from, counted from 0 as `botkins chat` read counts them. Without it, the last message" } },
        details: "The new chat is of the same bot and starts with the conversation up to that message. A group chat cannot be forked, and a chat that is working must finish first.",
        async run(context) {
          const at = context.options.at;
          if (at !== undefined && !/^\d+$/.test(at)) throw usage("--at is a message's number, from 0.");
          context.print(await context.client.call("chats.fork", one(context, CHAT), at === undefined ? null : Number(at)), (chat) => "Made the chat " + named(chat) + " from message " + chat.at + " of " + safe(chat.from) + ".");
        },
      },
      reset: {
        summary: "Clear a Main chat's context in place; its messages stay on screen",
        usage: "botkins chats reset <chat>",
        async run(context) {
          context.print(await context.client.call("chats.reset", one(context, CHAT)), c => "Reset Main chat context (" + c.id + ").");
        },
      },
      "switch-fork": {
        summary: "Resume a saved fork in the same Main chat (chats show lists its forks)",
        usage: "botkins chats switch-fork <chat> <fork-id>",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give a Main chat and a fork id.");
          context.print(await context.client.call("chats.switchFork", ...context.args), c => "Switched Main chat to fork " + c.activeFork + ".");
        },
      },
      compact: {
        summary: "Summarize a chat's conversation to make room (the runtime's /compact)",
        usage: "botkins chats compact <chat>",
        details: "This starts a turn of the chat's model, as the window's compact button does. The command ends when the turn has started; `botkins chat <bot> --chat <id>` shows how it goes.",
        async run(context) {
          context.print(await context.client.call("chats.compact", one(context, CHAT)), (chat) => "Started a turn that compacts " + named(chat) + ".");
        },
      },
      flags: {
        summary: "Pin, archive or mark a chat as read or unread",
        usage: "botkins chats flags <chat> [--pin | --unpin] [--archive | --unarchive] [--read | --unread]",
        options: {
          pin: { type: "boolean", about: "Pin the chat" },
          unpin: { type: "boolean", about: "Take the pin away" },
          archive: { type: "boolean", about: "Archive the chat" },
          unarchive: { type: "boolean", about: "Bring the chat back from the archive" },
          read: { type: "boolean", about: "Mark the chat as read" },
          unread: { type: "boolean", about: "Mark the chat as unread" },
        },
        async run(context) {
          const o = context.options;
          const patch = {};
          for (const [key, yes, no] of [["pinned", "pin", "unpin"], ["archived", "archive", "unarchive"], ["unread", "unread", "read"]]) {
            if (o[yes] && o[no]) throw usage("Give --" + yes + " or --" + no + ", not both.");
            if (o[yes]) patch[key] = true;
            if (o[no]) patch[key] = false;
          }
          if (!Object.keys(patch).length) throw usage("Say what to set: --pin, --unpin, --archive, --unarchive, --read or --unread.");
          context.print(await context.client.call("chats.flags", one(context, CHAT), patch), (chat) => named(chat) + ": " + (state(chat) || "no flags") + ".");
        },
      },
      read: {
        summary: "Mark one or more chats as read",
        usage: "botkins chats read [<chat>…] [--bot <bot>] [--all]",
        options: {
          bot: { type: "string", value: "bot", about: "Mark every unread chat of this bot as read" },
          all: { type: "boolean", about: "Mark every unread chat as read" },
        },
        async run(context) {
          const { bot, all } = context.options;
          const modes = Number(context.args.length > 0) + Number(bot !== undefined) + Number(!!all);
          if (modes !== 1) throw usage("Give one or more chats, --bot <bot>, or --all.");
          const done = await context.client.call("chats.read", context.args, { ...(bot !== undefined && { bot }), ...(all && { all: true }) });
          context.print(done, (result) => (result.count === 0 ? "No unread chats." : "Marked " + result.count + " chat" + (result.count === 1 ? "" : "s") + " as read."));
        },
      },
      project: {
        summary: "Put a chat in a project, or take it out, and set how it works there",
        usage: "botkins chats project <chat> [<project> | --none] [--folder <path>] [--mode <mode>] [--yes]",
        options: {
          folder: { type: "string", value: "path", about: "A folder in the project" },
          none: { type: "boolean", about: "Take the chat out of its project" },
          mode: { type: "string", value: "mode", about: "default, plan or yolo" },
          ...YOLO_YES,
        },
        details: "A mode applies in a project that has a folder. `plan` makes a plan first. `yolo` gives each request of the bot in this chat a yes with no question, but for a request that leaves the sandbox. So `--mode yolo` shows the chat, the project and its folder first, on standard error, and asks. With no terminal it needs --yes. A chat that is in the mode yolo and stays so (a new project, or the mode given again) asks the same. `default` and `plan` ask nothing. A moved conversation carries its transcript to the new folder. Without a project and without --none, the chat keeps its project and only the mode changes.",
        async run(context) {
          const [ref, to, ...more] = context.args;
          const { none, mode, folder } = context.options;
          if (!ref) throw usage(CHAT);
          if (more.length || (to !== undefined && none)) throw usage("Name one project, or give --none.");
          if (to === undefined && !none && mode === undefined && folder === undefined) throw usage("Name a project, or give --none or --mode.");
          if (mode !== undefined && !["default", "plan", "yolo"].includes(mode)) throw usage("A mode is default, plan or yolo.");
          const chat = await context.client.call("chats.get", ref);
          const asked = { ...(folder && { folder }), ...(to !== undefined && { project: to }), ...(none && { none: true }), ...(mode !== undefined && { mode }) };
          // The mode that results decides (a chat in yolo that moves to another project stays in yolo).
          const look = await context.client.call("chats.projectLook", chat.id, asked);
          let agreed = false;
          if (look.mode === "yolo") {
            context.stderr.write(yoloText(look) + "\n");
            if (!(await confirm(context, "Give this chat the mode yolo?"))) return EXIT.failed;
            agreed = true;
          }
          // (By the ids that were shown, so that a name that matches another project later is not the one that is used.)
          const target = none ? { none: true } : to !== undefined ? { project: look.projectId } : {};
          context.print(await context.client.call("chats.project", chat.id, { ...target, ...(folder && { folder }), ...(mode !== undefined && { mode }), ...(agreed && { agreed: true }) }), (done) => named(done) + (done.project ? " is in the project " + JSON.stringify(safe(done.project)) + " (" + done.mode + ")." : " is in no project (" + done.mode + ")."));
        },
      },
      channel: {
        summary: "Keep a conversation about one topic with one or more bots",
        commands: {
          create: {
            summary: "Start a channel with a Lead and up to five other bots",
            usage: "botkins chats channel create <title> <lead> [<bot>…] [--purpose <text>]",
            options: { purpose: { type: "string", value: "text", about: "What this channel is for" } },
            details: "The first bot is the Lead. A specialist can answer a clear request. The Lead answers when it’s unclear who should reply. Use @ to ask one or more bots, or @everyone. Bots can @mention each other to hand off.",
            async run(context) {
              const [title, ...bots] = context.args;
              if (!bots.length || bots.length > 6) throw usage("Give the channel a title, then name 1 to 6 bots, Lead first.");
              context.print(await context.client.call("chats.channel.create", bots, title, context.options.purpose ?? ""), chatText);
            },
          },
          edit: {
            summary: "Change a channel's title, purpose or team and keep its history",
            usage: "botkins chats channel edit <chat> [<lead> [<bot>…]] [--title <text>] [--purpose <text>] [--yes]",
            options: {
              title: { type: "string", value: "text", about: "The new channel title" },
              purpose: { type: "string", value: "text", about: "The new purpose. An empty string clears it" },
              ...YES,
            },
            details: "To change the team, name everyone who should stay or join, Lead first. Leave the team out to keep it.",
            async run(context) {
              const [ref, ...bots] = context.args;
              const { title, purpose } = context.options;
              if (!ref || bots.length > 6 || (!bots.length && title === undefined && purpose === undefined)) throw usage("Name a channel, then give --title, --purpose or 1 to 6 bots, Lead first.");
              const found = await context.client.call("chats.get", ref);
              if (!found.topicChannel) throw new CliError("Choose a topic channel.");
              if (bots.length && !(await confirm(context, "Replace the team in " + named(found) + " with " + bots.map((name) => safe(name)).join(", ") + "? Bots left out will leave the channel."))) return EXIT.failed;
              const edits = { title, purpose, ...(bots.length && { bots, agreed: true }) };
              context.print(await context.client.call("chats.channel.edit", found.id, edits), chatText);
            },
          },
          work: {
            summary: "A channel's goals, Lead, Brief, history and GitHub repository",
            usage: "botkins chats channel work <channel> <action> [<value>] [--text <text>] [--done] [--base <branch>] [--accept]",
            details: "Actions: goals, goal [<goal>], goal-remove <goal>, lead <bot>, brief, history, restore <version>, repo, repositories, repo-attach <owner/repo>, repo-detach, repo-sync, repo-resolve <thread id>.",
            options: {
              text: { type: "string", value: "text", about: "The goal's or the Brief's words" },
              done: { type: "boolean", about: "The goal is reached" },
              base: { type: "string", value: "branch", about: "The branch to follow when the repository has no main" },
              accept: { type: "boolean", about: "Accept a base branch whose history was rewritten" },
            },
            async run(context) {
              const [ref, action, value] = context.args;
              if (!ref || !action) throw usage("Name a channel, then what to do. See `botkins help chats channel work`.");
              const { text, done, base, accept } = context.options;
              const answer = await context.client.call("chats.channel.work", ref, action, { goal: value, bot: value, version: value, repository: value, thread: value, text, done, base, accept });
              context.print(answer, (result) => JSON.stringify(result ?? null, null, 2));
            },
          },
        },
      },
      group: {
        summary: "Start a group chat of 2 to 6 bots",
        usage: "botkins chats group <bot> <bot> [<bot>…] [--title <text>]",
        options: { title: { type: "string", value: "text", about: "The chat's title. Without it, the bots' names" } },
        details: "Each bot is named once, by its name or id. Everyone answers in turn, or only the bots that a message names with @. A group chat takes text only. Then talk in it with `botkins chat <bot> --chat <id>`.",
        async run(context) {
          if (context.args.length < 2 || context.args.length > 6) throw usage("Name 2 to 6 bots.");
          context.print(await context.client.call("chats.group", context.args, ...(context.options.title !== undefined ? [context.options.title] : [])), (chat) => "Made the group chat " + named(chat) + ".");
        },
      },
      retry: {
        summary: "Send the message of a stopped or failed turn again",
        usage: "botkins chats retry <chat>",
        details: "This starts a turn of the chat's model, with the same message as before: the chat's latest turn. `botkins chats show <chat> --json` names that turn (`latestTurn`). A chat that is working is refused.",
        async run(context) {
          context.print(await context.client.call("chats.retry", one(context, CHAT)), (done) => "Sent the message of " + named(done) + " again.");
        },
      },
      queue: {
        summary: "List the messages that wait for a chat to be free",
        usage: "botkins chats queue <chat>",
        async run(context) {
          context.print(await context.client.call("chats.queue", one(context, CHAT)), (list) => (list.length ? table(["#", "MESSAGE", "ID"], list.map((item) => [item.position, safe(item.text.replace(/\s+/g, " ").slice(0, 70)), item.id])) : "No message waits in this chat."));
        },
      },
      unqueue: {
        summary: "Take a waiting message out of the line",
        usage: "botkins chats unqueue <chat> <message>",
        details: "Name the message by its number or its id (`botkins chats queue`).",
        async run(context) {
          if (context.args.length !== 2) throw usage(CHAT + " Then name the message by its number or id.");
          context.print(await context.client.call("chats.unqueue", ...context.args), (done) => "Took the message out of the line of " + named(done) + ".");
        },
      },
      stop: {
        summary: "Stop a chat's active turn or external task without stopping the Botkins service",
        usage: "botkins chats stop <chat>",
        async run(context) {
          const [ref] = context.args;
          if (!ref) throw usage(CHAT);
          if (context.args.length > 1) throw usage("`botkins chats stop` takes one chat id or title.");
          const done = await context.client.call("chats.stop", ref);
          context.print(done, done.stopped ? "Stopped " + safe(done.title) + "." : safe(done.title) + " is not running.");
        },
      },
      "stop-helper": {
        summary: "Stop one helper or background command of a turn that works",
        usage: "botkins chats stop-helper <chat> [<id>]",
        details: "The turn goes on: only that helper or command stops. With no id, this lists the helpers and background commands of the chat's turn that work now, and which of them the chat's model can stop on its own (Claude Code and GitHub Copilot can, the others stop only with the whole turn: Ctrl-C in `botkins chat`). A helper's id is the id of the step that started it.",
        async run(context) {
          const [ref, id, ...more] = context.args;
          if (!ref || more.length) throw usage(CHAT + " Then name the helper or command by its id, or leave it out to list them.");
          if (id === undefined) {
            context.print(await context.client.call("chats.helpers", ref), (list) => (list.length ? table(["ID", "KIND", "STOPPABLE", "NAME"], list.map((item) => [item.id, item.kind, item.stoppable ? "yes" : "no", safe(item.name)])) : "No helper or background command works in this chat."));
            return;
          }
          context.print(await context.client.call("chats.stopHelper", ref, id), (done) => "Stopped " + safe(String(done.item).slice(0, 80)) + " in " + named(done) + ".");
        },
      },
      "send-now": {
        summary: "Send a waiting message now",
        usage: "botkins chats send-now <chat> <message>",
        details: "This moves the message to the front. When the chat works, the message goes into the turn that runs, if the model takes it, and otherwise it is the next turn: a turn of the chat's model. Name the message by its number or its id (`botkins chats queue`).",
        async run(context) {
          if (context.args.length !== 2) throw usage(CHAT + " Then name the message by its number or id.");
          context.print(await context.client.call("chats.sendNow", ...context.args), (done) => "Sent the message of " + named(done) + " now.");
        },
      },
      mentions: {
        summary: "List what a message in a chat can mention with @ and #",
        usage: "botkins chats mentions [<chat>] [--bot <bot>]",
        options: { bot: { type: "string", value: "bot", about: "For a chat not made yet: the bot it will be with" } },
        details: "Projects, wiki pages and files that the chat's bots may use, and the bots of a group chat. A file is shown by its full path.",
        async run(context) {
          const [ref, ...more] = context.args;
          const { bot } = context.options;
          if (more.length || (ref === undefined) === (bot === undefined)) throw usage("Name a chat, or give --bot <bot>, not both.");
          const found = await context.client.call("chats.mentions", ref ?? null, bot ?? null);
          context.print(found, (list) =>
            [
              list.projects.length ? "Projects:\n" + list.projects.map((item) => "  " + safe(item.name) + (item.hint ? " (" + safe(item.hint) + ")" : "") + (item.current ? " (this chat's)" : "")).join("\n") : null,
              list.wiki.length ? "Wiki pages:\n" + list.wiki.map((item) => "  " + safe(item.title) + "   " + safe(item.path)).join("\n") : null,
              list.files.length ? "Files:\n" + list.files.map((item) => "  " + safe(item.path)).join("\n") : null,
              list.bots.length ? "Bots:\n" + list.bots.map((item) => "  @" + safe(item.name)).join("\n") : null,
            ]
              .filter(Boolean)
              .join("\n\n") || "Nothing can be mentioned.",
          );
        },
      },
      aside: {
        summary: "Ask a side question: the chat's model answers it, and the chat does not keep it",
        usage: "botkins chats aside <chat> [<question>…] [--file <path>]",
        options: { file: { type: "string", value: "path", about: "Read the question from this file (\"-\" reads standard input)" } },
        details: "This starts a turn of the chat's model that reads the conversation, as /btw does on the phone. The question and the answer are not added to the chat. A long question comes from --file, or from standard input: give `-` as the question.",
        async run(context) {
          const [ref, ...words] = context.args;
          if (!ref) throw usage(CHAT + " Then give the question.");
          const question = (await textFrom(context, words, { what: "question", file: context.options.file })).trim();
          if (!question) throw usage("Give the question as words, with `-` for standard input, or with --file <path>.");
          context.print(await context.client.call("chats.aside", ref, question), (done) => safe(done.answer));
        },
      },
      sections,
    },
  },
};

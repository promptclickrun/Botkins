// `botkins identity`: who this command line sends as, when it is an agent outside Botkins and
// not the person. One identity for this host, kept by the running service
// (desktop/terminal/identity.mjs), so the service has to be running: this command never reads
// or writes the file behind its back, and a message and the identity on it are never out of step.
import { shownText } from "../../desktop/shown-text.mjs";
import { usage } from "../output.mjs";

/** The identity as a person reads it, or what it means that there is none. */
function words(identity) {
  if (!identity)
    return [
      "No agent identity is set here, so a message sent from this command line goes out as you.",
      "",
      "If an agent outside Botkins sends from here, give it a name of its own:",
      "  botkins identity set <name> [--role <text>] [--about <text>] [--source <text>] [--emoji <emoji>]",
    ].join("\n");
  const name = shownText(identity.name ?? "");
  const lines = ["Agent identity: " + (identity.emoji ? shownText(identity.emoji) + " " : "") + name];
  if (identity.role) lines.push("Role: " + shownText(identity.role));
  if (identity.about) lines.push("About: " + shownText(identity.about));
  if (identity.source) lines.push("Source: " + shownText(identity.source));
  lines.push("Id: " + shownText(identity.agentId ?? ""), "", "A message sent from this command line says it came from " + name + ", an agent, and not from you. `botkins chat --no-identity` sends one as you, and `botkins identity clear` takes the identity away.");
  return lines.join("\n");
}

const noWords = (context, command) => {
  if (context.args.length) throw usage("`" + command + "` takes no words" + (command === "botkins identity" ? ". It has: set, clear." : "."));
};

export const identityCommands = {
  identity: {
    summary: "Who this command line sends as, when it is an agent and not you",
    usage: "botkins identity",
    details:
      "One identity for this host. While it is set, every message `botkins chat` sends, to a bot here or on another of your computers, says an agent sent it and names it, instead of looking like your own words. `--no-identity` on `botkins chat` sends one message as you. A message from an agent never runs a script command: one is refused, and --no-identity is how you run it yourself. The id is made here the first time an identity is set and stays through a rename and a clear, so the same agent is the same agent later. It is not a bot of this workspace and holds no bot, chat or computer id.",
    async run(context) {
      noWords(context, "botkins identity");
      const answer = await context.client.call("identity.get");
      context.print(answer, words(answer?.identity));
    },
    commands: {
      set: {
        summary: "Send from here as this agent, under this name",
        usage: "botkins identity set <name> [--role <text>] [--about <text>] [--source <text>] [--emoji <emoji>]",
        options: {
          role: { type: "string", value: "text", about: "What the agent is for, in a few words (80 characters at most)" },
          about: { type: "string", value: "text", about: "A line about the agent, for the bot it writes to (240 characters at most)" },
          source: { type: "string", value: "text", about: "Where the agent lives, like Muse (40 characters at most)" },
          emoji: { type: "string", value: "emoji", about: "One emoji to show beside its name" },
        },
        details:
          "The name is 60 characters at most, in one line, with no [ or ] in it: brackets are how a message says who sent it. The rest are one line each too. A field you name changes, one you give as \"\" is taken away, and one you leave out stays as it was, so a rename keeps the role and the rest. The id stays the one this host already has, or a new one is made here the first time.",
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the agent's name, in quotes if it is more than one word.");
          const fields = { name: context.args[0] };
          for (const field of ["role", "about", "source", "emoji"]) if (context.options[field] !== undefined) fields[field] = context.options[field];
          const answer = await context.client.call("identity.set", fields);
          context.print(answer, words(answer?.identity));
        },
      },
      clear: {
        summary: "Take the agent identity away, so messages go out as you again",
        usage: "botkins identity clear",
        details: "The name and the rest go. The id stays on this host, so setting an identity again later is the same agent coming back, not a new one. Messages already sent keep the name they went out under.",
        async run(context) {
          noWords(context, "botkins identity clear");
          const answer = await context.client.call("identity.clear");
          context.print(answer, "The agent identity is cleared. A message sent from this command line goes out as you again. The id stays on this host, so setting one later is the same agent.");
        },
      },
    },
  },
};

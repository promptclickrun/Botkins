import { defineTool } from "./providers/index.mjs";
import { AVATAR_EXPRESSIONS, normalizeAvatarState } from "./link/avatar-activity.mjs";
import { turnLive } from "./child-work.mjs";

const EMOTE_ENUM = AVATAR_EXPRESSIONS.filter((s) => s !== "idle");

export function reactionTool(ws, bot, chat, run, task) {
  if (!run || chat.helper || run.panelId || run.taskId || run.scheduleId) return [];
  return [
    defineTool("react", {
      family: "reactions",
      description: run?.reaction
        ? "React with one emoji to the person's latest message in this chat, as your answer to their reaction. Repeating replaces your reaction. You may then finish with [SILENT]."
        : "Acknowledge the most recent person message in this turn with one emoji. Repeating replaces your reaction. You may finish without a text reply.",
      parameters: { type: "object", properties: { emoji: { type: "string" } }, required: ["emoji"], additionalProperties: false },
      skipPermission: true,
      defer: "never",
      handler: async ({ emoji }) => {
        if (ws.closing || task.stopped || task.ended || !turnLive(ws, chat, task) || (task.speaker && task.speaker !== bot.id))
          throw new Error("This turn is no longer active.");
        // A reaction's turn has no message of its own: the person's latest message is the one answered.
        const index = run.reaction
          ? chat.messages.findLastIndex(m => m.role === "user")
          : chat.messages.findLastIndex(m => m.role === "user" && (m.runId === run.id || m.steeredRunId === run.id));
        if (index < 0) throw new Error("There is no person message to acknowledge in this turn.");
        ws.reactToMessage(chat.id, index, chat.messages[index].time ?? null, emoji, "bot:" + bot.id);
        task.reactedBy = bot.id;
        return "Reaction saved.";
      },
    }),
    defineTool("emote", {
      family: "reactions",
      description:
        "Animate your Botkins avatar in this chat with an expressive action or emote (for example wave, happy, like, love, laugh, sad, completed, thinking, sleeping, listening, working, coding, browsing, planning, retrying, needs-input, waiting, pending, error).",
      parameters: {
        type: "object",
        properties: {
          expression: {
            type: "string",
            enum: EMOTE_ENUM,
            description: "The avatar expression or emote to perform.",
          },
        },
        required: ["expression"],
        additionalProperties: false,
      },
      skipPermission: true,
      defer: "never",
      handler: async ({ expression }) => {
        if (ws.closing || task.stopped || task.ended || !turnLive(ws, chat, task) || (task.speaker && task.speaker !== bot.id))
          throw new Error("This turn is no longer active.");
        const state = normalizeAvatarState(expression);
        if (!state) throw new Error(`Unknown avatar expression "${expression}".`);
        ws.triggerEmote?.(chat.id, bot.id, state);
        return `Avatar expression set to ${state}.`;
      },
    }),
  ];
}

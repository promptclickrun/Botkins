// A chat's model switch, drawn as a divider: "<previous model> → <selected model>". The computer saves it as a
// message with `modelSwitch` (desktop/desktop/model-switch.mjs); the window and the phone both read it here.
// Self-contained: nothing outside src/shared is imported.

export type ModelSwitchSide = { model: string; provider?: string; reasoningEffort?: string; label: string };
/** The setting the new model comes from. "kept": the chat kept it when its bot's default changed. */
export type ModelSwitchScope = "chat" | "bot" | "lead" | "global" | "routines" | "kept";
export type ModelSwitch = {
  from: ModelSwitchSide; to: ModelSwitchSide; cause?: "picker" | "command" | "bot-default" | "router";
  /** Additive: an older computer sends neither. `next`: made during a reply, so it starts with the next message. */
  scope?: ModelSwitchScope; next?: true;
};

type Switchable = { modelSwitch?: ModelSwitch; text?: string };

/** The message is a model-switch divider, not something anyone said. */
export const isModelSwitch = (message: Switchable | undefined): message is Switchable & { modelSwitch: ModelSwitch } =>
  !!message?.modelSwitch?.from && !!message.modelSwitch.to;

const SCOPES: Record<ModelSwitchScope, string> = {
  chat: "This chat", bot: "Bot default", lead: "Lead's default", global: "Global default", routines: "Routines default", kept: "Kept by this chat",
};

/** Under the line, quietly: where the new model comes from, and when it starts if a reply was under way. */
export function modelSwitchNote(message: Switchable & { modelSwitch: ModelSwitch }): string {
  const { scope, next, cause } = message.modelSwitch;
  // Botkins Router's own switches are a turn's route, not a setting anyone changed.
  return [cause !== "router" && scope && SCOPES[scope], next && "Starts with your next message"].filter(Boolean).join(" · ");
}

/** The divider's line, with both sides always named. */
export function modelSwitchLine(message: Switchable & { modelSwitch: ModelSwitch }): string {
  const s = message.modelSwitch;
  const side = (x: ModelSwitchSide) => x.label?.trim() || x.model;
  return side(s.from) + " → " + side(s.to);
}

/** What a screen reader says: the same switch in words. */
export function modelSwitchSpoken(message: Switchable & { modelSwitch: ModelSwitch }): string {
  const s = message.modelSwitch;
  const why = s.cause === "router" ? "Botkins Router switched model from " : "Model switched from ";
  const note = modelSwitchNote(message);
  return why + (s.from.label || s.from.model) + " to " + (s.to.label || s.to.model) + (note && ". " + note.replace(" · ", ". "));
}

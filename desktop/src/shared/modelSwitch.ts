// A chat's model switch, drawn as a divider: "<previous model> → <selected model>". The computer saves it as a
// message with `modelSwitch` (desktop/desktop/model-switch.mjs); the window and the phone both read it here.
// Self-contained: nothing outside src/shared is imported.

export type ModelSwitchSide = { model: string; provider?: string; reasoningEffort?: string; label: string };
export type ModelSwitch = { from: ModelSwitchSide; to: ModelSwitchSide; cause?: "picker" | "command" | "bot-default" | "router" };

type Switchable = { modelSwitch?: ModelSwitch; text?: string };

/** The message is a model-switch divider, not something anyone said. */
export const isModelSwitch = (message: Switchable | undefined): message is Switchable & { modelSwitch: ModelSwitch } =>
  !!message?.modelSwitch?.from && !!message.modelSwitch.to;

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
  return why + (s.from.label || s.from.model) + " to " + (s.to.label || s.to.model);
}

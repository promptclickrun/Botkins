// Computer use settings ("computer-use-model-v1"), worded the same on the desktop and the phone.
// The computer enforces the rules (desktop/workspace.mjs setPreferences); these only describe them.
export const COMPUTER_USE_MODEL_CAP = "computer-use-model-v1";

type Settings = {
  computerUse?: boolean;
  realtimeComputerUse?: boolean;
  decisionModel?: { provider: string; model: string };
};
export type ComputerUseMode = "off" | "standard" | "live";

/** What actually runs: real-time parks standard control (CUA) for as long as it is on. */
export function computerUseMode(settings: Settings | undefined): ComputerUseMode {
  if (settings?.computerUse !== true) return "off";
  return settings.realtimeComputerUse === true ? "live" : "standard";
}

export const MODE_LABELS: Record<ComputerUseMode, string> = { off: "Off", standard: "Standard", live: "Real-time" };
export const MODE_HELP: Record<ComputerUseMode, string> = {
  off: "Computer use is off on this computer.",
  standard: "Bots look at apps and act on them one step at a time.",
  live: "The computer-use model watches screen changes. Standard control is paused.",
};

export const LIVE_TITLE = "Real-time computer use";
export const LIVE_HELP = "Shares the selected display with the computer-use model while it works. The Decision model checks proposed actions.";
/** Shown wherever the switch is, so the model requirement is never a surprise. */
export const LIVE_CAVEAT =
  "Needs a streaming model that reads images: the Default computer-use model, or the current chat's model when none is set. Two-way models receive changes while they respond. Other models get the latest frame with each request. Botkins never switches to another model.";
export function computerTransport(info?: { computerDuplex?: boolean; computerProbe?: boolean; vision?: boolean }) {
  if (!info) return "";
  if (info.computerProbe) return "Checks two-way screen support on connection";
  if (info.vision === false) return "Standard only. This model can't read images.";
  return info.computerDuplex ? "Two-way live stream" : info.vision ? "Latest frame per request" : "Image support unconfirmed";
}
export const MODEL_TITLE = "Default computer-use model";
export const MODEL_HELP = "Used by standard and real-time computer use. Otherwise follows the current chat's model.";
export const MODEL_INHERIT = "Current chat's model";
export const MODEL_UNAVAILABLE = "Unavailable. Computer use stops instead of switching models.";

/** Why real-time can't be turned on, or "" when it can. Turning it off is always allowed. */
export function liveBlocker(settings: Settings | undefined) {
  if (settings?.computerUse !== true) return "Turn on Computer use first.";
  if (!settings.decisionModel) return "Choose a Decision model first.";
  return "";
}

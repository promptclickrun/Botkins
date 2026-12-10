// The voice dock's control row, as plain logic: which controls show in each mode, in a fixed slot
// order, never more than three. Speaker and Keyboard are not in the row: a long press on the dock
// (or an accessibility action) opens them. Tested by tests/voice-dock.test.ts.

export type DockControl = "mute" | "interrupt" | "hold" | "end" | "close";

/** What the dock is doing, as far as its row cares. */
export type DockMode = { failed: boolean; push: boolean; speaking: boolean };

/** The most controls the row may hold, in any mode. */
export const DOCK_MAX = 3;

/** The slot order every mode follows: Mute first, then the middle control, then End. */
const ORDER: DockControl[] = ["mute", "interrupt", "hold", "end", "close"];

export function dockControls(mode: DockMode): DockControl[] {
  if (mode.failed) return ["close"];
  const middle: DockControl | null = mode.push ? "hold" : mode.speaking ? "interrupt" : null;
  return ORDER.filter((control) => control === "mute" || control === "end" || control === middle);
}

/** What a long press on the dock offers: the controls that left the row. */
export type DockMenuAction = "speaker" | "keyboard";

export function dockMenu(mode: { failed: boolean; speaker: boolean }): { id: DockMenuAction; title: string }[] {
  const keyboard = { id: "keyboard" as const, title: "Type a message" };
  if (mode.failed) return [keyboard];
  return [{ id: "speaker", title: mode.speaker ? "Use headset or earpiece" : "Use the phone speaker" }, keyboard];
}

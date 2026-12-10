export type ShortcutKeyEventLike = {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

/** Formats an Electron accelerator for display in Settings. */
export function formatShortcutForDisplay(accelerator: string, mac: boolean, win = false): string {
  if (!accelerator) return "";
  const parts = accelerator.split("+").filter(Boolean);
  return parts
    .map((part) => {
      const low = part.toLowerCase();
      if (low === "alt" || low === "option") return mac ? "Option" : "Alt";
      if (low === "commandorcontrol" || low === "cmdorctrl") return mac ? "Cmd" : "Ctrl";
      if (low === "command" || low === "cmd") return mac ? "Cmd" : win ? "Win" : "Super";
      if (low === "control" || low === "ctrl") return "Ctrl";
      if (low === "super" || low === "win") return mac ? "Cmd" : win ? "Win" : "Super";
      if (low === "shift") return "Shift";
      if (low === "space") return "Space";
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join("+");
}

/**
 * Converts a browser KeyboardEvent into a canonical Electron accelerator.
 * Branches on macOS so Ctrl+<key> maps to Control+<key> on macOS instead of Cmd+<key>,
 * and Meta+<key> maps to Super+<key> on Windows and Linux.
 */
export function keyEventToAccelerator(event: ShortcutKeyEventLike, mac: boolean): string | null {
  const ignored = new Set(["Meta", "Control", "Alt", "Shift", "OS", "Super", "CapsLock", "Dead", "Process"]);
  if (ignored.has(event.key)) return null;

  const mods: string[] = [];
  if (mac) {
    if (event.metaKey) mods.push("CommandOrControl");
    if (event.ctrlKey) mods.push("Control");
  } else {
    if (event.ctrlKey) mods.push("CommandOrControl");
    if (event.metaKey) mods.push("Super");
  }
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (!mods.length) return null;

  let key = "";
  if (event.code === "Space" || event.key === " ") key = "Space";
  else if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(event.key)) key = event.key;
  else if (event.key === "Enter") key = "Return";
  else if (event.key === "Tab") key = "Tab";
  else if (event.key === "Backspace") key = "Backspace";
  else if (event.key.length === 1 && /^[a-zA-Z0-9]$/.test(event.key)) key = event.key.toUpperCase();
  if (!key) return null;
  return [...mods, key].join("+");
}

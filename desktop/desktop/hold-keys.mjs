// The person's own key or combination for hold-to-dictate, as one string: "keys:58+2" is Left Option and D,
// by macOS key code. Used by the listener (hold-dictate.mjs) and, through `holdDictateKeys`, by the settings page.

/** Browser `KeyboardEvent.code` → [macOS key code, label]. Modifiers first, in the order they are shown. */
/** @type {Record<string, [number, string]>} */
const KEYS = {
  ControlLeft: [59, "Left Control"], ControlRight: [62, "Right Control"],
  AltLeft: [58, "Left Option"], AltRight: [61, "Right Option"],
  ShiftLeft: [56, "Left Shift"], ShiftRight: [60, "Right Shift"],
  MetaLeft: [55, "Left Command"], MetaRight: [54, "Right Command"],
  F1: [122, "F1"], F2: [120, "F2"], F3: [99, "F3"], F4: [118, "F4"], F5: [96, "F5"], F6: [97, "F6"], F7: [98, "F7"],
  F8: [100, "F8"], F9: [101, "F9"], F10: [109, "F10"], F11: [103, "F11"], F12: [111, "F12"], F13: [105, "F13"],
  F14: [107, "F14"], F15: [113, "F15"], F16: [106, "F16"], F17: [64, "F17"], F18: [79, "F18"], F19: [80, "F19"], F20: [90, "F20"],
  KeyA: [0, "A"], KeyB: [11, "B"], KeyC: [8, "C"], KeyD: [2, "D"], KeyE: [14, "E"], KeyF: [3, "F"], KeyG: [5, "G"],
  KeyH: [4, "H"], KeyI: [34, "I"], KeyJ: [38, "J"], KeyK: [40, "K"], KeyL: [37, "L"], KeyM: [46, "M"], KeyN: [45, "N"],
  KeyO: [31, "O"], KeyP: [35, "P"], KeyQ: [12, "Q"], KeyR: [15, "R"], KeyS: [1, "S"], KeyT: [17, "T"], KeyU: [32, "U"],
  KeyV: [9, "V"], KeyW: [13, "W"], KeyX: [7, "X"], KeyY: [16, "Y"], KeyZ: [6, "Z"],
  Digit0: [29, "0"], Digit1: [18, "1"], Digit2: [19, "2"], Digit3: [20, "3"], Digit4: [21, "4"],
  Digit5: [23, "5"], Digit6: [22, "6"], Digit7: [26, "7"], Digit8: [28, "8"], Digit9: [25, "9"],
  Space: [49, "Space"], Tab: [48, "Tab"], Enter: [36, "Return"], Backspace: [51, "Delete"], Delete: [117, "Forward Delete"],
  Home: [115, "Home"], End: [119, "End"], PageUp: [116, "Page Up"], PageDown: [121, "Page Down"],
  ArrowLeft: [123, "Left Arrow"], ArrowRight: [124, "Right Arrow"], ArrowDown: [125, "Down Arrow"], ArrowUp: [126, "Up Arrow"],
  Backquote: [50, "`"], Minus: [27, "-"], Equal: [24, "="], BracketLeft: [33, "["], BracketRight: [30, "]"],
  Backslash: [42, "\\"], Semicolon: [41, ";"], Quote: [39, "'"], Comma: [43, ","], Period: [47, "."], Slash: [44, "/"],
};
const order = Object.values(KEYS).map(([code]) => code);
const names = new Map(Object.values(KEYS));
const MODIFIERS = new Set([54, 55, 56, 58, 59, 60, 61, 62]);
const FUNCTION_KEYS = new Set(Object.entries(KEYS).filter(([code]) => /^F\d+$/.test(code)).map(([, [key]]) => key));

export const MAX_HOLD_KEYS = 4;
export const HOLD_KEY_RULE = "Use Control, Option, Shift or Command, alone or with another key, or a function key.";

/** The macOS key codes of a "keys:…" value in the order they are shown, or null when it isn't one the person may set. */
export function holdKeyCodes(id) {
  const match = typeof id === "string" ? /^keys:(\d{1,3}(?:\+\d{1,3})*)$/.exec(id) : null;
  if (!match) return null;
  const codes = [...new Set(match[1].split("+").map(Number))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (codes.length > MAX_HOLD_KEYS || codes.some((code) => !names.has(code))) return null;
  // A plain letter would type itself all day, and one other key is what a listener can tell apart in a hold.
  if (codes.filter((code) => !MODIFIERS.has(code)).length > 1) return null;
  if (!codes.some((code) => MODIFIERS.has(code) && code !== 56 && code !== 60) && !codes.some((code) => FUNCTION_KEYS.has(code)) && codes.some((code) => !MODIFIERS.has(code))) return null;
  return codes;
}

/** The value for keys held together in the browser, or null when they can't be a hold key. */
export function holdKeyFrom(held) {
  const codes = [...held].map((code) => (Object.hasOwn(KEYS, code) ? KEYS[code][0] : -1));
  if (!codes.length || codes.includes(-1)) return null;
  const clean = holdKeyCodes("keys:" + codes.join("+"));
  return clean && "keys:" + clean.join("+");
}

/** "Left Option + D", or "" for a value that isn't a person's own key. */
export const holdKeyLabel = (id) => (holdKeyCodes(id) ?? []).map((code) => names.get(code)).join(" + ");

/** What the settings page shows for keys held so far, by `KeyboardEvent.code`: their names, the value to save (null: they can't be a hold key) and the rule. */
export function readHeldKeys(held) {
  const codes = Array.isArray(held) ? held.filter((code) => typeof code === "string").slice(0, 8) : [];
  return { label: codes.map((code) => (Object.hasOwn(KEYS, code) ? KEYS[code][1] : code.slice(0, 20))).join(" + "), key: holdKeyFrom(codes), rule: HOLD_KEY_RULE };
}

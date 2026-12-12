// A launch choice belongs to this device, not the computer selected in Settings.
export const START_SCREENS = [
  { id: "inbox", name: "Inbox" }, { id: "carousel", name: "Carousel" }, { id: "list", name: "List" },
] as const;
export type StartScreen = typeof START_SCREENS[number]["id"];
const key = "botkins.startScreen.v1";

export function readStartScreen(): StartScreen {
  try {
    const value = window.localStorage.getItem(key);
    if (value === "carousel" || value === "list") return value;
  } catch { /* A private window still has a usable start page. */ }
  return "inbox";
}

export function saveStartScreen(value: StartScreen) {
  window.localStorage.setItem(key, value);
}

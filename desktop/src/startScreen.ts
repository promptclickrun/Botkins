// A launch choice belongs to this device, not the computer selected in Settings.
export const START_SCREENS = [
  { id: "face", name: "Face" }, { id: "inbox", name: "Inbox" }, { id: "carousel", name: "Carousel" }, { id: "list", name: "List" },
] as const;
export type StartScreen = typeof START_SCREENS[number]["id"];
const key = "botkins.startScreen.v1";

export function readStartScreen(): StartScreen {
  try {
    const value = window.localStorage.getItem(key);
    if (value === "inbox" || value === "carousel" || value === "list") return value;
  } catch { /* A private window still has a usable start page. */ }
  // Face is the start screen for anyone who hasn't chosen another (src/face).
  return "face";
}

/** Said on the window when the choice changes, so Face can take over or step aside at once. */
export const START_SCREEN_EVENT = "botkins-start-screen";

export function saveStartScreen(value: StartScreen) {
  window.localStorage.setItem(key, value);
  window.dispatchEvent(new Event(START_SCREEN_EVENT));
}

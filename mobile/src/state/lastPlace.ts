// Android can make the app's window again while its code keeps running (a language or font change, or a
// display it can't adapt to). Navigation starts over then; this is where the person was.

let left: string | undefined;

/** The root is going away with this route in front (Android only). */
export function rootLeft(path: string) {
  left = path;
}
/** The chat to open again over the start screen, once. */
export function takeLastPlace(): string | undefined {
  const path = left;
  left = undefined;
  return path && /^\/(main|chat\/(?!new$)[^/]+)$/.test(path) ? path : undefined;
}

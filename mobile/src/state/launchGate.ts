// The app's pages open once the pairing is read and the AI sharing choice is made (src/app/_layout.tsx).
// A link or a notification that arrives before that waits here, then opens its own item.
// Open until a root layout holds it, so code that runs with no window never waits.
let open = true;
const waiting = new Set<() => void>();

export const launchOpen = () => open;

/** The pages are mounted. */
export function openLaunch() {
  open = true;
  for (const go of [...waiting]) go();
  waiting.clear();
}

/** A root is starting, or it is gone (Android can make its window again): what comes next waits. */
export function closeLaunch() {
  open = false;
}

export function whenLaunchOpen(): Promise<void> {
  return open ? Promise.resolve() : new Promise((resolve) => waiting.add(resolve));
}

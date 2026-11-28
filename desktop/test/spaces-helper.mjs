// For smokes that go to Today or to its Feed, Ideas and Goals. On a computer with Spaces
// ("spaces-v1") each of the four is a space in the list of spaces, which the side column shows once
// Spaces is open; on one without them Today is a place, and the other three are tabs on its page.

import { pinPlaces } from "./welcome-helper.mjs";

const places = (page) => page.getByRole("navigation", { name: "Workspace" });
const spaces = (page) => page.getByRole("navigation", { name: "Spaces" });

/**
 * Whether the computer has Spaces. Asked of the app: a new side menu shows no space, the list of
 * spaces is in the side column once Spaces is open.
 */
export const showsSpaces = (page) => page.evaluate(async () => Array.isArray((await window.botkins.snapshot()).spaces));

/**
 * Opens Spaces with the list of spaces showing in the side column. Spaces is a tile on the All page
 * of a new menu, so it is pinned first, and a folded side column is opened.
 */
export async function openSpaces(page) {
  if (await spaces(page).count()) return;
  await pinPlaces(page, "Spaces");
  await page.evaluate(() => window.botkins.setPreferences({ sidebar: { collapsed: false } }));
  await places(page).getByRole("button", { name: "Spaces", exact: true }).click();
  await spaces(page).waitFor();
}

/** Opens one of the person's pinned spaces by its name. */
export async function openSpace(page, name) {
  await openSpaces(page);
  await spaces(page).getByRole("button", { name, exact: true }).click();
  await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
}

/** Opens Today: the owner's Today space, or the Today place (a tile on the All page of a new menu, so pinned first). */
export async function openToday(page) {
  if (await showsSpaces(page)) return openSpace(page, "Today");
  await pinPlaces(page, "Today");
  await places(page).getByRole("button", { name: "Today", exact: true }).click();
}

/** Opens Feed, Ideas or Goals: that space, or that tab of the Today page's board. */
export async function openBoard(page, name) {
  if (await showsSpaces(page)) return openSpace(page, name);
  await openToday(page);
  await page.getByRole("region", { name: "Feed, Ideas and Goals" }).getByRole("tab", { name: new RegExp(name) }).click();
}

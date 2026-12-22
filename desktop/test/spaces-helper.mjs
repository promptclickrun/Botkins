// For smokes that go to Today or to its Feed, Ideas and Goals. On a computer with Spaces
// ("spaces-v1") the Spaces page, which search opens, has them. A computer that lists its spaces' apps
// shows Today's panels there as a gallery, each opened by itself (openApp), with Feed, Ideas and Goals
// below. On one without Spaces, Today is a page of its own, and the other three are tabs on it.

import { search } from "./welcome-helper.mjs";

/** Whether the computer has Spaces. Asked of the app: Home shows no space. */
export const showsSpaces = (page) => page.evaluate(async () => Array.isArray((await window.botkins.snapshot()).spaces));

/** The Spaces page, with every space the person can open. */
export async function openSpaces(page) {
  await search(page, "Spaces");
  await page.getByRole("region", { name: "Spaces", exact: true }).waitFor();
}

/** Opens one of the person's spaces by its name. */
export async function openSpace(page, name) {
  await openSpaces(page);
  const row = page.locator(".all-spaces .space-row", { has: page.getByText(name, { exact: true }) });
  await row.or(page.locator(".all-spaces .chip-row").getByRole("button", { name, exact: true })).first().click();
  // Feed, Ideas and Goals name their board like the page that holds it.
  await page.getByRole("region", { name, exact: true }).first().waitFor();
}

/** Opens one app or panel from the gallery on the Spaces page. */
export async function openApp(page, title) {
  await openSpaces(page);
  await page.locator(".all-spaces").getByRole("button", { name: "Open " + title, exact: true }).click();
}

/** Where Today's panels are: the gallery on the Spaces page, the owner's Today space, or the Today page. */
export async function openToday(page) {
  const spaces = await page.evaluate(async () => (await window.botkins.snapshot()).spaces);
  if (spaces?.some((space) => space.apps)) return openSpaces(page);
  if (spaces) return openSpace(page, "Today");
  await search(page, "Today");
  await page.getByRole("region", { name: "Today", exact: true }).waitFor();
}

/** Opens Feed, Ideas or Goals: that space, or that tab of the Today page's board. */
export async function openBoard(page, name) {
  if (await showsSpaces(page)) return openSpace(page, name);
  await openToday(page);
  await page.getByRole("region", { name: "Feed, Ideas and Goals" }).getByRole("tab", { name: new RegExp(name) }).click();
}

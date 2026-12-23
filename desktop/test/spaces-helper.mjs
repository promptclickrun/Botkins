// For smokes that go to a bot's Spaces, or to its Feed, Ideas and Goals. They are parts of the bot's own
// page (src/BotProfile.tsx). Search's "Spaces" opens the primary bot's. On a computer that lists its
// spaces' apps they are a gallery there, each opened by itself (openApp); on an older one they are rows.

import { openBotPage, search } from "./welcome-helper.mjs";

const primary = (page) => page.evaluate(async () => (await window.botkins.snapshot()).bots[0].name);

/** One part of a bot's page in full: "Feed", "Threads", "Activity"… The page has it once it holds something. */
export async function openBotPart(page, bot, name) {
  await openBotPage(page, bot);
  await page.getByRole("region", { name: bot, exact: true }).getByRole("button", { name: "All " + name.toLowerCase(), exact: true }).click();
  await page.getByRole("region", { name, exact: true }).first().waitFor();
}

/** The primary bot's Spaces: those with its panels, and those no bot here has a panel in. */
export async function openSpaces(page) {
  await search(page, "Spaces");
  await page.getByRole("region", { name: "Spaces", exact: true }).waitFor();
}

/** Opens one of the spaces in that list by its name. */
export async function openSpace(page, name) {
  await openSpaces(page);
  await page.locator(".all-spaces .space-row", { has: page.getByText(name, { exact: true }) }).click();
  await page.getByRole("region", { name, exact: true }).first().waitFor();
}

/** Opens one app or panel from the gallery. */
export async function openApp(page, title) {
  await openSpaces(page);
  await page.locator(".all-spaces").getByRole("button", { name: "Open " + title, exact: true }).click();
}

/** Opens Feed, Ideas or Goals of a bot; of the primary one when no bot is named. */
export const openBoard = async (page, name, bot) => openBotPart(page, bot ?? await primary(page), name);

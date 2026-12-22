// The work pane beside a chat (src/SidePane.tsx), for smokes: what is open in it, and opening something else.
const pane = (page) => page.locator(".work-pane");
export const workTitle = (page) => pane(page).locator(".work-name");
/** Opens one of the pane's things: from the menu under its title, or from the chat's own menu while it is closed. */
export async function openWork(page, name) {
  if (await pane(page).count()) {
    await workTitle(page).click();
    await page.getByRole("menu", { name: "Open in this pane" }).getByRole("menuitemradio", { name: new RegExp("^" + name + "( · New)?$") }).click();
  } else {
    await page.locator(".chathead-tools").getByRole("button", { name: "Chat options" }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  }
  await pane(page).waitFor();
}
/** Closes what lies over the item, then the item. */
export async function closeWork(page) {
  for (let i = 0; i < 3 && (await pane(page).count()); i++) await pane(page).locator(".work-close").click();
}

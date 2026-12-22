// Where a bot's own space, and each part of it, opens.
import type { Href } from "expo-router";
import type { BotView, NewPlace } from "./botSpace";

// `view` and `item` are new: typed routes learn them the next time Metro starts.
export const botHref = (id: string, view?: BotView, item?: string): Href =>
  ({ pathname: "/bot/[id]", params: { id, ...(view && { view }), ...(item && { item }) } }) as unknown as Href;

/** Manage on the Bots page: the bot's profile panel where the app has that page, and its space until then. */
export const manageHref = (id: string, profile: boolean): Href =>
  profile ? ({ pathname: "/face-profile", params: { bot: id, from: "home" } } as unknown as Href) : botHref(id);

/** A channel's tasks are its own page of the board: its project page links there too. */
export function placeHref(place: NewPlace): Href {
  if (place.to === "bot") return botHref(place.botId, place.view, place.itemId);
  if (place.to === "space") return { pathname: "/space/[id]", params: { id: place.spaceId, ...(place.panel && { panel: place.panel }) } } as unknown as Href;
  return { pathname: "/work/tasks", params: { project: place.projectId, ...(place.taskId && { item: place.taskId }) } } as unknown as Href;
}

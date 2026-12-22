// The places of the app: what each is called, where it opens, and which ones a person has. No React
// Native imports, so tests/places.test.ts runs it.
export type PlaceId = "chats" | "work" | "spaces" | "market" | "projects" | "tasks" | "routines" | "activity" | "files" | "wiki" | "usage" | "todos";

/** Every place, in the usual order. */
export const PLACES: readonly { id: PlaceId; title: string; route: string }[] = [
  { id: "chats", title: "Threads", route: "/chats" },
  { id: "work", title: "Work", route: "/work" },
  { id: "spaces", title: "Spaces", route: "/spaces" },
  { id: "market", title: "Market", route: "/market" },
  { id: "projects", title: "Projects", route: "/projects" },
  { id: "tasks", title: "Tasks", route: "/work/tasks" },
  { id: "routines", title: "Routines", route: "/work/routines" },
  { id: "activity", title: "Activity", route: "/work/activity" },
  { id: "files", title: "Files", route: "/artifacts" },
  { id: "wiki", title: "Wiki", route: "/wiki" },
  { id: "usage", title: "Usage", route: "/settings/usage" },
  // The person's own, with this phone's alarms. The primary bot's profile has it too, and a Home with no bots has none.
  { id: "todos", title: "My to-dos", route: "/face-todos" },
];
export const placeRoute = (id: PlaceId) => PLACES.find((place) => place.id === id)!.route;

/** Where an address from before Face (`/place/<id>`, `/all?destination=<id>`) opens now: the same place, or Home when there is none. */
export function oldPlaceRoute(id: string | undefined): string {
  if (id === "home") return "/bots";
  return PLACES.find((place) => place.id === id)?.route ?? "/face";
}

/** What decides which places a person has: their role, and what the computer can do. */
export type Viewer = { member: boolean; chats?: boolean; market?: boolean; projects?: boolean; tasks?: boolean; wiki?: boolean; automations?: boolean; spaces: boolean; today: boolean; models?: boolean; tools?: boolean; skills?: boolean };

/** The places this person has, in the usual order. Member workspaces show only granted places. */
export function placesFor(viewer: Viewer): PlaceId[] {
  const has: Record<PlaceId, boolean> = {
    chats: viewer.chats ?? true,
    work: !viewer.member || viewer.chats !== false || !!viewer.projects || !!viewer.tasks || !!(viewer.automations ?? viewer.today),
    spaces: viewer.spaces,
    market: viewer.market ?? true,
    projects: !viewer.member || !!viewer.projects,
    tasks: !viewer.member || !!viewer.tasks,
    routines: viewer.automations ?? viewer.today,
    activity: viewer.chats ?? true,
    files: !viewer.member,
    wiki: !viewer.member || !!viewer.wiki,
    usage: !viewer.member,
    todos: true,
  };
  return PLACES.map((place) => place.id).filter((id) => has[id]);
}

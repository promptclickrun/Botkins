/** Metadata only. The gallery never starts a web view or fetches a page for a thumbnail. */
export type SpaceApp = { id: string; title: string; key: string; kind: string; hidden?: boolean; changed: boolean };
export type AppSource = { apps?: SpaceApp[]; standalone?: boolean; external?: boolean };

export function galleryApps<S extends AppSource>(spaces: readonly S[]) {
  return spaces.flatMap(space => (space.apps ?? []).map(app => ({ app, space })));
}

/** A stable cover even when there isn't an image, or a frame hasn't been opened yet. */
const covers = [
  { icon: "chart", ink: "#b2f3bb", background: "#173c2b" },
  { icon: "bars", ink: "#ffc06b", background: "#3b2b22" },
  { icon: "moon", ink: "#c5d6ff", background: "#1e2d51" },
  { icon: "clock", ink: "#d7b9ff", background: "#342546" },
  { icon: "plant", ink: "#b2efd6", background: "#17403c" },
  { icon: "sound", ink: "#ffabcd", background: "#502337" },
  { icon: "list", ink: "#abdeff", background: "#193950" },
  { icon: "app", ink: "#e1dfff", background: "#363855" },
] as const;

export function appCover(app: SpaceApp) {
  const type = `${app.kind} ${app.key} ${app.title}`;
  const i = [/chart|line|ledger|budget|spend|finance|balance/i, /bars|usage|metric|stat/i, /moon|night|weather|sky/i, /focus|timer|time|clock/i, /garden|plant|grow/i, /audio|music|radio|sound/i, /list|table|notes|markdown/i].findIndex(pattern => pattern.test(type));
  if (i >= 0) return covers[i]!;
  let seed = 0;
  for (const char of app.id) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  return { ...covers[seed % covers.length]!, icon: "app" as const };
}

export function appLinkInput(space: { access: "private" | "members" | "team" | "link"; people?: { id: string; can: "view" | "edit" }[]; teamCan?: "view" | "edit" }, external: boolean) {
  return { access: space.access === "link" ? "team" as const : space.access, grants: space.people?.map(({ id, can }) => ({ id, can })), teamCan: space.teamCan, external };
}

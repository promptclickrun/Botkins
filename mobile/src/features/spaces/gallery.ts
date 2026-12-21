// Stay on the role-filtered summaries. Opening a frame or fetching a page just to
// search it would let hidden work run and turn every keystroke into network I/O.
import { galleryApps, type SpaceApp } from "../../../../desktop/src/shared/spaceApps";
import type { SpaceSummary } from "@/link/types";
import { spaceTitle } from "./logic";

export function appType(app: SpaceApp): string {
  switch (app.kind) {
    case "markdown": return "Document";
    case "list": return "List";
    case "table": return "Table";
    case "bars":
    case "line": return "Chart";
    case "metric":
    case "progress": return "Tracker";
    case "badges": return "Labels";
    default: return "App";
  }
}

export function gallerySections(spaces: SpaceSummary[], search: string, type: string) {
  const apps = galleryApps(spaces);
  const types = [...new Set(apps.map(({ app }) => appType(app)))].sort();
  const query = apps.length ? search.trim().toLocaleLowerCase() : "";
  const matches = (name: string) => !query || name.toLocaleLowerCase().includes(query);
  const filtered = apps.filter(({ app }) => (!type || type === appType(app)) && matches(app.title));
  // "Changed" is per person, without a timestamp. Never infer a day from
  // the parent space, which might contain other apps or board items.
  const updated = filtered.filter(({ app }) => !app.hidden && app.changed);
  const sections = [
    { title: "Updated", entries: updated },
    { title: updated.length ? "Other spaces" : "", entries: filtered.filter(({ app }) => !app.hidden && !app.changed) },
    { title: "Hidden", entries: filtered.filter(({ app }) => app.hidden) },
  ].filter(section => section.entries.length);
  const boards = type && apps.length ? [] : spaces.filter(s =>
    (!s.apps || (s.builtin && s.builtin !== "today" && (s.mine || s.count > 0))) && matches(spaceTitle(s)),
  );
  return { sections, types, boards };
}

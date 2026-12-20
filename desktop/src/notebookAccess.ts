import type { Project, State } from "./types";
import { NOTEBOOK_CAPABILITY } from "./shared/projectNotebook.ts";

export type NotebookAccess = ReturnType<typeof notebookAccess>;

/** The notebook follows its project. In unified mode the existing wiki editor follows Settings. */
export function notebookAccess(state: Pick<State, "remote" | "team">, project: Pick<Project, "id" | "hostId">) {
  const remote = state.remote;
  const using = remote?.using;
  const unified = !using && !!remote?.unified;
  const projectHost = project.hostId ?? "local";
  const unifiedHost = unified && projectHost !== "local"
    ? remote?.unifiedHosts?.find(h => h.id === projectHost) ?? remote?.hosts?.find(h => h.id === projectHost) ?? null
    : undefined;
  const host = using ?? unifiedHost;
  const member = !!(state.team && "me" in state.team) || using?.member === true || (!!unifiedHost && "member" in unifiedHost && unifiedHost.member === true);
  const wikiHere = !unified || projectHost === (remote?.settingsHost || "local");
  return {
    visible: !member,
    supported: host === undefined || !!host?.capabilities?.includes(NOTEBOOK_CAPABILITY),
    host: host ? { id: host.id, name: host.name } : undefined,
    wikiHere,
    wikiCreate: wikiHere && !project.id.startsWith("rh~"),
  };
}

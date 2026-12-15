import type { PhoneParts } from "@/state/store";
import { isNodeJobRequest } from "@/state/pushRouting";
import { idForHost, isScopedId } from "@/state/unified";

export type MissionParams = { host?: string; kind?: string; id?: string; at?: string };

/** Re-scope local IDs after sync. Never fall through to an identically named item on another computer. */
export function missionRoute(params: MissionParams, primary: string | undefined, unified: boolean, parts: Partial<PhoneParts>) {
  const { host, kind, id, at } = params;
  if (!primary || !host || !id || typeof host !== "string" || typeof id !== "string" || isScopedId(id) || (!unified && host !== primary)) return;
  const key = idForHost(host, id, primary);
  if (kind === "chat") {
    const chat = parts.chats?.find(c => c.id === key);
    if (chat) return { kind, id: key, at: chat.inboxActions?.some(action => action.at !== undefined && String(action.at) === at) ? at : undefined } as const;
  }
  if (kind === "task" && parts.tasks?.some(task => task.id === key)) return { kind, id: key } as const;
  if (kind === "workflow") {
    const run = parts.workflowRuns?.find(run => run.id === key);
    if (run) return { kind, id: run.workflowId, runId: key } as const;
  }
  if (kind === "request") {
    const request = parts.live?.requests.find(r => r.id === key);
    if (request) return isNodeJobRequest(request) ? { kind: "node", id: key } as const : { kind, id: key, chatId: request.chatId } as const;
  }
}

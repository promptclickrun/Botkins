import type { AgentRequest } from "../../link/types";

// A group's outer permission is only an envelope. Like scripts and dispatches, it needs the full panel.
export function mustBeRead(requests: Pick<AgentRequest, "id" | "review" | "dispatch" | "group">[] | undefined, id: string) {
  const request = requests?.find((item) => item.id === id);
  return !!(request?.review || request?.dispatch || request?.group);
}

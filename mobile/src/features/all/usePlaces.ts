import { useMemo } from "react";
import { useSpacesOn } from "@/features/spaces/data";
import { useCan, useMember } from "@/state/hooks";
import { placesFor } from "./places";

/** Pinned tabs and All follow the same live grants, without changing saved pins. */
export function usePlaces() {
  const member = !!useMember();
  const spacesOn = useSpacesOn();
  const today = useCan("today", "view");
  const models = useCan("agents", "view");
  const tools = useCan("mcp", "view");
  const skills = useCan("skills", "read");
  const projects = useCan("projects", "view");
  const tasks = useCan("tasks", "view");
  const wiki = useCan("wiki", "view");
  const routines = useCan("routines", "view");
  const workflows = useCan("workflows", "view");
  const chats = useCan("chats", "view");
  const plugins = useCan("plugins", "view");
  const createAgent = useCan("agents", "create");
  const market = plugins || skills || tools || createAgent;
  return useMemo(() => placesFor({ member, chats, market, spaces: spacesOn && today, today, models, tools, skills, projects, tasks, wiki, automations: routines || workflows }), [member, chats, market, spacesOn, today, models, tools, skills, projects, tasks, wiki, routines, workflows]);
}

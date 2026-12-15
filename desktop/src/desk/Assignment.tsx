import { useState } from "react";
import { Check, ChevronDown, Folder, Users } from "lucide-react";
import { useMenu } from "../Pages";
import { BotAvatar } from "../Avatar";
import { inboxBots, inboxSession } from "../inboxView";
import { defaultThreadProject, eligibleProject, threadProjects } from "../threadProject";
import type { State } from "../types";

/** Keep the draft and recipient on their own computer. Switching projects must
 * never silently deliver to an agent without access to that project. */
export function useAssignment(state: State | undefined, active: boolean) {
  const [choice, pick] = useState<{ session: string; botId?: string; projectId: string }>();
  const session = state ? inboxSession(state) : "";
  const saved = choice?.session === session ? choice : undefined;
  const projects = active && state ? threadProjects(state) : [];
  const bots = active && state ? inboxBots(state).createWith : [];
  const project = saved ? projects.find(p => p.id === saved.projectId)
    : active && state ? defaultThreadProject(state, bots[0]?.id) : undefined;
  function choices(id: string) {
    const target = id ? projects.find(p => p.id === id) : undefined;
    if (id && !target) return [];
    return target && state ? bots.filter(b => eligibleProject(state, b, target)) : bots;
  }
  const projectId = saved?.projectId ?? project?.id ?? "";
  const allowed = choices(projectId);
  const bot = saved?.botId ? allowed.find(b => b.id === saved.botId)
    : allowed.find(b => b.id === project?.coordinator?.botId) ?? allowed[0];
  return {
    bot, project, allowed, projects, session,
    unavailable: !!saved && !bot && bots.length > 0,
    remember: () => { if (bot && !saved?.botId) pick({ session, botId: bot.id, projectId }); },
    setBot: (botId: string) => pick({ session, botId, projectId }),
    setProject: (projectId: string) => {
      const botId = choices(projectId).find(b => b.id === saved?.botId)?.id;
      pick({ session, botId, projectId });
    },
  };
}
export type Assignment = ReturnType<typeof useAssignment>;

export function AssignmentControls({ value, fixedProject }: { value: Assignment; fixedProject?: boolean }) {
  const menu = useMenu();
  const { bot, project, allowed, projects, setBot, setProject } = value;
  if (!bot) return null;
  return <>
    <button type="button" className="composer-control desk-target" disabled={allowed.length === 1}
      aria-label={"Send to " + bot.name} aria-haspopup="menu" title="Choose bot"
      onClick={event => menu.show(event, "Choose bot", allowed.map(b => ({
        label: [b.name, b.hostName].filter(Boolean).join(" · "), icon: b.id === bot.id ? Check : Users,
        run: () => setBot(b.id),
      })))}>
      <BotAvatar bot={bot} size={21} badge={false} /><span>{bot.name}</span>{allowed.length > 1 && <ChevronDown size={14} />}
    </button>
    {!fixedProject && !!projects.length && <button type="button" className="composer-control desk-target" aria-haspopup="menu"
      aria-label={"Choose project, " + (project?.name ?? "No project")}
      onClick={event => menu.show(event, "Choose project", [
        { label: "No project", checked: !project, run: () => setProject("") },
        ...projects.map(p => ({ label: [p.name, p.hostName].filter(Boolean).join(" · "), checked: p.id === project?.id, run: () => setProject(p.id) })),
      ])}>
      <Folder size={16} /><span>{project?.name ?? "No project"}</span><ChevronDown size={14} />
    </button>}
    {menu.node}
  </>;
}

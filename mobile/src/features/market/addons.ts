// Marketplace › Added on the phone: the same list, in the same words, as the desktop app
// (desktop/src/shared/addons.ts), read from the computer the Marketplace is for.
import { useMemo } from "react";
import { create } from "zustand";
import type { InstalledPlugin } from "@/link/types";
import { signInTool } from "@/features/tools/signIn";
import { pluginCalls, pluginHref } from "@/features/market/plugins/calls";
import { useBots, usePart, useSkills, useWorkflows } from "@/state/hooks";
import { api } from "@/state/link";
import { onComputerChange, showToast, useApp } from "@/state/store";
import { hostOfId, installHost, parseScopedId } from "@/state/unified";
import { type Addon, type AddonCheck, addonsOf } from "../../../../desktop/src/shared/addons";

export type { Addon } from "../../../../desktop/src/shared/addons";

/** What a check or a sign-in answered, until the phone changes computers. The computer keeps neither. */
export const useChecks = create<Record<string, AddonCheck | undefined>>(() => ({}));
onComputerChange(() => useChecks.setState({}, true));
const setCheck = (id: string, check?: AddonCheck) => useChecks.setState({ [id]: check });

export const rawId = (id: string) => parseScopedId(id)?.rawId ?? id;
const words = (error: unknown) => (error instanceof Error ? error.message : "That didn't work.");

/** The bots of the computer the Marketplace is for. */
export function useAddonBots() {
  const bots = useBots();
  const host = useApp(installHost);
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  return useMemo(() => bots.filter((bot) => !host || hostOfId(bot.id, primary) === host).map((bot) => ({ ...bot, rawId: rawId(bot.id) })), [bots, host, primary]);
}

export function useAdded(): Addon[] {
  const bots = useAddonBots();
  const host = useApp(installHost);
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const servers = usePart("mcp");
  const skills = useSkills();
  const disabled = usePart("skills")?.disabled;
  const plugins = usePart("plugins");
  const flows = useWorkflows();
  const checks = useChecks();
  return useMemo(() => addonsOf({
    bots, servers, plugins, checks,
    // Botkins' own skills were not added by anyone. Settings › Skills lists them.
    skills: skills?.filter((skill) => skill.origin !== "built-in").map((skill) => ({ ...skill, enabled: skill.enabled && !disabled?.includes(skill.name) })),
    flows: flows.filter((flow) => !host || hostOfId(flow.id, primary) === host),
  }), [bots, servers, skills, disabled, plugins, flows, checks, host, primary]);
}

/** The newest sign-in for each server. An older one that ends late says nothing. */
const attempts: Record<string, number> = {};

/** Opens the browser sign-in again, wherever the last one stopped. Closing the page leaves the item saying so. */
export async function resumeSignIn(item: Addon) {
  const id = item.fix?.serverId;
  if (!id) return;
  const attempt = attempts[id] = (attempts[id] ?? 0) + 1;
  const failed = (error: string) => { if (attempts[id] === attempt) setCheck(id, { error, signIn: true }); };
  // A sign-in page that was closed still counts as waiting: end it, then open a new one.
  if (item.fix?.kind === "waiting") await api.cancelMcpSignIn(id).catch(() => false);
  setCheck(id);
  try {
    if (!(await signInTool(id))) failed("The page was closed.");
  } catch (error) {
    failed(words(error));
  }
}

export async function checkConnection(item: Addon) {
  try {
    const result = await api.testMcpServer(item.id);
    setCheck(item.id, result.status === "connected" ? { tools: result.tools.length } : { error: result.status });
  } catch (error) {
    setCheck(item.id, { error: words(error) });
  }
}

/** `plugin`: the one on the screen as the person decided. The computer refuses when it is another one by then. */
export function setOn(item: Addon, on: boolean, plugin?: InstalledPlugin): Promise<unknown> {
  if (item.kind === "skill") return api.setSkillEnabled(item.id, on);
  if (item.kind === "app") return api.setMcpServerEnabled(item.id, on);
  if (item.kind === "plugin") return pluginCalls.setEnabled(item.id, on, plugin?.revision);
  return on ? api.workflowResume(item.id) : api.workflowPause(item.id);
}

export function removeAddon(item: Addon): Promise<unknown> {
  if (item.kind === "skill") return api.removeSkill(item.id);
  if (item.kind === "app") return api.removeMcpServer(item.id);
  if (item.kind === "plugin") return pluginCalls.uninstall(item.id);
  return api.workflowDelete(item.id);
}

type AddonBots = ReturnType<typeof useAddonBots>;
const offKey = (item: Addon) => (item.kind === "skill" ? "skillsOff" : "mcpOff");

export function hasAddon(item: Addon, bot: AddonBots[number], plugin?: InstalledPlugin) {
  return item.kind === "plugin" ? plugin?.bots === "all" || !!plugin?.bots.includes(bot.rawId) : !bot[offKey(item)]?.includes(item.id);
}

/** Gives one bot an item, or takes it away: the same switch the bot's own page has. */
export async function giveBot(item: Addon, bot: AddonBots[number], on: boolean, bots: AddonBots, plugin?: InstalledPlugin): Promise<unknown> {
  if (item.kind === "plugin") {
    if (!plugin) return;
    const now = plugin.bots === "all" ? bots.map((entry) => entry.rawId) : plugin.bots;
    const next = on ? [...new Set([...now, bot.rawId])] : now.filter((id) => id !== bot.rawId);
    if (!next.length) return showToast("Choose at least one bot, or turn the plugin off.", "info");
    return pluginCalls.setBots(item.id, next, plugin.revision);
  }
  const key = offKey(item);
  const off = (bot[key] ?? []).filter((id) => id !== item.id);
  return api.setBotIntegrations(bot.id, { [key]: on ? off : [...off, item.id] });
}

/** Where an item's own settings are. */
export function addonHref(item: Addon): string {
  const id = encodeURIComponent(item.id);
  return item.kind === "bot" ? "/bot/" + id : item.kind === "skill" ? "/skills/" + id : item.kind === "app" ? "/tools/" + id
    : item.kind === "plugin" ? String(pluginHref(item.id)) : "/workflow/" + id;
}
export const itemHref = (item: Addon) => "/market/item?key=" + encodeURIComponent(item.key);

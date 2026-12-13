import { AppState } from "react-native";
import { bindBotHost, pooledEntries, prepareShortcutPairings, switchComputer, wakeShortcutHost } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { hostOfId, idForHost } from "@/state/unified";

const changed = "The computer changed. Run the shortcut again.";
const unavailable = "Choose an available bot in Botkins.";

/** A saved ID is not authorization. Wait for this computer's live roster, not
 * the first Unified sync (which can come from any peer) or a boot snapshot. */
export async function shortcutTarget(host: string | undefined, bot: string | undefined, signal: AbortSignal, botHost?: string) {
  await prepareShortcutPairings();
  const initial = useApp.getState();
  const target = host ?? initial.pairing?.serverId;
  if (!target || !initial.pairings.some(item => item.serverId === target)) throw new Error("This computer isn’t paired with Botkins.");
  if (botHost && botHost !== target) throw new Error("Choose an agent from the selected computer.");
  if (signal.aborted || AppState.currentState !== "active") throw new Error("Shortcut cancelled.");
  if (target !== initial.pairing?.serverId && !initial.unified) {
    // Unified may have only one included computer. Never disable it to use an excluded host.
    if (usePrefs.getState().unifiedHosts) throw new Error("Include this computer in Unified first.");
    await switchComputer(target);
  }
  const { pairing, unified } = useApp.getState();
  const primary = pairing?.serverId;
  if (!primary || (!unified && target !== primary)) throw new Error(changed);
  const wanted = bot ? idForHost(target, bot, primary) : undefined;
  if (signal.aborted || AppState.currentState !== "active") throw new Error("Shortcut cancelled.");
  wakeShortcutHost(target);

  function ready() {
    const state = useApp.getState();
    if (signal.aborted || AppState.currentState !== "active") throw new Error("Shortcut cancelled.");
    if (state.pairing?.serverId !== primary || state.unified !== unified || !state.pairings.some(item => item.serverId === target)) throw new Error(changed);
    const source = unified ? pooledEntries().find(entry => entry.pairing.serverId === target) : state;
    if (!source) throw new Error("Include this computer in Unified first.");
    if (source.link === "revoked") throw new Error("Pair with this computer again.");
    if (source.link !== "online" || !source.synced || !source.parts.bots) return;
    if (source.parts.meta?.serverId && source.parts.meta.serverId !== target) throw new Error(changed);
    const agent = source.parts.bots.find(item => !item.hidden && (!wanted || item.id === wanted));
    if (!agent || hostOfId(agent.id, primary ?? null) !== target) throw new Error(unavailable);
    return agent.id;
  }

  const id = ready() ?? await new Promise<string>((resolve, reject) => {
    const stop = useApp.subscribe(() => {
      try {
        const next = ready();
        if (next) { cleanup(); resolve(next); }
      } catch (error) { cleanup(); reject(error); }
    });
    const cancel = () => { cleanup(); reject(new Error("Shortcut cancelled.")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Your computer could not be reached.")); }, 8_000);
    function cleanup() {
      clearTimeout(timer);
      stop();
      signal.removeEventListener("abort", cancel);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
  const bound = bindBotHost(id);
  function check() {
    if (bound.hostId !== target || !bound.isAlive() || ready() !== id) throw new Error(changed);
  }
  check();
  return { id, check, create: () => bound.createChat(signal) };
}

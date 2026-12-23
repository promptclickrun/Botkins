import type { State } from "./types";

export function settingsHostId({ remote }: State) {
  return remote?.unified ? remote.settingsHost ?? "local" : remote?.using?.id ?? "local";
}

/** Keep scoped entity ids for IPC. Only host preference lists (muted bots, etc.) use raw ids. */
export function settingsState(state: State): State | undefined {
  const { remote } = state;
  if (!remote?.unified) return state;
  const id = settingsHostId(state);
  const view = remote.settingsView;
  if (id !== "local" && (!view || view.host.id !== id || view.host.state !== "online")) return;
  const here = (item: object) => ("hostId" in item ? item.hostId : "local") === id;
  const scoped = {
    ...state,
    bots: state.bots.filter(here),
    chats: state.chats.filter(here),
    projects: state.projects?.filter(here),
    channels: state.channels?.filter(here),
    sections: state.sections?.filter(here),
    tasks: state.tasks?.filter(here),
    runs: state.runs?.filter(here),
  };
  if (!view || id === "local") return scoped;
  const { host, settings, proactive, ...details } = view;
  return {
    ...scoped, ...details, remote: { ...remote, using: host },
    // Synced display preferences apply to the renderer, not just the selected computer.
    settings: {
      ...settings, appearance: state.settings.appearance, sidebar: state.settings.sidebar, chatDisplay: state.settings.chatDisplay,
      work: state.settings.work, tools: state.settings.tools, showThinking: state.settings.showThinking, botTap: state.settings.botTap,
      completionPosition: state.settings.completionPosition, busyDelivery: state.settings.busyDelivery, inboxPinView: state.settings.inboxPinView,
      animateReplies: state.settings.animateReplies,
    },
    nodeHost: undefined, taskLimits: undefined, replyLimits: undefined, modelHolds: undefined,
    proactive: proactive && { ...proactive, bots: Object.fromEntries(scoped.bots.flatMap(({ id }) => {
      const agent = state.proactive?.bots[id];
      return agent ? [[id, agent]] : [];
    })) },
  };
}

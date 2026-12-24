export type MarketPersonality = {
  id: string;
  name: string;
  summary: string;
  author: string;
  version: string;
  marketplaceName: string;
  example?: string;
};

export type Personality = { id: string; name: string; text: string; revision: string; source?: MarketPersonality };
export type PersonalityLibrary = { items: Personality[]; current: string; activeId?: string };
export type PersonalityAction =
  | { op: "save"; name: string; text: string; id?: string; revision?: string }
  | { op: "remove"; id: string; revision: string }
  | { op: "assign"; id: string; revision: string; previous: string }
  | { op: "clear"; previous: string }
  | { op: "install"; token: string; previous?: string };

export type PersonalityPreview = MarketPersonality & { text: string; token: string; current: string };
export type PersonalityDraft = { name: string; text: string; id?: string; revision?: string };
export function personalityCredit(source: MarketPersonality) {
  return [...new Set([source.author, source.marketplaceName]), source.version].join(" · ");
}
type Target = string | null;
type PersonalityApi = {
  personalities(bot: Target): Promise<PersonalityLibrary>;
  setPersonality(bot: Target, action: PersonalityAction): Promise<PersonalityLibrary>;
  "market.personalityList"(bot: Target): Promise<{ items: MarketPersonality[]; errors: string[] }>;
  "market.personalityPreview"(bot: Target, id: string): Promise<PersonalityPreview>;
};
type Panel = {
  library?: PersonalityLibrary;
  listings?: MarketPersonality[];
  warning?: string;
  selected?: string;
  preview?: PersonalityPreview;
  loading?: boolean;
  saving?: boolean;
  error?: string;
  notice?: string;
};

export function currentPersonality(library: PersonalityLibrary) {
  return library.items.find(p => p.id === library.activeId)?.name ?? (library.current.trim() ? "Custom" : "None");
}

/** The line beside a bot's name on both apps. */
export function personalityInUse(library: PersonalityLibrary) {
  return library.current.trim() || library.items.some(p => p.id === library.activeId) ? "Using " + currentPersonality(library) : "No personality";
}

export function assignmentPrompt(name: string, bot: string, install = false) {
  return {
    title: `Use ${name} for ${bot}?`,
    body: (install ? "This saves the reviewed personality to your library. " : "") +
      "Your bot will use it on the next reply. Any custom personality in use will be saved first.",
    confirm: `Use for ${bot}`,
  };
}
export const removePrompt = (name: string) => ({
  title: `Remove ${name}?`, body: "This removes it from your library. Bots already using it keep their own copies.", confirm: "Remove", danger: true,
});
export const clearPrompt = (bot: string) => ({
  title: `Clear ${bot}'s personality?`, body: "This clears PERSONALITY.md for this bot. Saved personalities stay in your library.", confirm: "Clear", danger: true,
});

// One mounted view, one computer and bot. Ignore late previews after a new selection or unmount.
export function personalityPanel(api: PersonalityApi, bot: Target, market: boolean) {
  let state: Panel = { loading: true };
  let request = 0;
  const listeners = new Set<() => void>();
  function update(patch: Panel) {
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  }
  function failed(id: number, e: unknown) {
    if (id === request) update({ error: e instanceof Error ? e.message : String(e), loading: false, saving: false });
  }
  async function load() {
    if (state.saving) return;
    const id = ++request;
    update({ loading: true, selected: undefined, preview: undefined, error: undefined, notice: undefined });
    try {
      if (market) {
        const { items, errors } = await api["market.personalityList"](bot);
        if (id === request) update({ listings: items, warning: errors.join("\n"), loading: false });
      } else {
        const library = await api.personalities(bot);
        if (id === request) update({ library, selected: library.activeId ?? library.items[0]?.id, loading: false });
      }
    } catch (e) { failed(id, e); }
  }
  async function select(selected?: string) {
    if (state.saving) return;
    const id = ++request;
    update({ selected, preview: undefined, error: undefined, notice: undefined, loading: !!selected && market });
    if (!market || !selected) return;
    try {
      const preview = await api["market.personalityPreview"](bot, selected);
      if (id === request) update({ preview, loading: false });
    } catch (e) { failed(id, e); }
  }
  async function change(action: PersonalityAction, notice: string) {
    if (state.saving || state.loading || !listeners.size) return false;
    const id = ++request;
    update({ saving: true, error: undefined, notice: undefined });
    try {
      const library = await api.setPersonality(bot, action);
      if (id !== request) return false;
      const selected = action.op === "save" ? action.id ?? library.items.find(p => p.name === action.name.trim())?.id
        : action.op === "install" ? undefined : action.op === "remove" ? library.items[0]?.id : state.selected;
      update({ library, selected, preview: undefined, notice, saving: false });
      return true;
    } catch (e) { failed(id, e); return false; }
  }
  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); if (!listeners.size) request++; };
    },
    snapshot: () => state, load, select, change,
  };
}

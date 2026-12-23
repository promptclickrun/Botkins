// Lists a computer is asked for (its models, its providers, their plans and limits), kept apart for
// each computer. In the unified view one window shows the bots of several computers, and a bot's turn
// runs on its own computer with that computer's providers, so a picker for a bot, chat, routine or task
// must list that computer's models, whichever computer Settings applies to. Shared with the phone
// (`mobile/src/state/hostLists.ts` re-exports it). Plain logic only.

/** The key of the computer Settings applies to (or the one in use, outside the unified view). */
export const SETTINGS_LIST_KEY = "";

/** The key a list is kept under: a computer's id, or SETTINGS_LIST_KEY. */
export function hostListKey(hostId?: string | null): string {
  return typeof hostId === "string" && hostId ? hostId : SETTINGS_LIST_KEY;
}

/** What `listHost` and `hostListsWatch` read of the window's state. */
export type HostListState = {
  providers?: { revision?: number } | null;
  remote?: {
    unified?: boolean;
    using?: { id?: string } | null;
    settingsHost?: string;
    unifiedHosts?: Array<{ id: string; state?: string; providersRevision?: number; local?: boolean }>;
  } | null;
};

/**
 * The computer whose lists a picker for an item shows: in the unified view, the computer the item lives
 * on (its `hostId`). Outside it there is one computer, so the item's own tag (if any) is not used.
 */
export function listHost(state: HostListState | undefined | null, hostId?: string | null): string | undefined {
  return state?.remote?.unified && typeof hostId === "string" && hostId ? hostId : undefined;
}

/** `reset`: forget a key's list now (it belongs to another computer, or to none). `reload`: ask again. */
export type HostListSignal = { kind: "reset" | "reload"; key: string };

type Seen = { who: string; revision: number | undefined; online: boolean };

/**
 * Follows the window's state and says which kept lists to ask again or forget:
 * - a computer's providers revision went up (a sign-in, a provider switched on or off): reload;
 * - a computer came back online (it reconnected): reload;
 * - the key names another computer than before (Settings now applies to another one, another
 *   computer is in use, a computer left the unified view): reset, so its old list never shows.
 * The first state seen asks again too: a slow provider may have finished after the first load began.
 */
export function hostListsWatch() {
  const seen = new Map<string, Seen>();
  return (state: HostListState | undefined | null): HostListSignal[] => {
    const remote = state?.remote ?? null;
    const now = new Map<string, Seen>();
    if (remote?.unified) {
      const rows = remote.unifiedHosts ?? [];
      const settings = remote.settingsHost || "local";
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || !row.id) continue;
        now.set(row.id, { who: row.id, revision: row.providersRevision, online: row.local === true || row.state === "online" });
      }
      const own = now.get(settings);
      now.set(SETTINGS_LIST_KEY, {
        who: "unified:" + settings,
        revision: own?.revision ?? (settings === "local" ? state?.providers?.revision : undefined),
        online: own?.online ?? true,
      });
    } else {
      now.set(SETTINGS_LIST_KEY, { who: "one:" + (remote?.using?.id ?? "local"), revision: state?.providers?.revision, online: true });
    }
    const out: HostListSignal[] = [];
    for (const [key, before] of seen) {
      if (!now.has(key)) out.push({ kind: "reset", key });
      else if (now.get(key)!.who !== before.who) out.push({ kind: "reset", key });
    }
    for (const [key, next] of now) {
      const before = seen.get(key);
      if (before && before.who !== next.who) continue; // reset above; a reset key is asked again by its subscribers
      if (!before || next.revision !== before.revision || (next.online && !before.online)) out.push({ kind: "reload", key });
    }
    seen.clear();
    for (const [key, value] of now) seen.set(key, value);
    return out;
  };
}

/** One kept list: its value, its last error, and whether a load is running. */
export type HostListEntry<T> = { value?: T; error?: string; loading: boolean };

const BLANK = Object.freeze({ loading: false }) as HostListEntry<never>;

/**
 * Lists kept per computer, each with its own loader: a load asked for while one runs waits for it, then
 * runs once more. An answer that arrives after its key was reset is dropped, so a list is only ever
 * shown for the computer that gave it. `subscribe(key)` and `getter(key)` are the same functions for
 * a key every time (React's useSyncExternalStore subscribes again when they change).
 */
export function createHostLists<T>(
  load: (hostId: string | undefined, refresh: boolean) => Promise<T>,
  { onFirstUse, plainError = (e) => String(e instanceof Error ? e.message : e) }: { onFirstUse?: () => void; plainError?: (e: unknown) => string } = {},
) {
  const entries = new Map<string, HostListEntry<T>>();
  const generation = new Map<string, number>();
  const running = new Map<string, Promise<void>>();
  const again = new Map<string, boolean>();
  const listeners = new Map<string, Set<() => void>>();
  const subscribers = new Map<string, (fn: () => void) => () => void>();
  const getters = new Map<string, () => HostListEntry<T>>();

  const get = (key: string): HostListEntry<T> => entries.get(key) ?? (BLANK as HostListEntry<T>);
  const set = (key: string, next: HostListEntry<T>) => {
    entries.set(key, next);
    listeners.get(key)?.forEach((l) => l());
  };
  const used = (key: string) => entries.has(key) || (listeners.get(key)?.size ?? 0) > 0;

  function reload(key: string, refresh = false): Promise<void> {
    const pending = running.get(key);
    if (pending) {
      again.set(key, (again.get(key) ?? false) || refresh);
      return pending;
    }
    const gen = generation.get(key) ?? 0;
    set(key, { ...get(key), loading: true });
    const done = load(key || undefined, refresh)
      .then(
        (value) => {
          if ((generation.get(key) ?? 0) === gen) set(key, { value, loading: false });
        },
        // A failed reload keeps the list it had, so a picker doesn't empty out over a blip.
        (e) => {
          if ((generation.get(key) ?? 0) === gen) set(key, { value: get(key).value, error: plainError(e) || "Something went wrong.", loading: false });
        },
      )
      .finally(() => {
        if (running.get(key) === done) running.delete(key);
        if ((generation.get(key) ?? 0) !== gen) return;
        if (again.has(key)) {
          const r = again.get(key)!;
          again.delete(key);
          void reload(key, r);
        }
      });
    running.set(key, done);
    return done;
  }

  /** Asks again without showing that it does: a failure leaves what is shown as it was. */
  function revalidate(key: string): Promise<void> {
    const pending = running.get(key);
    if (pending) {
      again.set(key, again.get(key) ?? false);
      return pending;
    }
    const gen = generation.get(key) ?? 0;
    return load(key || undefined, false).then(
      (value) => {
        if ((generation.get(key) ?? 0) === gen && !running.has(key)) set(key, { value, loading: false });
      },
      () => {},
    );
  }

  /** Forgets a key's list and any load under way for it; asks again at once when a picker shows it. */
  function reset(key: string) {
    generation.set(key, (generation.get(key) ?? 0) + 1);
    running.delete(key);
    again.delete(key);
    const watched = (listeners.get(key)?.size ?? 0) > 0;
    entries.delete(key);
    listeners.get(key)?.forEach((l) => l());
    if (watched) void reload(key);
  }

  /** Replaces a key's cached value immediately (e.g. after a manual refresh returned a fresh list). */
  function replace(key: string, value: T) {
    set(key, { value, loading: false });
  }

  /** Runs an explicit loader (such as a manual refresh), commits its result if the key wasn't reset, and rethrows errors without clobbering existing cached lists. */
  async function update(key: string, fn: () => Promise<T>): Promise<T> {
    const gen = generation.get(key) ?? 0;
    const before = get(key);
    set(key, { ...before, loading: true });
    try {
      const value = await fn();
      if ((generation.get(key) ?? 0) === gen) set(key, { value, loading: false });
      return value;
    } catch (e) {
      if ((generation.get(key) ?? 0) === gen) {
        const cur = get(key);
        set(key, {
          value: cur.value,
          ...(cur.value === undefined ? { error: plainError(e) || "Something went wrong." } : cur.error ? { error: cur.error } : {}),
          loading: false,
        });
      }
      throw e;
    }
  }

  return {
    get,
    reload,
    revalidate,
    reset,
    replace,
    update,
    /** Asks again only for a key that is shown or was loaded: a computer nobody looked at costs nothing. */
    reloadIfUsed(key: string) {
      if (used(key)) void reload(key);
    },
    /** Forgets every list (another computer was paired, or the phone left the unified view). */
    resetAll() {
      for (const key of new Set([...entries.keys(), ...running.keys()])) reset(key);
    },
    revalidateLoaded() {
      for (const [key, entry] of entries) if (entry.value !== undefined) void revalidate(key);
    },
    /** Asks every loaded key again. */
    reloadLoaded() {
      for (const [key, entry] of entries) if (entry.value !== undefined) void reload(key);
    },
    getter(key: string) {
      let fn = getters.get(key);
      if (!fn) getters.set(key, (fn = () => get(key)));
      return fn;
    },
    subscribe(key: string) {
      let fn = subscribers.get(key);
      if (!fn) {
        fn = (listener: () => void) => {
          let set = listeners.get(key);
          if (!set) listeners.set(key, (set = new Set()));
          set.add(listener);
          onFirstUse?.();
          const entry = get(key);
          if (entry.value === undefined && !entry.loading && !entry.error) void reload(key);
          return () => {
            set!.delete(listener);
          };
        };
        subscribers.set(key, fn);
      }
      return fn;
    },
  };
}

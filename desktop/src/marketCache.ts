import { useEffect, useRef, useState } from "react";
import type {
  FeaturedSkill,
  MarketAgent,
  MarketCatalog,
  PluginListing,
  PluginMarketplace,
  SkillInfo,
  State,
} from "./types";
import { errorText } from "./SettingsRows";
import { teamCan } from "./teamAccess";
import { warmMcpCatalog } from "./McpCatalog";

const api = window.botkins;
/** Client cache freshness window; explicit Refresh always bypasses this. */
const CLIENT_TTL = 5 * 60_000;
const AGENT_TEMPLATES = "agent-templates-v1";
const FEATURED_SKILLS = "skills-featured-v1";
const MARKETPLACE_V2 = "marketplace-v2-v1";

type Entry<T> = { value: T; at: number };

function hostKey(remote?: State["remote"]) {
  return remote?.using?.id ?? "here";
}

function createStore<T>(loader: () => Promise<T>) {
  const cache = new Map<string, Entry<T>>();
  const inflight = new Map<string, Promise<T>>();
  const listeners = new Set<(host: string, value: T) => void>();

  function peek(host: string): T | undefined {
    return cache.get(host)?.value;
  }

  function isFresh(host: string): boolean {
    const hit = cache.get(host);
    return Boolean(hit && Date.now() - hit.at < CLIENT_TTL);
  }

  function set(host: string, value: T) {
    cache.set(host, { value, at: Date.now() });
    for (const listener of listeners) listener(host, value);
  }

  function invalidate(host: string) {
    const hit = cache.get(host);
    if (hit) hit.at = 0;
  }

  function load(host: string, force = false): Promise<T> {
    if (!force && isFresh(host)) return Promise.resolve(cache.get(host)!.value);
    const active = inflight.get(host);
    if (active && !force) return active;
    const pending = loader()
      .then((value) => {
        set(host, value);
        return value;
      })
      .finally(() => {
        if (inflight.get(host) === pending) inflight.delete(host);
      });
    inflight.set(host, pending);
    return pending;
  }

  function subscribe(listener: (host: string, value: T) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { peek, isFresh, set, invalidate, load, subscribe };
}

const agentsStore = createStore<MarketAgent[]>(async () => (await api["agents.browse"]({})).agents);
const featuredSkillsStore = createStore<FeaturedSkill[]>(() => api["skillsCatalog.featured"]());
const builtInSkillsStore = createStore<SkillInfo[]>(async () => (await api.skills()).skills.filter((skill) => skill.origin === "built-in"));
const v2CatalogStore = createStore<MarketCatalog>(() => api["market.catalog"]());
const pluginMarketsStore = createStore<PluginMarketplace[]>(() => api["plugins.marketplaces"]());
const defaultPluginBrowseStore = createStore<{ plugins: PluginListing[]; cursor?: string }>(() => api["plugins.browse"]({}));

export function invalidateMarketCache(remote?: State["remote"]) {
  const host = hostKey(remote);
  agentsStore.invalidate(host);
  featuredSkillsStore.invalidate(host);
  builtInSkillsStore.invalidate(host);
  v2CatalogStore.invalidate(host);
  pluginMarketsStore.invalidate(host);
  defaultPluginBrowseStore.invalidate(host);
}

function useCachedResource<T>(
  store: ReturnType<typeof createStore<T>>,
  host: string,
  enabled: boolean,
  refreshKey = 0,
  onErrorFallback?: T,
) {
  const [data, setData] = useState<T | undefined>(() => (enabled ? store.peek(host) : undefined));
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const lastRefreshKey = useRef(refreshKey);
  const lastRevision = useRef(revision);

  useEffect(() => {
    if (!enabled) {
      setData(undefined);
      return;
    }
    setData(store.peek(host));
    return store.subscribe((changedHost, value) => {
      if (changedHost === host) {
        setData(value);
        setError("");
      }
    });
  }, [store, host, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const force = refreshKey !== lastRefreshKey.current || revision !== lastRevision.current;
    lastRefreshKey.current = refreshKey;
    lastRevision.current = revision;
    if (force) setError("");
    store.load(host, force).then(
      (value) => {
        if (!live) return;
        setData(value);
        setError("");
      },
      (e) => {
        if (!live) return;
        if (onErrorFallback !== undefined && store.peek(host) === undefined) setData(onErrorFallback);
        else setError(errorText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [store, host, enabled, refreshKey, revision]);

  return { data, error, retry: () => setRevision((n) => n + 1) };
}

export function useMarketAgents(remote: State["remote"], enabled: boolean, refreshKey = 0) {
  return useCachedResource(agentsStore, hostKey(remote), enabled, refreshKey);
}

export function useFeaturedSkills(remote: State["remote"], enabled: boolean, refreshKey = 0, fallbackToEmpty = false) {
  return useCachedResource(featuredSkillsStore, hostKey(remote), enabled, refreshKey, fallbackToEmpty ? [] : undefined);
}

export function useBuiltInSkills(remote: State["remote"], enabled: boolean, refreshKey = 0) {
  return useCachedResource(builtInSkillsStore, hostKey(remote), enabled, refreshKey, []);
}

export function useMarketV2Catalog(remote: State["remote"], enabled: boolean, refreshKey = 0) {
  return useCachedResource(v2CatalogStore, hostKey(remote), enabled, refreshKey);
}

export function peekPluginMarkets(remote?: State["remote"]) {
  return pluginMarketsStore.peek(hostKey(remote));
}

export function setPluginMarketsCache(remote: State["remote"] | undefined, value: PluginMarketplace[]) {
  pluginMarketsStore.set(hostKey(remote), value);
}

export function loadPluginMarkets(remote?: State["remote"], force = false) {
  return pluginMarketsStore.load(hostKey(remote), force);
}

export function peekDefaultPluginBrowse(remote?: State["remote"]) {
  return defaultPluginBrowseStore.peek(hostKey(remote));
}

export function setDefaultPluginBrowseCache(
  remote: State["remote"] | undefined,
  value: { plugins: PluginListing[]; cursor?: string },
) {
  defaultPluginBrowseStore.set(hostKey(remote), value);
}

export function loadDefaultPluginBrowse(remote?: State["remote"], force = false) {
  return defaultPluginBrowseStore.load(hostKey(remote), force);
}

const warmedHosts = new Set<string>();

/**
 * Quietly warms Marketplace catalogs into memory after the desktop window settles so the first
 * Marketplace visit opens with cards ready instead of a loading placeholder.
 */
export function warmMarketCache(state: State) {
  const using = state.remote?.using;
  const host = hostKey(state.remote);
  if (warmedHosts.has(host)) return;
  warmedHosts.add(host);
  const caps = using?.capabilities;
  const hasCap = (cap: string) => !caps || caps.includes(cap);
  if (hasCap(AGENT_TEMPLATES) && typeof api["agents.browse"] === "function" && teamCan(state, "agents", "create")) {
    void agentsStore.load(host).catch(() => {});
  }
  if (hasCap("skills-catalog-v1") && hasCap(FEATURED_SKILLS) && typeof api["skillsCatalog.featured"] === "function" && teamCan(state, "skills", "read")) {
    void featuredSkillsStore.load(host).catch(() => {});
  }
  if (hasCap(MARKETPLACE_V2) && typeof api["market.catalog"] === "function") {
    void v2CatalogStore.load(host).catch(() => {});
  }
  if (hasCap("plugins-v1") && typeof api["plugins.browse"] === "function") {
    void pluginMarketsStore.load(host).catch(() => {});
    void defaultPluginBrowseStore.load(host).catch(() => {});
  }
  warmMcpCatalog(state);
}

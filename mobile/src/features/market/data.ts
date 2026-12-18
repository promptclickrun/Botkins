// Market's lists from the computer: the direct apps catalog, the featured skills and the bot
// templates, each shared across the landing and the section pages so switching tabs
// or revisiting Market renders immediately without waiting on another round trip.
import { useEffect } from "react";
import { create } from "zustand";
import type { FeaturedSkill, MarketAgent, MarketRecipeListResult, McpCatalog } from "@/link/types";
import { useCan, useCapability, useHostCapability, useOnline, usePart } from "@/state/hooks";
import { APP_ACCOUNTS, catalogForHost } from "../../../../desktop/src/shared/appAccounts";
import { api } from "@/state/link";
import { type AppState, useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { AGENTS_CAPABILITY } from "./agents/logic";
import { CATALOG_CAPABILITY, FEATURED_CAPABILITY } from "./catalog";

export const RECIPE_MARKET_CAPABILITY = "a2ui-recipes-market-v1";
export const MOBILE_A2UI_CATALOG_VERSION = 3;

const CLIENT_TTL = 5 * 60_000;

type CatalogSlot = { host?: string; catalog?: McpCatalog; error?: string };
const useCatalogStore = create<CatalogSlot>(() => ({}));
const EMPTY_CATALOG: CatalogSlot = {};

function catalogViewer(state: AppState) {
  const host = installHost(state);
  const meta = state.parts.meta;
  if (!host || !meta || (meta.serverId && meta.serverId !== host)) return;
  return JSON.stringify([host, meta.you?.kind === "member" ? meta.you.memberId : "owner", meta.capabilities.includes(APP_ACCOUNTS)]);
}

let running: Promise<void> | undefined;
let again = false;

/** Asks the computer for the apps catalog. A call while one runs asks once more after it. */
export function loadMcpCatalog(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  const host = catalogViewer(useApp.getState());
  if (!host) return Promise.resolve();
  running = api["mcpCatalog.list"]()
    .then(
      (catalog) => {
        if (catalogViewer(useApp.getState()) === host) useCatalogStore.setState({ host, catalog, error: undefined });
      },
      (error: unknown) => {
        if (catalogViewer(useApp.getState()) !== host) return;
        const message = error instanceof Error ? error.message : "The apps didn't load.";
        useCatalogStore.setState((was) => (was.host === host ? { ...was, error: message } : { host, catalog: undefined, error: message }));
      },
    )
    .finally(() => {
      running = undefined;
      if (again) {
        again = false;
        void loadMcpCatalog();
      }
    });
  return running;
}

/** The apps catalog on this computer, asked again when its tools change. */
export function useMcpCatalog() {
  const supported = useHostCapability(CATALOG_CAPABILITY);
  const accounts = useHostCapability(APP_ACCOUNTS);
  const allowed = useCan("mcp", "view");
  const online = useOnline();
  const host = useApp(catalogViewer);
  const tools = usePart("mcp");
  const ready = supported && allowed && online && !!host;
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => void loadMcpCatalog(), 120);
    return () => clearTimeout(timer);
  }, [ready, host, tools]);
  const slot = useCatalogStore((state) => (allowed && supported && host && state.host === host ? state : EMPTY_CATALOG));
  return { supported, allowed, accounts, viewer: host, catalog: catalogForHost(slot.catalog, accounts), error: slot.error };
}

// A number for each version of a part, so a key can say "the skills changed".
const versions = new WeakMap<object, number>();
let lastVersion = 0;
const versionOf = (part: object | undefined) => {
  if (!part) return 0;
  if (!versions.has(part)) versions.set(part, ++lastVersion);
  return versions.get(part)!;
};

type ListSlot<T> = { host?: string; key?: string; value?: T; error?: string; at?: number; loading?: boolean };
const useFeaturedStore = create<ListSlot<FeaturedSkill[]>>(() => ({}));
const useTemplatesStore = create<ListSlot<MarketAgent[]>>(() => ({}));
const EMPTY_FEATURED: ListSlot<FeaturedSkill[]> = {};
const EMPTY_TEMPLATES: ListSlot<MarketAgent[]> = {};

let featuredInflight: { key: string; promise: Promise<void> } | undefined;
let templatesInflight: { host: string; promise: Promise<void> } | undefined;

export function loadFeaturedSkills(skillsVersion: number, force = false): Promise<void> {
  const host = installHost(useApp.getState());
  if (!host) return Promise.resolve();
  const key = host + "|" + skillsVersion;
  const current = useFeaturedStore.getState();
  if (!force && current.key === key && current.value && current.at && Date.now() - current.at < CLIENT_TTL) {
    return Promise.resolve();
  }
  if (!force && featuredInflight?.key === key) return featuredInflight.promise;
  useFeaturedStore.setState((was) => (was.host === host ? { ...was, loading: true, error: undefined } : { host, loading: true }));
  const promise = api["skillsCatalog.featured"]()
    .then(
      (value) => {
        if (installHost(useApp.getState()) === host) {
          useFeaturedStore.setState({ host, key, value, error: undefined, at: Date.now(), loading: false });
        }
      },
      (error: unknown) => {
        if (installHost(useApp.getState()) !== host) return;
        const message = error instanceof Error ? error.message : "That didn't load.";
        useFeaturedStore.setState((was) => (was.host === host ? { ...was, key, error: message, loading: false } : { host, key, error: message, loading: false }));
      },
    )
    .finally(() => {
      if (featuredInflight?.promise === promise) featuredInflight = undefined;
    });
  featuredInflight = { key, promise };
  return promise;
}

export function loadTemplates(force = false): Promise<void> {
  const host = useApp.getState().pairing?.serverId;
  if (!host) return Promise.resolve();
  const current = useTemplatesStore.getState();
  if (!force && current.host === host && current.value && current.at && Date.now() - current.at < CLIENT_TTL) {
    return Promise.resolve();
  }
  if (!force && templatesInflight?.host === host) return templatesInflight.promise;
  useTemplatesStore.setState((was) => (was.host === host ? { ...was, loading: true, error: undefined } : { host, loading: true }));
  const promise = api["agents.browse"]({})
    .then(
      (page) => {
        if (useApp.getState().pairing?.serverId === host) {
          useTemplatesStore.setState({ host, value: page.agents, error: undefined, at: Date.now(), loading: false });
        }
      },
      (error: unknown) => {
        if (useApp.getState().pairing?.serverId !== host) return;
        const message = error instanceof Error ? error.message : "That didn't load.";
        useTemplatesStore.setState((was) => (was.host === host ? { ...was, error: message, loading: false } : { host, error: message, loading: false }));
      },
    )
    .finally(() => {
      if (templatesInflight?.promise === promise) templatesInflight = undefined;
    });
  templatesInflight = { host, promise };
  return promise;
}

/** The featured skills (skills-featured-v1), asked again when the skills change (to show Installed). */
export function useFeaturedSkills() {
  const supported = useCapability(FEATURED_CAPABILITY);
  const allowed = useCan("skills", "read");
  const online = useOnline();
  const host = useApp(installHost);
  const skills = usePart("skills");
  const skillsVer = versionOf(skills);
  const ready = supported && allowed && online && !!host;
  useEffect(() => {
    if (!ready) return;
    void loadFeaturedSkills(skillsVer);
  }, [ready, host, skillsVer]);
  const slot = useFeaturedStore((state) => (state.host === host ? state : EMPTY_FEATURED));
  return {
    supported,
    allowed,
    value: slot.value,
    error: slot.error,
    loading: ready && slot.value === undefined && !slot.error,
    retry: () => loadFeaturedSkills(skillsVer, true),
  };
}

/** Every template the computer's marketplaces offer (agents.browse with nothing narrowed). */
export function useTemplates() {
  const supported = useCapability(AGENTS_CAPABILITY);
  const allowed = useCan("agents", "create");
  const online = useOnline();
  const host = useApp((state) => state.pairing?.serverId);
  const ready = supported && allowed && online && !!host;
  useEffect(() => {
    if (!ready) return;
    void loadTemplates();
  }, [ready, host]);
  const slot = useTemplatesStore((state) => (state.host === host ? state : EMPTY_TEMPLATES));
  return {
    supported,
    allowed,
    value: slot.value,
    error: slot.error,
    loading: ready && slot.value === undefined && !slot.error,
    retry: () => loadTemplates(true),
    reload: () => loadTemplates(true),
  };
}

const useRecipesStore = create<ListSlot<MarketRecipeListResult>>(() => ({}));
const EMPTY_RECIPES: ListSlot<MarketRecipeListResult> = {};
let recipesInflight: { host: string; promise: Promise<void> } | undefined;

export const recipeHost = (s: AppState) => (s.unified && s.settingsHostId) || s.pairing?.serverId;

export function loadRecipes(force = false): Promise<void> {
  const host = recipeHost(useApp.getState());
  if (!host) return Promise.resolve();
  const current = useRecipesStore.getState();
  if (!force && current.host === host && current.value && current.at && Date.now() - current.at < CLIENT_TTL) {
    return Promise.resolve();
  }
  if (!force && recipesInflight?.host === host) return recipesInflight.promise;
  useRecipesStore.setState((was) => (was.host === host ? { ...was, loading: true, error: undefined } : { host, loading: true }));
  const promise = api["market.recipeList"]({
    refresh: force,
    clientCatalogVersion: MOBILE_A2UI_CATALOG_VERSION,
  })
    .then(
      (value) => {
        if (recipeHost(useApp.getState()) === host && recipesInflight?.promise === promise) {
          useRecipesStore.setState({ host, value, error: value.error || undefined, at: Date.now(), loading: false });
        }
      },
      (error: unknown) => {
        if (recipeHost(useApp.getState()) !== host || recipesInflight?.promise !== promise) return;
        const message = error instanceof Error ? error.message : "Could not load Marketplace recipes.";
        useRecipesStore.setState((was) => (was.host === host ? { ...was, error: message, loading: false } : { host, error: message, loading: false }));
      },
    )
    .finally(() => {
      if (recipesInflight?.promise === promise) recipesInflight = undefined;
    });
  recipesInflight = { host, promise };
  return promise;
}

export function useRecipes() {
  const supported = useCapability(RECIPE_MARKET_CAPABILITY);
  const allowed = useCan("skills", "read");
  const online = useOnline();
  const host = useApp(recipeHost);
  const ready = supported && allowed && online && !!host;
  useEffect(() => {
    if (!ready) return;
    void loadRecipes();
  }, [ready, host]);
  const slot = useRecipesStore((state) => (state.host === host ? state : EMPTY_RECIPES));
  return {
    supported,
    allowed,
    value: slot.value,
    recipes: slot.value?.recipes ?? [],
    error: slot.error,
    loading: ready && slot.value === undefined && !slot.error,
    reload: () => loadRecipes(true),
  };
}

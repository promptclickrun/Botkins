// The wiki as the phone last read it. Screens keep showing what they have while a newer copy loads,
// and read again whenever the wiki changes on the computer (revs.wiki).
import { useEffect, useState } from "react";
import { create } from "zustand";
import { onComputerChange, useApp } from "@/state/store";
import type { WikiPage, WikiTree, WikiVersion } from "@/link/types";
import { useOnline, usePart, useCan, useMember } from "@/state/hooks";
import { api } from "@/state/link";
import { message } from "./model";

type Held = {
  tree?: WikiTree;
  /** A page by the path it was asked for. null: there is no such page. */
  pages: Record<string, WikiPage | null>;
  history: Record<string, WikiVersion[]>;
  /** Why a page couldn't be read, when it wasn't because it is gone. */
  errors: Record<string, string>;
};
export const useWiki = create<Held>(() => ({ pages: {}, history: {}, errors: {} }));
// Don't let a read that started before a host or access change restore old content.
let generation = 0;
function clearWiki() {
  generation++;
  useWiki.setState({ tree: undefined, pages: {}, history: {}, errors: {} });
}
onComputerChange(clearWiki);
function accessKey({ parts }: ReturnType<typeof useApp.getState>) {
  const team = parts.team;
  return team && "me" in team ? JSON.stringify([team.me.memberId, team.me.role.perms.wiki, team.me.role.pages]) : parts.meta?.you?.kind;
}
useApp.subscribe((next, previous) => {
  if (accessKey(next) !== accessKey(previous)) clearWiki();
});

export function useCanReadPage(path: string) {
  const view = useCan("wiki", "view");
  const team = usePart("team");
  const pages = team && "me" in team && team.me.role.pages;
  return view && (!Array.isArray(pages) || pages.includes(path));
}

const GONE = /no wiki page|nothing in the wiki/i;

export async function loadTree(): Promise<WikiTree | undefined> {
  const started = generation;
  try {
    const tree = await api.wikiTree();
    if (generation !== started) return;
    useWiki.setState({ tree });
    return tree;
  } catch {
    return undefined;
  }
}

export async function loadPage(path: string): Promise<WikiPage | undefined> {
  const started = generation;
  try {
    const page = await api.wikiPage(path);
    if (generation !== started) return;
    useWiki.setState((held) => {
      const { [path]: _, ...errors } = held.errors;
      return { pages: { ...held.pages, [path]: page }, errors };
    });
    return page;
  } catch (error) {
    if (generation !== started) return;
    const text = message(error);
    if (GONE.test(text)) useWiki.setState((held) => ({ pages: { ...held.pages, [path]: null } }));
    else useWiki.setState((held) => ({ errors: { ...held.errors, [path]: text } }));
    return undefined;
  }
}

export async function loadHistory(path: string) {
  const started = generation;
  try {
    const versions = await api.wikiHistory(path);
    if (generation !== started) return;
    useWiki.setState((held) => ({ history: { ...held.history, [path]: versions } }));
  } catch {
    // The list on screen stays as it was.
  }
}

/** Keeps what the phone knows of a page under its new path, so the screen doesn't empty while it reloads. */
export function moveCached(from: string, to: string) {
  useWiki.setState((held) => {
    const page = held.pages[from];
    const { [from]: _, ...pages } = held.pages;
    return { pages: page ? { ...pages, [to]: { ...page, path: to } } : pages };
  });
}

/** Forgets a page, after it was moved or removed here. */
export function forgetPage(path: string) {
  useWiki.setState((held) => {
    const { [path]: _, ...pages } = held.pages;
    return { pages };
  });
}

/** The tree, read again when the wiki changes; `refresh` is for pull to refresh. */
export function useWikiTree() {
  const revision = usePart("revs")?.wiki;
  const access = useApp(accessKey);
  const online = useOnline();
  const allowed = useCan("wiki", "view");
  const tree = useWiki((held) => held.tree);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (online && allowed) void loadTree();
    if (!allowed) useWiki.setState({ tree: undefined, pages: {}, history: {}, errors: {} });
  }, [online, revision, allowed, access]);
  const refresh = async () => {
    setRefreshing(true);
    await loadTree();
    setRefreshing(false);
  };
  return { tree, refreshing, refresh };
}

/** One page, read again when the wiki changes. `page` is null when the page is gone. */
export function useWikiPage(path: string) {
  const revision = usePart("revs")?.wiki;
  const access = useApp(accessKey);
  const online = useOnline();
  const allowed = useCanReadPage(path);
  const page = useWiki((held) => held.pages[path]);
  const error = useWiki((held) => held.errors[path]);
  const history = useWiki((held) => held.history[path]);
  const versions = useMember() ? 0 : page?.versions ?? 0;
  useEffect(() => {
    if (online && path && allowed) void loadPage(path);
  }, [online, path, revision, allowed, access]);
  useEffect(() => {
    if (online && path && versions > 0) void loadHistory(path);
  }, [online, path, revision, versions]);
  return { page, error, history: versions > 0 ? history : undefined };
}

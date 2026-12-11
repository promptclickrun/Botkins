// The chat menu needs just two numbers. Share them among visible menus for the same checkout.
// Drop the entry with the last reader so returning to a project always refreshes it.
import { useEffect, useState } from "react";
import type { ProjectChanges } from "@/link/types";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { useOnShow } from "@/ui/useOnShow";

type Counts = { added: number; removed: number } | undefined;
type Listener = (counts: Counts) => void;
const entries = new Map<string, ReturnType<typeof watchFolder>>();
const keyFor = (host: string | null, project: string, folder: string) => JSON.stringify([host, project, folder]);

function watchFolder(project: string, folder: string, primary: string) {
  const readers = new Set<Listener>();
  let counts: Counts;
  let pending = false;
  let again = false;
  let revision = 0;
  function publish(result: ProjectChanges) {
    revision++;
    counts = result.repo ? { added: result.added, removed: result.removed } : undefined;
    for (const send of readers) send(counts);
  }
  async function refresh() {
    if (!readers.size) return;
    if (pending) {
      again = true;
      return;
    }
    pending = true;
    const before = revision;
    try {
      const result = await api.projectChanges(project, folder, "counts");
      if (before === revision) publish(result);
    } catch {
      // Retain the last good counts through a transient disconnect.
    } finally {
      pending = false;
      if (again) {
        again = false;
        void refresh();
      }
    }
  }

  const stop = useApp.subscribe((state, prev) => {
    if (state.pairing?.serverId !== primary) return;
    if (state.link === "online" && prev.link !== "online") return void refresh();
    const active = state.parts.live?.active;
    const prior = prev.parts.live?.active;
    if (!prior?.length || active === prior) return;
    // Compare chat ids, since one turn can start in the same batch that another ends.
    const ended = prior.filter((id) => !active?.includes(id));
    if (!ended.length) return;
    // Two projects can share a checkout. The same path on a different computer is unrelated.
    const host = hostOfId(project, primary);
    if (prev.parts.chats?.some((chat) => {
      if (!chat.projectId || !ended.includes(chat.id) || hostOfId(chat.projectId, primary) !== host) return false;
      const path = chat.folder ?? prev.parts.projects?.find((p) => p.id === chat.projectId)?.folder;
      return path === folder;
    })) void refresh();
  });
  return {
    readers, publish, stop,
    add(send: Listener) {
      readers.add(send);
      send(counts);
      if (readers.size === 1) void refresh();
    },
  };
}

/** A refresh or commit in the Changes sheet also updates the menu underneath it. */
export async function readProjectChanges(project: string, folder?: string) {
  const host = hostOfId(project, useApp.getState().pairing?.serverId ?? null);
  const entry = folder ? entries.get(keyFor(host, project, folder)) : undefined;
  const result = await api.projectChanges(project, folder);
  entry?.publish(result);
  return result;
}

export function useChangeCounts(project?: string, folder?: string): Counts {
  const primary = useApp((state) => project ? state.pairing?.serverId : undefined);
  const visible = useAppActive(useOnShow(!!project && !!folder));
  const key = primary && project && folder ? keyFor(hostOfId(project, primary), project, folder) : undefined;
  const [saved, setSaved] = useState<{ key: string; counts: Counts }>();
  useEffect(() => {
    if (!visible || !key || !project || !folder || !primary) return;
    const entry = entries.get(key) ?? watchFolder(project, folder, primary);
    entries.set(key, entry);
    const send: Listener = (counts) => setSaved({ key, counts });
    entry.add(send);
    return () => {
      entry.readers.delete(send);
      if (!entry.readers.size) {
        entry.stop();
        entries.delete(key);
      }
    };
  }, [visible, key, primary, project, folder]);
  return saved && saved.key === key ? saved.counts : undefined;
}

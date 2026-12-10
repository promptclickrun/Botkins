// A chat's workspace files on the phone ("workspace-files-v1"): where the browser starts and its
// places, the folder at the top (moved by the path bar, Up and Back to the workspace), each folder read
// when it opens (four at a time), and a find by name under the folder at the top. Where the tree was
// and what was open are kept per chat while the app runs. The rows come from the desktop app's logic.
//
// After T3 Code's mobile file tree hook (apps/mobile/src/features/files/useFileTreeEntries.ts, MIT;
// see THIRD-PARTY-NOTICES.txt), cut down to what the computer's calls give.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FilePlace } from "@/link/types";
import { api } from "@/state/link";
import { type FindRow, findRows, flattenTree, type FolderState, restoreView, savedView, toggleExpanded } from "./tree";

const AT_ONCE = 4;
/** Where each chat's tree was and what was open, kept while the app runs. */
const remembered = new Map<string, ReturnType<typeof savedView>>();
const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

export function useFileTree(chatId: string, enabled: boolean) {
  const [start, setStart] = useState<string>();
  const [places, setPlaces] = useState<FilePlace[]>([]);
  const [top, setTop] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [folders, setFolders] = useState<Record<string, FolderState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [tries, setTries] = useState(0);
  const asked = useRef(new Set<string>());
  const queue = useRef<{ running: number; waiting: (() => Promise<void>)[] }>({ running: 0, waiting: [] });

  const load = useCallback(
    (path: string, again = false) => {
      if (asked.current.has(path) && !again) return;
      asked.current.add(path);
      setFolders((old) => ({ ...old, [path]: again && old[path]?.status === "ready" ? old[path]! : { status: "loading" } }));
      const next = () => {
        const job = queue.current.waiting.shift();
        if (!job) return;
        queue.current.running++;
        void job().finally(() => {
          queue.current.running--;
          next();
        });
      };
      queue.current.waiting.push(async () => {
        try {
          const listing = await api["files.list"]({ chatId, path });
          setFolders((old) => ({ ...old, [path]: { status: "ready", entries: listing.entries, omitted: listing.omitted } }));
        } catch (error) {
          asked.current.delete(path);
          setFolders((old) => ({ ...old, [path]: { status: "error", error: errorText(error, "That folder can't be read.") } }));
        }
      });
      if (queue.current.running < AT_ONCE) next();
    },
    [chatId],
  );

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setProblem(undefined);
    setFolders({});
    asked.current = new Set();
    api["files.places"](chatId).then(
      (answer) => {
        if (!live) return;
        const kept = restoreView(remembered.get(chatId));
        const first = kept.top ?? answer.start;
        setStart(answer.start);
        setPlaces(answer.places);
        setExpanded(kept.expanded);
        setTop(first);
        load(first);
        for (const path of kept.expanded) load(path);
      },
      (error: unknown) => live && setProblem(errorText(error, "Couldn't show this chat's files.")),
    );
    return () => {
      live = false;
    };
  }, [chatId, enabled, tries, load]);

  useEffect(() => {
    if (top) remembered.set(chatId, savedView(top, expanded));
  }, [chatId, top, expanded]);

  const rows = useMemo(() => (top ? flattenTree({ top, folders, expanded }) : []), [top, folders, expanded]);

  return {
    start,
    places,
    top,
    problem,
    rows,
    folders,
    expanded,
    /** Shows another folder at the top. */
    goTo: (path: string) => {
      setTop(path);
      load(path);
    },
    toggle: (path: string) => {
      if (!expanded.has(path)) load(path);
      setExpanded((old) => toggleExpanded(old, path));
    },
    refresh: () => {
      if (!top) return setTries((n) => n + 1);
      asked.current = new Set();
      load(top, true);
      for (const path of expanded) load(path, true);
    },
    retry: () => setTries((n) => n + 1),
  };
}

/** Find by name under the folder at the top, a moment after the typing stops. */
export function useFind(chatId: string, top: string | undefined, query: string) {
  const [found, setFound] = useState<{ query: string; top: string; rows: FindRow[]; notes: string[] } | { query: string; top: string; error: string }>();
  useEffect(() => {
    const text = query.trim();
    if (!text || !top) {
      setFound(undefined);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      api["files.find"]({ chatId, path: top, query: text }).then(
        (answer) =>
          live &&
          setFound({
            query: text,
            top,
            rows: findRows(answer),
            notes: [...(answer.more ? ["More matched. Type more of the name to narrow it."] : []), ...(answer.partial ? ["The search stopped early: there is a lot here. Go into a folder lower down to look further."] : [])],
          }),
        (error: unknown) => live && setFound({ query: text, top, error: errorText(error, "Couldn't search.") }),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [chatId, top, query]);
  return found && found.query === query.trim() && found.top === top ? found : undefined;
}

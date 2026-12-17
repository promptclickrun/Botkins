// The side pane's Files tab: a read-only browser of the computer's files ("workspace-files-v1";
// desktop/workspace-files.mjs). It opens at the chat's working folder; the path bar, Up and Back to
// the workspace move the folder at the top, up as far as the top of the disk. Folders are read when
// they open. A find field finds by name under the folder at the top. A file opens in the side pane's
// own preview, below the tree. Nothing here writes, renames or deletes.
//
// The layout, its density and the lazy folders are after T3 Code's file browser panel
// (apps/web/src/components/files/FileBrowserPanel.tsx, MIT; see THIRD-PARTY-NOTICES.txt). The tree
// is drawn by hand: rows of one height, only those in view.
import { ArrowUp, ChevronDown, ChevronRight, Ellipsis, File, FileCode, FileImage, FileText, Folder, FolderLock, FolderOpen, HardDrive, House, LocateFixed, RefreshCw, Search, X } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import LoadingGrid from "./LoadingGrid";
import { placeMenu } from "./menuPlacement";
import { needsUpdate, UpdateHost } from "./UpdateHost";
import { isMarkdownFile, isPdfFile } from "./shared/htmlFile";
import { openMarkdown } from "./markdownSession";
import { openPdf, pdfHost } from "./pdfSession";
import { codeLanguage, crumbs, type FileListing, type FilePlace, findRows, flattenTree, type FolderState, type FoundItem, freshFirstPage, LIST_PAGE, matchRanges, parentOf, prefetchable, restoreView, savedView, scopedFileId, toggleExpanded, type TreeEntry, treeKeyMove, type TreeRow, withPage } from "./shared/fileTree";
import { cacheKey, createPrefetcher, FolderCache } from "./shared/folderCache";
import type { Artifact, Chat, State } from "./types";
import "./files.css";

/**
 * Folders already read, for every chat in this window: a folder opened again shows at once and is read
 * again behind it. Emptied when the computer's files change, on Refresh, and when the computer in use
 * changes or comes back.
 */
const listings = new FolderCache<FileListing>(300);
let listingsFor = "";
/** Empties the cache when the files may have changed: the artifact index moved, or another computer, or the same one back. */
function freshFor(state: State) {
  const using = state.remote?.using;
  const key = (using ? using.id + ":" + using.state : "here") + ":" + (state.artifacts?.revision ?? 0);
  if (key !== listingsFor) {
    listingsFor = key;
    listings.clear();
  }
}

const ROW = 26;
const OVERSCAN = 8;
/** Folders read at once. */
const AT_ONCE = 4;
/** A listing read this recently is shown without reading it again. */
const FRESH_MS = 5000;
type ReadyFolder = Extract<FolderState, { status: "ready" }>;
const errorText = (e: unknown) => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(e));
const viewKey = (chatId: string) => "botkins.files.view." + chatId;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|heic|bmp|tiff?|ico)$/i;
const TEXT = /\.(md|markdown|txt|csv|tsv|log|pdf|rtf)$/i;

/** Whether the Files tab is offered: a call to make, and the owner's own view of a computer that has it. */
export function filesOffered(state: State): boolean {
  const using = state.remote?.using;
  if (!window.botkins["files.places"] || using?.member) return false;
  return !using || !!using.capabilities?.includes("workspace-files-v1");
}

function readView(chatId: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(viewKey(chatId)) ?? "null");
  } catch {
    return null;
  }
}
function writeView(chatId: string, top: string, expanded: ReadonlySet<string>) {
  try {
    localStorage.setItem(viewKey(chatId), JSON.stringify(savedView(top, expanded)));
  } catch {
    // Kept for this window only.
  }
}

/**
 * Puts text into the chat's message box at the caret, as a paste would: the box nearest this pane
 * (the chat's own), focused, with a space around the text so it stands apart.
 */
function addToMessage(from: HTMLElement | null, text: string): boolean {
  let at: HTMLElement | null = from;
  let box: HTMLTextAreaElement | null = null;
  while (at && !box) {
    box = at.querySelector<HTMLTextAreaElement>(".composer-shell textarea");
    at = at.parentElement;
  }
  if (!box) return false;
  box.focus();
  const before = box.value.slice(0, box.selectionStart ?? box.value.length);
  // execCommand keeps the box's undo and fires its input event, as a paste does.
  return document.execCommand("insertText", false, (before && !/\s$/.test(before) ? " " : "") + text + " ");
}

const iconOf = (entry: Pick<TreeEntry, "name" | "kind">, open: boolean, refused: boolean) =>
  entry.kind === "folder" ? (refused ? FolderLock : open ? FolderOpen : Folder) : IMAGE.test(entry.name) ? FileImage : codeLanguage(entry.name) ? FileCode : TEXT.test(entry.name) ? FileText : File;
const placeIcon = (place: FilePlace) => (place.kind === "home" ? House : place.kind === "disk" ? HardDrive : place.kind === "working" ? LocateFixed : Folder);

/** A name with the letters a find matched in bold. */
function Marked({ text, query }: { text: string; query: string }) {
  const ranges = query ? matchRanges(query, text) : [];
  if (!ranges.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([start, end], index) => {
    if (start > at) out.push(text.slice(at, start));
    out.push(<mark key={index}>{text.slice(start, end)}</mark>);
    at = end;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

type MenuTarget = { x: number; y: number; path: string; name: string; kind: "file" | "folder" };

export default function FilesPanel({ state, chat, preview }: { state: State; chat: Chat; preview: (item: Artifact) => ReactNode }) {
  const api = window.botkins;
  const [start, setStart] = useState<string>();
  const [places, setPlaces] = useState<FilePlace[]>([]);
  const [top, setTop] = useState<string>();
  const [problem, setProblem] = useState("");
  const [folders, setFolders] = useState<Record<string, FolderState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [focus, setFocus] = useState<string>();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; top: string; items: FoundItem[]; notes: string[] } | { query: string; top: string; error: string } | null>(null);
  const [open, setOpen] = useState<{ path: string; name: string } | null>(null);
  const [checked, setChecked] = useState<{ artifact?: Artifact; error?: string }>();
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [placesMenu, setPlacesMenu] = useState<{ x: number; y: number } | null>(null);
  const [tries, setTries] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLOListElement>(null);
  const [view, setView] = useState({ top: 0, height: 480 });
  const queue = useRef<{ running: number; waiting: (() => Promise<void>)[] }>({ running: 0, waiting: [] });
  const asked = useRef(new Set<string>());
  // A file on another computer, or in a chat of one, has no folder on this one to show.
  const elsewhere = !!state.remote?.using || chat.id.startsWith("rh~");
  freshFor(state);
  const keyOf = useCallback((path: string) => cacheKey(chat.id, path), [chat.id]);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const prefetcher = useMemo(() => createPrefetcher(), [chat.id]);
  useEffect(() => () => prefetcher.stop(), [prefetcher]);

  /** One folder's first page, from the cache when it holds one (a click joins a read ahead on its way). */
  const firstPage = useCallback((path: string) => listings.load(keyOf(path), () => api["files.list"]!({ chatId: chat.id, path, limit: LIST_PAGE })), [api, chat.id, keyOf]);

  // At most AT_ONCE reads at a time, clicks and reads ahead alike.
  const enqueue = useCallback((job: () => Promise<void>) => {
    const next = () => {
      const run = queue.current.waiting.shift();
      if (!run) return;
      queue.current.running++;
      void run().finally(() => {
        queue.current.running--;
        next();
      });
    };
    queue.current.waiting.push(job);
    if (queue.current.running < AT_ONCE) next();
  }, []);

  // One folder read, at most AT_ONCE at a time; a folder already asked for is not asked again (the computer remembers a refusal too).
  // A folder in the cache shows at once, and is read again behind it.
  const load = useCallback((path: string, again = false) => {
    if (asked.current.has(path) && !again) return;
    asked.current.add(path);
    if (again) listings.drop(keyOf(path));
    const held = listings.peek(keyOf(path));
    setFolders((old) => ({ ...old, [path]: held ? freshFirstPage(old[path], held.value) : old[path]?.status === "ready" && again ? old[path]! : { status: "loading" } }));
    // A listing read a moment ago (a prefetch on hover) is fresh enough: no second read.
    if (held && Date.now() - held.at < FRESH_MS) return;
    const run = async () => {
      try {
        if (held) listings.drop(keyOf(path));
        const listing = await firstPage(path);
        // Read again behind what shows: the fresh first page, with any later pages already shown kept.
        if (live.current) setFolders((old) => ({ ...old, [path]: freshFirstPage(old[path], listing) }));
      } catch (e) {
        asked.current.delete(path);
        if (live.current) setFolders((old) => (held && old[path]?.status === "ready" ? old : { ...old, [path]: { status: "error", error: errorText(e) } }));
      }
    };
    enqueue(run);
  }, [enqueue, firstPage, keyOf]);

  /** The next page of a big folder, after the rows already shown. */
  const more = (path: string) => {
    const now = folders[path];
    if (now?.status !== "ready" || now.next === undefined || now.loadingMore) return;
    const after = now.next;
    setFolders((old) => (old[path]?.status === "ready" ? { ...old, [path]: { ...(old[path] as ReadyFolder), loadingMore: true } } : old));
    // From the last entry shown, not a count: a file removed above it since then hides nothing.
    api["files.list"]!({ chatId: chat.id, path, after, limit: LIST_PAGE }).then(
      (listing) => live.current && setFolders((old) => ({ ...old, [path]: withPage(old[path], listing, LIST_PAGE, after) })),
      () => live.current && setFolders((old) => (old[path]?.status === "ready" ? { ...old, [path]: { ...(old[path] as ReadyFolder), loadingMore: false } } : old)),
    );
  };

  /**
   * Reads a folder's first page a moment after the pointer rests on it, so a click finds it read. Never a
   * folder already asked for, and never one a Mac guards with a question (Desktop, Documents, Downloads…,
   * a disk): reading it would put the question on screen with no click. The computer refuses those too.
   */
  const home = places.find((place) => place.kind === "home")?.path;
  const hovered = useRef<string>(undefined);
  const prefetch = (path: string) => {
    hovered.current = path;
    if (expanded.has(path) || asked.current.has(path) || listings.has(keyOf(path)) || !prefetchable(path, home)) return;
    prefetcher.hover(path, () =>
      enqueue(async () => {
        // Waited in the queue: read only while the pointer is still on it.
        if (!live.current || asked.current.has(path) || hovered.current !== path) return;
        await listings.prefetch(keyOf(path), () => api["files.list"]!({ chatId: chat.id, path, limit: LIST_PAGE, prefetch: true }));
      }),
    );
  };

  // Where the chat starts, then the folder the tree was last at and what was open there.
  useEffect(() => {
    let live = true;
    setStart(undefined);
    setTop(undefined);
    setProblem("");
    setFolders({});
    setOpen(null);
    setQuery("");
    asked.current = new Set();
    api["files.places"]!(chat.id).then(
      (answer) => {
        if (!live) return;
        const kept = restoreView(readView(chat.id));
        setStart(answer.start);
        setPlaces(answer.places);
        setExpanded(kept.expanded);
        const first = kept.top ?? answer.start;
        setTop(first);
        load(first);
        for (const path of kept.expanded) load(path);
      },
      (e: unknown) => live && setProblem(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api, chat.id, tries, load]);

  useEffect(() => {
    if (top) writeView(chat.id, top, expanded);
  }, [chat.id, top, expanded]);

  const rows = useMemo(() => (top ? flattenTree({ top, folders, expanded }) : []), [top, folders, expanded]);
  const finding = query.trim().length > 0;
  const results = useMemo(() => (found && "items" in found ? findRows({ path: found.top, items: found.items }) : []), [found]);

  // Find by name under the folder at the top, a moment after the typing stops.
  useEffect(() => {
    const text = query.trim();
    if (!text || !top) {
      setFound(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      api["files.find"]!({ chatId: chat.id, path: top, query: text }).then(
        (answer) => live && setFound({ query: text, top, items: answer.items, notes: [...(answer.more ? ["More matched. Type more of the name to narrow it."] : []), ...(answer.partial ? ["The search stopped early: there is a lot here. Go into a folder lower down to look further."] : [])] }),
        (e: unknown) => live && setFound({ query: text, top, error: errorText(e) }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, chat.id, query, top]);

  // The path bar keeps its end in view.
  useLayoutEffect(() => {
    const el = bar.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [top]);

  const goTo = (path: string) => {
    setTop(path);
    setQuery("");
    setFocus(undefined);
    load(path);
    if (scroller.current) scroller.current.scrollTop = 0;
  };

  const toggle = (path: string) => {
    if (!expanded.has(path)) load(path);
    setExpanded((old) => toggleExpanded(old, path));
  };

  const openFile = (path: string, name: string) => {
    setFocus(path);
    setChecked(undefined);
    setOpen({ path, name });
  };

  useEffect(() => {
    if (!open) return;
    let live = true;
    api["artifacts.read"](scopedFileId(chat.id, open.path), { length: 1 }).then(
      (chunk) => {
        if (!live) return;
        // Markdown opens in its reader and a PDF in its editor, not in this panel's preview.
        if (isMarkdownFile(chunk.artifact)) {
          setOpen(null);
          openMarkdown({ ...chunk.artifact, id: scopedFileId(chat.id, open.path) }, false);
        } else if (isPdfFile(chunk.artifact)) {
          setOpen(null);
          openPdf({ item: chunk.artifact, local: false, host: pdfHost(state), chatId: chat.id });
        } else setChecked({ artifact: chunk.artifact });
      },
      (e: unknown) => live && setChecked({ error: errorText(e) }),
    );
    return () => { live = false; };
  }, [open, api, chat.id, state.artifacts?.revision]);

  const activate = (row: TreeRow) => {
    if (row.type === "note") return;
    setFocus(row.key);
    if (row.entry.kind === "folder") toggle(row.key);
    else openFile(row.key, row.name);
  };

  // The row in focus stays in view.
  useLayoutEffect(() => {
    const el = scroller.current;
    const index = rows.findIndex((row) => row.key === focus);
    if (!el || index < 0 || finding) return;
    if (index * ROW < el.scrollTop) el.scrollTop = index * ROW;
    else if ((index + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (index + 1) * ROW - el.clientHeight;
  }, [focus, rows, finding]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [top, finding, open?.path]);

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    // Backspace goes up a folder, as in a file manager.
    if (event.key === "Backspace" && top && parentOf(top)) {
      event.preventDefault();
      goTo(parentOf(top)!);
      return;
    }
    const move = treeKeyMove(rows, focus, event.key);
    if (!Object.keys(move).length) return;
    event.preventDefault();
    if (move.focus) setFocus(move.focus);
    if (move.expand || move.collapse) toggle((move.expand ?? move.collapse)!);
    if (move.open) {
      const row = rows.find((item) => item.key === move.open);
      if (row?.type === "entry") openFile(row.key, row.name);
    }
  };

  const showMenu = (event: MouseEvent, target: Omit<MenuTarget, "x" | "y">) => {
    event.preventDefault();
    setFocus(target.path);
    setMenu({ ...target, x: event.clientX, y: event.clientY });
  };

  if (problem)
    return (
      <section className="files-panel" aria-label="Files">
        {needsUpdate(problem) && state.remote?.using ? (
          <UpdateHost name={state.remote.using.name} what="show a chat's files from here" />
        ) : (
          <div className="files-empty" role="status">
            <p>{problem}</p>
            <button type="button" className="secondary" onClick={() => setTries((n) => n + 1)}>
              <RefreshCw size={13} aria-hidden="true" /> Try again
            </button>
          </div>
        )}
      </section>
    );
  if (!top || !start) return <section className="files-panel" aria-label="Files"><LoadingGrid compact label="Loading files" /></section>;

  const parent = parentOf(top);
  const path = crumbs(top);
  const atStart = top === start;
  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const rowId = (key: string) => "files-row-" + chat.id + "-" + rows.findIndex((row) => row.key === key);
  const topState = folders[top];

  return (
    <section className={"files-panel" + (open ? " previewing" : "")} aria-label="Files" ref={panel}>
      <div className="files-head">
        <div className="files-tools">
          <button type="button" className="pane-tool" aria-label="Up one folder" title="Up one folder" disabled={!parent} onClick={() => parent && goTo(parent)}>
            <ArrowUp size={14} aria-hidden="true" />
          </button>
          <button type="button" className={"pane-tool" + (atStart ? " on" : "")} aria-label="Back to the workspace" title="Back to the workspace" disabled={atStart} onClick={() => goTo(start)}>
            <LocateFixed size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="files-places"
            aria-haspopup="menu"
            aria-expanded={!!placesMenu}
            title="Places"
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              setPlacesMenu(placesMenu ? null : { x: box.left, y: box.bottom + 4 });
            }}
          >
            Places <ChevronDown size={12} aria-hidden="true" />
          </button>
          <span className="files-tools-gap" />
          <button
            type="button"
            className="pane-tool"
            aria-label="Refresh files"
            title="Refresh"
            onClick={() => {
              asked.current = new Set();
              listings.clear();
              load(top, true);
              for (const path of expanded) load(path, true);
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>
        <nav aria-label="Folder path">
          <ol className="files-crumbs" ref={bar}>
            {path.map((crumb, index) => (
              <li key={crumb.path}>
                {index > 0 && <ChevronRight size={11} aria-hidden="true" className="files-crumb-gap" />}
                <button type="button" className="files-crumb" aria-current={index === path.length - 1 ? "location" : undefined} title={crumb.path} onClick={() => goTo(crumb.path)}>
                  {crumb.name === "/" ? <HardDrive size={12} aria-label="Top of the disk" /> : crumb.name}
                </button>
              </li>
            ))}
          </ol>
        </nav>
        <label className="files-find">
          <Search size={13} aria-hidden="true" />
          <span className="visually-hidden">Find a file by name</span>
          <input
            type="search"
            value={query}
            placeholder={"Find in " + (path.at(-1)?.name === "/" ? "the whole disk" : path.at(-1)?.name)}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
          />
        </label>
      </div>
      {finding ? (
        <div className="files-scroll files-results" role="listbox" aria-label="Files found">
          {!found || found.query !== query.trim() || found.top !== top ? (
            <p className="files-note">Looking…</p>
          ) : "error" in found ? (
            <p className="files-note error">{found.error}</p>
          ) : !results.length ? (
            <p className="files-note">Nothing found.</p>
          ) : (
            results.map((row) => {
              const Icon = iconOf(row, false, false);
              return (
                <button
                  key={row.key}
                  type="button"
                  role="option"
                  aria-selected={open?.path === row.path}
                  className="files-result"
                  title={row.path}
                  onClick={() => (row.kind === "folder" ? goTo(row.path) : openFile(row.path, row.name))}
                  onContextMenu={(e) => showMenu(e, { path: row.path, name: row.name, kind: row.kind })}
                >
                  <Icon size={15} aria-hidden="true" className="files-icon" />
                  <span className="files-name"><Marked text={row.name} query={found.query} /></span>
                  {row.folder && <span className="files-folder">{row.folder}</span>}
                </button>
              );
            })
          )}
          {found && "notes" in found && found.query === query.trim() && found.notes.map((note) => <p key={note} className="files-note">{note}</p>)}
        </div>
      ) : (
        <div
          className="files-scroll"
          ref={scroller}
          role="tree"
          aria-label={"Files in " + (path.at(-1)?.name ?? top)}
          tabIndex={0}
          aria-activedescendant={focus && rows.some((row) => row.key === focus) ? rowId(focus) : undefined}
          onKeyDown={onKey}
          onFocus={() => {
            if (!focus) setFocus(rows.find((row) => row.type === "entry")?.key);
          }}
          onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
        >
          {!topState || topState.status === "loading" ? (
            <LoadingGrid compact label="Loading files" />
          ) : (
            <div className="files-rows" style={{ height: rows.length * ROW }}>
              {rows.slice(first, last).map((row, offset) => {
                const index = first + offset;
                const style = { top: index * ROW, height: ROW, paddingInlineStart: 6 + row.depth * 14 };
                if (row.type === "note")
                  return row.more ? (
                    <div key={row.key} className="files-row files-note-row" style={{ ...style, paddingInlineStart: 6 + row.depth * 14 + 34 }} role="none">
                      <button type="button" className="files-more-rows" onClick={() => more(row.more!)}>
                        {row.text}
                      </button>
                    </div>
                  ) : (
                    <div key={row.key} className={"files-row files-note-row" + (row.tone === "error" ? " error" : "")} style={{ ...style, paddingInlineStart: 6 + row.depth * 14 + 34 }} role="none" title={row.text}>
                      {row.text}
                    </div>
                  );
                const entry = row.entry;
                const folder = entry.kind === "folder";
                const refused = folders[row.key]?.status === "error";
                const Icon = iconOf(entry, row.expanded, refused);
                return (
                  <div
                    key={row.key}
                    id={"files-row-" + chat.id + "-" + index}
                    role="treeitem"
                    aria-level={row.depth + 1}
                    aria-expanded={folder ? row.expanded : undefined}
                    aria-selected={focus === row.key}
                    aria-busy={row.loading || undefined}
                    className={"files-row" + (focus === row.key ? " focused" : "") + (open?.path === row.key ? " opened" : "") + (entry.ignored || entry.hidden ? " dim" : "")}
                    style={style}
                    title={entry.path + (entry.ignored ? " (ignored by git)" : "") + (entry.link ? " (a link)" : "")}
                    onClick={() => activate(row)}
                    onPointerEnter={folder ? () => prefetch(entry.path) : undefined}
                    onPointerLeave={folder ? () => {
                      if (hovered.current === entry.path) hovered.current = undefined;
                      prefetcher.leave(entry.path);
                    } : undefined}
                    onDoubleClick={() => folder && goTo(entry.path)}
                    onContextMenu={(e) => showMenu(e, { path: entry.path, name: row.name, kind: entry.kind })}
                  >
                    <span className={"files-chevron" + (row.expanded ? " open" : "")} aria-hidden="true">
                      {folder && <ChevronRight size={12} />}
                    </span>
                    <Icon size={15} aria-hidden="true" className="files-icon" />
                    <span className={"files-name" + (entry.link ? " link" : "")}>{row.name}</span>
                    {row.loading && <span className="files-loading" aria-label="Loading" />}
                    <button
                      type="button"
                      className="files-more"
                      tabIndex={-1}
                      aria-label={"More for " + row.name}
                      onClick={(e) => {
                        e.stopPropagation();
                        showMenu(e, { path: entry.path, name: row.name, kind: entry.kind });
                      }}
                    >
                      <Ellipsis size={13} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {open && (
        <div className="files-preview">
          <div className="files-preview-head">
            <strong title={open.path}>{open.name}</strong>
            <button type="button" className="pane-tool" aria-label={"Close " + open.name} title="Close" onClick={() => setOpen(null)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <div className="files-preview-body">{checked?.error ? <p className="files-note error">{checked.error}</p> : checked?.artifact ? preview(checked.artifact) : <LoadingGrid compact label={"Loading " + open.name} />}</div>
        </div>
      )}
      {menu && (
        <PopMenu anchor={menu} label={menu.name} close={() => setMenu(null)}>
          {(item) => (
            <>
              {menu.kind === "file" ? item("Open", () => openFile(menu.path, menu.name)) : item("Show this folder at the top", () => goTo(menu.path))}
              {!elsewhere && item(revealWord(), () => void api.openChatPath(menu.path, "reveal").catch(() => {}))}
              {item("Copy path", () => void navigator.clipboard?.writeText(menu.path).catch(() => {}))}
              {item("Add to chat", () => void addToMessage(panel.current, menu.path))}
            </>
          )}
        </PopMenu>
      )}
      {placesMenu && (
        <PopMenu anchor={placesMenu} label="Places" close={() => setPlacesMenu(null)}>
          {(item) => (
            <>
              {places.map((place) => {
                const Icon = placeIcon(place);
                return item(
                  <>
                    <Icon size={13} aria-hidden="true" /> {place.kind === "working" ? "Workspace · " + place.name : place.name}
                  </>,
                  () => goTo(place.path),
                  place.path,
                );
              })}
            </>
          )}
        </PopMenu>
      )}
    </section>
  );
}

const revealWord = () => (/Mac/i.test(navigator.platform) ? "Show in Finder" : /Win/i.test(navigator.platform) ? "Show in File Explorer" : "Show in folder");

type Item = (label: ReactNode, act: () => void, key?: string) => ReactNode;

/** A small menu at the pointer (or under a button), on the body so the pane's own scroll can't clip it. */
function PopMenu({ anchor, label, close, children }: { anchor: { x: number; y: number }; label: string; close: () => void; children: (item: Item) => ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    setPos(placeMenu(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }));
    el.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [anchor]);
  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) close();
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("blur", close);
    };
  }, [close]);
  const item: Item = (text, act, key) => (
    <button
      key={key ?? String(text)}
      type="button"
      role="menuitem"
      onClick={() => {
        act();
        close();
      }}
    >
      {text}
    </button>
  );
  return createPortal(
    <div ref={box} className="artifact-menu files-menu" role="menu" aria-label={label} style={pos ?? { left: anchor.x, top: anchor.y }} onContextMenu={(event) => event.preventDefault()}>
      {children(item)}
    </div>,
    document.body,
  );
}

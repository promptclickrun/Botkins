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
import { codeLanguage, crumbs, type FilePlace, findRows, flattenTree, type FolderState, type FoundItem, matchRanges, parentOf, restoreView, savedView, scopedFileId, toggleExpanded, type TreeEntry, treeKeyMove, type TreeRow } from "./shared/fileTree";
import type { Artifact, Chat, State } from "./types";
import "./files.css";

const ROW = 26;
const OVERSCAN = 8;
/** Folders read at once. */
const AT_ONCE = 4;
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
  const [open, setOpen] = useState<{ path: string; name: string; artifact?: Artifact; error?: string } | null>(null);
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

  // One folder read, at most AT_ONCE at a time; a folder already asked for is not asked again (the computer remembers a refusal too).
  const load = useCallback((path: string, again = false) => {
    if (asked.current.has(path) && !again) return;
    asked.current.add(path);
    setFolders((old) => ({ ...old, [path]: old[path]?.status === "ready" && again ? old[path]! : { status: "loading" } }));
    const run = async () => {
      try {
        const listing = await api["files.list"]!({ chatId: chat.id, path });
        setFolders((old) => ({ ...old, [path]: { status: "ready", entries: listing.entries, omitted: listing.omitted } }));
      } catch (e) {
        asked.current.delete(path);
        setFolders((old) => ({ ...old, [path]: { status: "error", error: errorText(e) } }));
      }
    };
    const next = () => {
      const job = queue.current.waiting.shift();
      if (!job) return;
      queue.current.running++;
      void job().finally(() => {
        queue.current.running--;
        next();
      });
    };
    queue.current.waiting.push(run);
    if (queue.current.running < AT_ONCE) next();
  }, [api, chat.id]);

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
    setOpen({ path, name });
    api["artifacts.read"](scopedFileId(chat.id, path), { length: 1 }).then(
      (chunk) => setOpen((now) => (now?.path === path ? { path, name, artifact: chunk.artifact } : now)),
      (e: unknown) => setOpen((now) => (now?.path === path ? { path, name, error: errorText(e) } : now)),
    );
  };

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
                  return (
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
          <div className="files-preview-body">{open.error ? <p className="files-note error">{open.error}</p> : open.artifact ? preview(open.artifact) : <LoadingGrid compact label={"Loading " + open.name} />}</div>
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

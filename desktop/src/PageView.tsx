// An HTML file in the work pane, as the page it is: drawn edge to edge in a view's sandbox, at the
// pane's size, a phone's or a tablet's. Its controls go in the pane's header, so nothing lies over
// the page. Changing the size, the code view or the pane's width never loads the page again. A page
// the bot changes is replaced in place once the new one is read (shared/pagePreview.ts).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Code, History, Monitor, RotateCw, Smartphone, Tablet, TriangleAlert, type LucideIcon } from "lucide-react";
import { CodeView } from "./CodeView";
import HtmlFrame from "./HtmlFrame";
import LoadingGrid from "./LoadingGrid";
import { shortTime, useMenu } from "./Pages";
import { pageBox, updateNote, type PageShown, type PageSize } from "./pageBox";
import { artifactVersion } from "./shared/artifactVersion";
import { cutNote } from "./shared/fileTree";
import { PAGE_LIMIT, readWholePage } from "./shared/htmlFile";
import { pageScreen, pageTitle, readVersions, versionName, type PageVersion } from "./shared/pagePreview";
import type { Artifact } from "./types";

const SIZES: { id: PageSize; label: string; icon: LucideIcon }[] = [
  { id: "phone", label: "Phone", icon: Smartphone },
  { id: "tablet", label: "Tablet", icon: Tablet },
  { id: "full", label: "Full", icon: Monitor },
];
/** How much of a page's code is shown: a page with its pictures inside is mostly those. */
const CODE_LIMIT = 2 * 1024 * 1024;
const NOTE_TIME = 3000;

export type OlderPage = { version: number; save: () => void };

const said = (e: unknown) => (e instanceof Error ? e.message : "Couldn't read this file.");

export function PageView({ item, local, versioned, slot, actions }: {
  item: Artifact;
  /** Read by its path on this computer: the file isn't in Artifacts. */
  local: boolean;
  /** The computer with the file keeps its versions ("page-preview-v1"). */
  versioned: boolean;
  /** Where the controls go: the pane's header, null while something else is in front, or undefined for a bar of its own. */
  slot?: HTMLElement | null;
  /** What can be done with the file, after the page's own controls. `older` is the saved version on screen. */
  actions?: (fail: (problem: string) => void, older?: OlderPage) => ReactNode;
}) {
  const [size, setSize] = useState<PageSize>("full");
  const [code, setCode] = useState(false);
  /** The saved version asked for, or null for the file as it is now. */
  const [at, setAt] = useState<number | null>(null);
  const [page, setPage] = useState<PageShown & { text: string; length: number; whole: boolean; frame?: string; /** An older version's, to save. */ bytes?: Uint8Array }>();
  const [failed, setFailed] = useState("");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [tries, setTries] = useState(0);
  const title = pageTitle(item.name);
  const version = artifactVersion(item);

  // ---- The room the page has.
  const well = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = well.current!;
    const measure = () => setRoom((old) => (old.width === el.clientWidth && old.height === el.clientHeight ? old : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  // ---- The page. The one on screen stays until the next one is read.
  const latest = useRef({ item, page });
  latest.current = { item, page };
  const frame = useRef<string>(undefined);
  const drop = (id?: string) => { if (id) void window.botkins.closeFilePage(id).catch(() => {}); };
  const wanted = at === null ? "now " + version : "at " + at;
  useEffect(() => {
    let current = true;
    const file = latest.current.item;
    const box = well.current;
    const screen = versioned && slot !== undefined && box ? pageScreen("Computer", box.clientWidth, box.clientHeight) : undefined;
    setFailed("");
    void readWholePage(async (offset, length) => {
      const reply = local
        ? await window.botkins.previewChatPath(file.path, { offset, length })
        : await window.botkins["artifacts.read"](file.id, { offset, length, ...(at !== null ? { at } : screen && { screen }) });
      if (at === null && file.version && reply.artifact.version !== file.version) throw new Error("The file changed. Open it again.");
      return { data: Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0)), nextOffset: reply.nextOffset };
    }).then(async ({ bytes, whole }) => {
      if (!current) return;
      const text = new TextDecoder().decode(bytes);
      // A page is drawn only from its whole file: a longer one shows its start as code.
      const next = whole ? await window.botkins.openFilePage(text).catch(() => undefined) : undefined;
      if (!current) return drop(next);
      drop(frame.current);
      frame.current = next;
      setNote(updateNote(latest.current.page, { at, version }, latest.current.item.pageVersions));
      setPage({ at, version, text: text.slice(0, CODE_LIMIT), length: bytes.length, whole, frame: next, bytes: at === null ? undefined : bytes });
    }).catch((e: unknown) => { if (current) setFailed(said(e)); });
    return () => { current = false; };
  }, [wanted, local, tries]);
  useEffect(() => () => { drop(frame.current); frame.current = undefined; }, []);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), NOTE_TIME);
    return () => window.clearTimeout(timer);
  }, [note, page]);

  // ---- Its versions.
  const [versions, setVersions] = useState<PageVersion[]>([]);
  const several = versioned && !local && (item.pageVersions ?? 0) > 1;
  useEffect(() => {
    if (!several) return setVersions([]);
    let current = true;
    void window.botkins["artifacts.read"](latest.current.item.id, { versions: true })
      .then((reply) => { if (current) setVersions(readVersions(reply)); }, () => {});
    return () => { current = false; };
  }, [several, version, item.pageVersions]);
  const newest = versions[0]?.version ?? 0;

  const sizeMenu = useMenu();
  const versionMenu = useMenu();
  const pick = (next: PageSize) => { setSize(next); setCode(false); };
  // An older version is no file on the computer: what was read is what gets saved.
  const older: OlderPage | undefined = page?.bytes && page.at === at && at !== null ? { version: at, save: () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([page.bytes as BlobPart], { type: "text/html" }));
    link.download = item.name.replace(/(\.\w+)?$/, " version " + at + "$1");
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } } : undefined;

  const drawn = !!page?.frame;
  const now = SIZES.find((one) => one.id === size)!;
  const tools = <>
    {drawn && <>
      <div className="page-sizes" role="group" aria-label="Page size">
        {SIZES.map(({ id, label }) => <button key={id} type="button" aria-pressed={!code && size === id} onClick={() => pick(id)}>{label}</button>)}
      </div>
      <button type="button" className="work-round page-size-menu" aria-haspopup="menu" aria-label={"Page size: " + now.label} title="Page size"
        onClick={(e) => sizeMenu.show(e, "Page size", SIZES.map(({ id, label }) => ({ label, checked: size === id, run: () => pick(id) })))}>
        <now.icon size={18} aria-hidden="true" />
      </button>
      {sizeMenu.node}
      <button type="button" className="work-round" aria-label="Code" title="Code" aria-pressed={code} onClick={() => setCode((on) => !on)}><Code size={18} aria-hidden="true" /></button>
    </>}
    {versions.length > 1 && (
      <button type="button" className="work-round" aria-haspopup="menu" aria-label="Versions" title="Versions"
        onClick={(e) => versionMenu.show(e, "Versions", versions.map((one) => ({
          label: versionName(one, newest), detail: shortTime(one.time), checked: one.version === (at ?? newest), run: () => setAt(one.version === newest ? null : one.version),
        })))}>
        <History size={18} aria-hidden="true" />
      </button>
    )}
    {versionMenu.node}
    {actions?.(setProblem, older)}
  </>;

  const box = pageBox(size, room.width, room.height);
  const retry = <button type="button" className="secondary" onClick={() => setTries((n) => n + 1)}><RotateCw size={13} aria-hidden="true" />Try again</button>;
  const cut = page && (page.whole ? page.text.length >= CODE_LIMIT && cutNote(page.text.length, page.length)
    : "This page is larger than " + PAGE_LIMIT / 1024 / 1024 + " MB, so it isn't drawn here. Its start is below; open or save it to see the whole page.");
  const showCode = !!page && (code || !drawn);
  return (
    <div className="page-view">
      {slot === undefined ? <div className="page-bar">{tools}</div> : slot && createPortal(tools, slot)}
      {/* In the layout, over nothing: the page keeps its own top and bottom. */}
      {at !== null && <div className="page-strip"><button type="button" className="page-chip" onClick={() => setAt(null)}>Version {at} · Back to newest</button></div>}
      {(problem || (failed && page)) && <div className="page-strip" role="alert"><span>{problem || failed}</span>{!problem && retry}</div>}
      <div className="page-well" ref={well} data-size={showCode ? "code" : size}>
        {!page && (failed
          ? <div className="html-frame failed" role="status"><TriangleAlert size={16} aria-hidden="true" /><span>{failed}</span>{retry}</div>
          : <LoadingGrid compact label={"Loading " + title} />)}
        {page?.frame && (
          <div className="page-sheet" hidden={showCode}
            style={size === "full" ? undefined : { width: box.width, height: box.height, left: box.left, top: box.top, transform: `scale(${box.scale})` }}>
            <HtmlFrame key={page.frame} frame={page.frame} height={420} title={title} />
          </div>
        )}
        {showCode && <div className="page-code">
          {cut && <p>{cut}</p>}
          <CodeView text={page.text} language="xml" wrap={false} label={title + " code"} />
        </div>}
        <p className="page-note" role="status">{note}</p>
      </div>
    </div>
  );
}

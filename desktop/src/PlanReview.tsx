import { createContext, lazy, Suspense, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarCheck, CalendarClock, CheckCircle2, ChevronRight, Download, Pencil, X } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { errorText } from "./SettingsRows";
import { planAction, type AcceptedPlan, type PlanReview as Review } from "./shared/chatPlan";
import { onOpenMarkdown, type MarkdownFile } from "./markdownSession";
import { needsMarkdownSource, readMarkdownFile } from "./shared/markdownFile";
import { parseScopedBotId } from "./botRowOrder";
import type { DocumentGuard as Guard, State } from "./types";
import type { WikiEditorHandle } from "./wikiEditorCore";
import { pdfFileSlug } from "./shared/messageExport";
import "./planReview.css";

const Editor = lazy(() => import("./WikiEditor"));
const UpdateHost = lazy(() => import("./UpdateHost").then(module => ({ default: module.UpdateHost })));
type Target = Pick<AcceptedPlan, "surfaceId" | "revision"> & { section?: number };
const Reader = createContext<{ open: (target: Target) => void; guard: Guard } | null>(null);
const edits = new Map<string, string>();
const status = { active: "Working from this plan", paused: "Work paused", done: "Work completed", revising: "Revising plan", superseded: "Earlier draft", draft: "Draft" };

// The transcript can unmount a card while its reader is open.
export function PlanReaderHost({ chatId, scope, guard, owner, children }: { chatId: string; scope: string; guard: Guard; owner: boolean; children: ReactNode }) {
  const [target, setTarget] = useState<Target & { scope: string; selection: number }>();
  const open = useCallback((value: Target) => setTarget({ ...value, scope, selection: guard.selection }), [scope, guard.selection]);
  const controls = useMemo(() => owner ? { open, guard } : null, [owner, open, guard]);
  useLayoutEffect(() => { setTarget(undefined); }, [scope, owner, guard.selection]);
  return <Reader.Provider value={controls}>
    {children}
    {owner && target?.scope === scope && target.selection === guard.selection && <PlanReader target={target} chatId={chatId} guard={guard} close={() => setTarget(undefined)} />}
  </Reader.Provider>;
}

export function PlanButton({ plan }: { plan: AcceptedPlan }) {
  const open = useContext(Reader)?.open;
  if (!open || plan.status === "done") return null;
  const Icon = plan.status === "paused" ? CalendarClock : CalendarCheck;
  const label = `Read accepted plan. ${status[plan.status]}`;
  return <button className="plan-float" title={label} aria-label={label} onClick={() => open(plan)}>
    <Icon className="goal-mark" data-status={plan.status} size={21} />
  </button>;
}

export function PlanReview({ plan, surfaceId, chatId, readOnly, wayOut }: { plan: Review; chatId: string; surfaceId: string; readOnly?: boolean; wayOut?: (busy: boolean) => ReactNode }) {
  const controls = useContext(Reader);
  const open = controls?.open;
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const pending = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const revision = plan.revision;
  const draft = plan.status === "draft";
  useLayoutEffect(() => {
    if (!changing || !draft) return;
    field.current?.focus({ preventScroll: true });
    field.current?.scrollIntoView({ block: "nearest" });
  }, [changing, draft]);
  async function decide(action: "change" | "accept") {
    if (!controls || pending.current || !draft || (action === "change" && !feedback.trim())) return;
    pending.current = true;
    setBusy(true);
    fail("");
    try {
      const result = await window.botkins["chat.a2uiAction"](chatId, planAction(surfaceId, revision, action, feedback.trim()), controls.guard);
      if (result.route !== "plan") throw new Error("The computer did not confirm the plan decision.");
      setChanging(false);
      setFeedback("");
    } catch (e) {
      fail(errorText(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const accepted = !["draft", "superseded", "revising"].includes(plan.status);
  const read = (section?: number) => open?.({ surfaceId, revision, section });
  return <section className="plan-review" aria-label="Plan review" aria-busy={busy}>
    <div className="plan-body" tabIndex={0} role="group" aria-label="Plan details">
      <h3>{accepted && <CheckCircle2 size={19} />} {accepted ? "Plan accepted" : plan.title}</h3>
      <p>{accepted ? `${plan.title} · ${status[plan.status]}` : `${status[plan.status]} ${revision}`}{draft && !!plan.sections.length && ` · ${plan.sections.length} ${plan.sections.length === 1 ? "section" : "sections"}`}</p>
      {draft && <div className="plan-outline">{plan.sections.map((text, i) => <button key={i} disabled={!open || readOnly} onClick={() => read(i)}>
        <span>{String(i + 1).padStart(2, "0")}</span><span>{text}</span><ChevronRight size={16} />
      </button>)}</div>}
      {draft && changing && <label>Additional context<textarea ref={field} rows={3} maxLength={4000} placeholder="What should change?" value={feedback} onChange={e => setFeedback(e.target.value)} onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void decide("change"); }
      }} /></label>}
      {error && <p role="alert">{error}</p>}
    </div>
    {!readOnly && open && <div className="plan-buttons" role="group" aria-label="Plan actions">
      <button className={!changing && draft ? "plan-primary" : ""} onClick={() => read()}>Read Plan</button>
      {draft && (changing ? <>
        <button disabled={busy} onClick={() => { setChanging(false); fail(""); }}>Cancel</button>
        <button className="plan-primary" disabled={busy || !feedback.trim()} onClick={() => void decide("change")}>Submit</button>
      </> : <>
        <button disabled={busy} onClick={() => void decide("accept")}>Accept</button>
        <button disabled={busy} onClick={() => setChanging(true)}>Change</button>
      </>)}
    </div>}
    {!readOnly && open && draft && !changing && wayOut?.(busy)}
  </section>;
}

type Document = {
  markdown: string;
  draftKey: string;
  subtitle: string;
  accepted?: boolean;
  sections?: string[];
  save?: (text: string) => Promise<Document>;
};

function PlanReader({ target, chatId, guard, close }: { target: Target & { scope: string }; chatId: string; guard: Guard; close: () => void }) {
  const read = useCallback(async function load(): Promise<Document> {
    async function request(surfaceId: string, revision: number, text?: string): Promise<Document> {
      const result = await window.botkins["chat.a2uiAction"](chatId, planAction(surfaceId, revision, text === undefined ? "read" : "save", text), guard);
      const doc = result.planDocument;
      if (!doc) throw new Error(text === undefined ? "This computer did not return the plan." : "The computer did not confirm the save.");
      const id = result.surface.surfaceId;
      return {
        markdown: doc.markdown, accepted: doc.accepted, sections: result.surface.hostPlan?.sections ?? [],
        draftKey: JSON.stringify([target.scope, id, doc.revision]), subtitle: `${doc.accepted ? "Accepted" : "Draft"} ${doc.revision}`,
        save: doc.editable === false ? undefined : next => request(id, doc.revision, next),
      };
    }
    return request(target.surfaceId, target.revision);
  }, [chatId, target, guard]);
  return <MarkdownReader read={read} section={target.section} close={close} />;
}

export function MarkdownFileHost({ state }: { state: State }) {
  const [file, setFile] = useState<MarkdownFile>();
  useLayoutEffect(() => onOpenMarkdown(next => setFile(current => current ?? next)), []);
  if (!file) return null;
  const { remote } = state;
  const id = file.local ? file.item.path : file.item.id;
  const hostId = remote?.using?.id ?? (remote?.unified ? parseScopedBotId(id)?.hostId : undefined) ?? "local";
  const host = remote?.using ?? remote?.unifiedHosts?.find(row => row.id === hostId && !row.local);
  const owner = !(state.team && "me" in state.team) && !host?.member;
  const update = owner && host && !host.capabilities?.includes("markdown-files-v1") ? host : undefined;
  return <FileReader file={file} id={id} hostId={hostId} selection={remote?.selection ?? 0} unified={!!remote?.unified}
    writable={owner && !update} update={update?.name} close={() => setFile(undefined)} />;
}

function FileReader({ file, id, hostId, selection, unified, writable, update, close }: Guard & {
  file: MarkdownFile; id: string; writable: boolean; update?: string; close: () => void;
}) {
  const read = useCallback(async (active: () => boolean) => {
    const guard = { hostId, selection, unified };
    const { markdown, version } = await readMarkdownFile(async (offset, length) => {
      if (!active()) throw new Error("The file closed.");
      return window.botkins["artifacts.read"](id, { offset, length }, guard);
    }, data => Uint8Array.from(atob(data), c => c.charCodeAt(0)));
    function document(text: string, at?: string): Document {
      return {
        markdown: text, draftKey: JSON.stringify(["file", hostId, id, at]), subtitle: at ? "" : "Read only",
        save: at ? async next => {
          const result = await window.botkins["artifacts.saveMarkdown"](id, { version: at, markdown: next }, guard);
          if (!result?.version) throw new Error("The computer did not confirm the save.");
          return document(next, result.version);
        } : undefined,
      };
    }
    return document(markdown, version);
  }, [hostId, selection, unified, id]);
  const downloadOriginal = () => window.botkins.artifactCopy(id, "save", undefined, { hostId, selection, unified });
  return <MarkdownReader file={file} read={read} close={close} writable={writable} downloadOriginal={downloadOriginal}
    notice={update && <Suspense fallback={null}><UpdateHost name={update} hostId={hostId} what="save Markdown edits" /></Suspense>} />;
}

function MarkdownReader({ read, section, file, notice, writable = true, downloadOriginal, close }: {
  read: (active: () => boolean) => Promise<Document>; section?: number; file?: MarkdownFile; notice?: ReactNode; writable?: boolean; close: () => void;
  downloadOriginal?: () => Promise<unknown>;
}) {
  const noun = file ? "file" : "plan";
  const modal = useRef<HTMLDialogElement>(null);
  const discard = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const editor = useRef<Pick<WikiEditorHandle, "markdown"> | null>(null);
  const initial = useRef("");
  const active = useRef(false);
  const pending = useRef(false);
  const [doc, setDoc] = useState<Document>();
  const [sections, setSections] = useState<string[]>([]);
  const [editing, edit] = useState(false);
  const [ready, setReady] = useState(false);
  const [saving, savePending] = useState(false);
  const [error, fail] = useState("");
  // A reconnect can change capabilities while a file is open. Never reload over an edit.
  const [open] = useState(() => read);
  useLayoutEffect(() => {
    const dialog = modal.current!;
    active.current = true;
    let current = true;
    dialog.showModal();
    void open(() => current).then(result => {
      if (!current) return;
      setDoc(result);
      edit(!!result.save && edits.has(result.draftKey));
    }).catch(e => { if (current) fail(errorText(e)); });
    return () => { current = active.current = false; dialog.close(); };
  }, [open]);
  const draftKey = doc?.draftKey ?? "";
  const recovered = edits.get(draftKey);
  const source = useMemo(() => file && doc && needsMarkdownSource(file.item.name, doc.markdown), [file, doc]);
  const sourceReady = useCallback((node: HTMLTextAreaElement | null) => {
    if (!node) return;
    const crlf = doc?.markdown.includes("\r\n");
    const markdown = () => crlf ? node.value.replace(/\n/g, "\r\n") : node.value;
    editor.current = { markdown };
    initial.current = markdown();
    setReady(true);
    node.focus();
  }, [doc]);
  useLayoutEffect(() => () => {
    // The chat can unmount while Milkdown is still debouncing its change notification.
    if (!editing || !editor.current) return;
    const text = editor.current.markdown();
    if (text !== initial.current) edits.set(draftKey, text);
  }, [editing, draftKey]);
  const jump = (i: number) => content.current?.querySelectorAll("h2")[i]?.scrollIntoView({ block: "start" });
  useLayoutEffect(() => {
    if (!doc || editing) return;
    setSections(doc.sections ?? Array.from(content.current!.querySelectorAll("h2"), node => node.textContent ?? ""));
    if (section != null) jump(section);
  }, [doc, editing, section]);
  const changed = () => editing && editor.current && (recovered != null || editor.current.markdown() !== initial.current);
  function leave() {
    if (pending.current) return;
    if (changed()) discard.current?.showModal();
    else close();
  }
  async function save() {
    if (pending.current || !writable || !doc?.save || !editor.current) return;
    if (!changed()) { edit(false); return; }
    const text = editor.current.markdown();
    if (!file && !text.trim()) { fail("The plan needs some text."); return; }
    pending.current = true;
    savePending(true);
    fail("");
    try {
      const result = await doc.save(text);
      edits.delete(draftKey);
      if (!active.current) return;
      editor.current = null;
      setDoc(result);
      edit(false);
    } catch (e) {
      if (active.current) fail(errorText(e));
    } finally {
      pending.current = false;
      if (active.current) savePending(false);
    }
  }
  function download() {
    if (!doc) {
      if (error) void downloadOriginal?.().catch(e => { if (active.current) fail(errorText(e)); });
      return;
    }
    const text = editing && editor.current && changed() ? editor.current.markdown() : recovered ?? doc.markdown;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
    link.download = file?.item.name || pdfFileSlug(/^# (.+)$/m.exec(text)?.[1] || "plan", "plan") + ".md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <dialog className="plan-reader" ref={modal} aria-label={file ? file.item.name : "Plan reader"} onCancel={e => { e.preventDefault(); leave(); }} onKeyDown={e => e.stopPropagation()}>
    <header>
      <button aria-label={`Close ${noun}`} onClick={leave} disabled={saving}><X size={20} /></button>
      <strong title={file?.item.name}>{file?.item.name ?? "Plan"}</strong><span>{doc && (!writable ? "Read only" : editing ? "Editing" : doc.subtitle)}</span>
      <button aria-label="Download Markdown" title="Download Markdown" onClick={download} disabled={!doc && !(file && error)}><Download size={19} /></button>
      {editing ? <button className="plan-primary" onClick={() => void save()} disabled={!ready || saving || !writable}>{doc?.accepted ? "Save draft" : "Save"}</button>
        : <button className="plan-primary" disabled={!doc?.save || !writable} onClick={() => { setReady(false); editor.current = null; edit(true); }}><Pencil size={15} />Edit</button>}
    </header>
    {notice}
    {error && <div role="alert">{error}</div>}
    {!error && !doc && <p role="status">Opening {noun}…</p>}
    {doc && <div className="plan-reader-body">
      {!editing && !!sections.length && <nav className="plan-outline" aria-label="Contents"><strong>Contents</strong>{sections.map((section, i) => <button key={i} onClick={() => jump(i)}><span>{String(i + 1).padStart(2, "0")}</span><span>{section}</span></button>)}</nav>}
      <div ref={content} className="plan-document" inert={saving}>
        {editing && source ? <textarea ref={sourceReady} className="plan-source" aria-label="Edit Markdown source" defaultValue={recovered ?? doc.markdown}
          onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }} />
          : editing ? <Suspense fallback={<p>Opening editor…</p>}><Editor markdown={recovered ?? doc.markdown} label={`Edit ${noun}`} changed={() => {}} save={() => void save()}
          ready={(text, handle) => { editor.current = handle; initial.current = text; setReady(true); }} failed={message => { fail(message); edit(false); }} /></Suspense>
          : <article className="md"><Markdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{doc.markdown}</Markdown></article>}
      </div>
    </div>}
    <dialog className="plan-discard" ref={discard} aria-label="Discard changes" onCancel={e => e.stopPropagation()}>
      <h3>Discard your changes?</h3><p>The saved {noun} will stay as it is.</p>
      <div className="plan-buttons"><button onClick={() => discard.current?.close()}>Keep editing</button><button onClick={() => { editor.current = null; edits.delete(draftKey); close(); }}>Discard</button></div>
    </dialog>
  </dialog>;
}

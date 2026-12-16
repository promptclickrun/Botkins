import { createContext, lazy, Suspense, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CalendarCheck, CalendarClock, CheckCircle2, ChevronRight, Download, Pencil, X } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { errorText } from "./SettingsRows";
import { planAction, type AcceptedPlan, type PlanDocument, type PlanReview as Review } from "./shared/chatPlan";
import type { WikiEditorHandle } from "./wikiEditorCore";
import { pdfFileSlug } from "./shared/messageExport";
import "./planReview.css";

const Editor = lazy(() => import("./WikiEditor"));
type Target = Pick<AcceptedPlan, "surfaceId" | "revision"> & { section?: number };
const Reader = createContext<((target: Target) => void) | null>(null);
const status = { active: "Working from this plan", paused: "Work paused", done: "Work completed", revising: "Revising plan", superseded: "Earlier draft", draft: "Draft" };

// The transcript can unmount a card while its reader is open.
export function PlanReaderHost({ chatId, scope, owner, children }: { chatId: string; scope: string; owner: boolean; children: ReactNode }) {
  const [target, setTarget] = useState<Target & { scope: string }>();
  const open = useCallback((value: Target) => setTarget({ ...value, scope }), [scope]);
  useLayoutEffect(() => { setTarget(undefined); }, [scope, owner]);
  return <Reader.Provider value={owner ? open : null}>
    {children}
    {owner && target?.scope === scope && <PlanReader target={target} chatId={chatId} close={() => setTarget(undefined)} />}
  </Reader.Provider>;
}

export function PlanButton({ plan }: { plan: AcceptedPlan }) {
  const open = useContext(Reader);
  const Icon = plan.status === "paused" ? CalendarClock : CalendarCheck;
  const label = `Read accepted plan. ${status[plan.status]}`;
  return open && <button className="plan-float" title={label} aria-label={label} onClick={() => open(plan)}>
    <Icon className="goal-mark" data-status={plan.status === "done" ? "complete" : plan.status} size={21} />
  </button>;
}

export function PlanReview({ plan, surfaceId, chatId, readOnly }: { plan: Review; chatId: string; surfaceId: string; readOnly?: boolean }) {
  const open = useContext(Reader);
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
    if (pending.current || !draft || (action === "change" && !feedback.trim())) return;
    pending.current = true;
    setBusy(true);
    fail("");
    try {
      const result = await window.botkins["chat.a2uiAction"](chatId, planAction(surfaceId, revision, action, feedback.trim()));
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
  </section>;
}

function PlanReader({ target, chatId, close }: { target: Target; chatId: string; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const discard = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const editor = useRef<WikiEditorHandle | null>(null);
  const initial = useRef("");
  const active = useRef(false);
  const [doc, setDoc] = useState<PlanDocument>();
  const [sections, setSections] = useState<string[]>([]);
  const [editing, edit] = useState(false);
  const [ready, setReady] = useState(false);
  const [saving, savePending] = useState(false);
  const [error, fail] = useState("");
  useLayoutEffect(() => {
    const dialog = modal.current!;
    active.current = true;
    let current = true;
    dialog.showModal();
    void window.botkins["chat.a2uiAction"](chatId, planAction(target.surfaceId, target.revision, "read")).then(result => {
      if (!current) return;
      if (!result.planDocument) throw new Error("This computer did not return the plan.");
      setDoc(result.planDocument);
      setSections(result.surface.hostPlan?.sections ?? []);
    }).catch(e => { if (current) fail(errorText(e)); });
    return () => { current = active.current = false; dialog.close(); };
  }, [chatId, target]);
  const jump = (i: number) => content.current?.querySelectorAll("h2")[i]?.scrollIntoView({ block: "start" });
  useLayoutEffect(() => {
    if (doc && !editing && target.section != null) jump(target.section);
  }, [doc, editing, target.section]);
  const changed = () => editing && editor.current && editor.current.markdown() !== initial.current;
  function leave() {
    if (saving) return;
    if (changed()) discard.current?.showModal();
    else close();
  }
  async function save() {
    if (saving || !doc || !editor.current) return;
    if (!changed()) { edit(false); return; }
    const text = editor.current.markdown();
    if (!text.trim()) { fail("The plan needs some text."); return; }
    savePending(true);
    fail("");
    try {
      const result = await window.botkins["chat.a2uiAction"](chatId, planAction(target.surfaceId, doc.revision, "save", text));
      if (!active.current) return;
      if (!result.planDocument) throw new Error("The computer did not confirm the save.");
      setDoc(result.planDocument);
      setSections(result.surface.hostPlan?.sections ?? []);
      edit(false);
    } catch (e) {
      if (active.current) fail(errorText(e));
    } finally {
      if (active.current) savePending(false);
    }
  }
  function download() {
    if (!doc) return;
    const text = editing && editor.current && changed() ? editor.current.markdown() : doc.markdown;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
    link.download = pdfFileSlug(/^# (.+)$/m.exec(text)?.[1] || "plan", "plan") + ".md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <dialog className="plan-reader" ref={modal} aria-label="Plan reader" onCancel={e => { e.preventDefault(); leave(); }} onKeyDown={e => e.stopPropagation()}>
    <header>
      <button aria-label="Close plan" onClick={leave} disabled={saving}><X size={20} /></button>
      <strong>Plan</strong><span>{doc && (editing ? "Editing" : `${doc.accepted ? "Accepted" : "Draft"} ${doc.revision}`)}</span>
      <button aria-label="Download Markdown" title="Download Markdown" onClick={download} disabled={!doc}><Download size={19} /></button>
      {editing ? <button className="plan-primary" onClick={() => void save()} disabled={!ready || saving}>{doc?.accepted ? "Save draft" : "Save"}</button>
        : <button className="plan-primary" disabled={!doc} onClick={() => { setReady(false); editor.current = null; edit(true); }}><Pencil size={15} />Edit</button>}
    </header>
    {error && <div role="alert">{error}</div>}
    {!error && !doc && <p role="status">Opening plan…</p>}
    {doc && <div className="plan-reader-body">
      {!editing && !!sections.length && <nav className="plan-outline" aria-label="Contents"><strong>Contents</strong>{sections.map((section, i) => <button key={i} onClick={() => jump(i)}><span>{String(i + 1).padStart(2, "0")}</span><span>{section}</span></button>)}</nav>}
      <div ref={content} className="plan-document" inert={saving}>
        {editing ? <Suspense fallback={<p>Opening editor…</p>}><Editor markdown={doc.markdown} label="Edit plan" changed={() => {}} save={() => void save()}
          ready={(text, handle) => { editor.current = handle; initial.current = text; setReady(true); }} failed={message => { fail(message); edit(false); }} /></Suspense>
          : <article className="md"><Markdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{doc.markdown}</Markdown></article>}
      </div>
    </div>}
    <dialog className="plan-discard" ref={discard} aria-label="Discard changes" onCancel={e => e.stopPropagation()}>
      <h3>Discard your changes?</h3><p>The saved plan will stay as it is.</p>
      <div className="plan-buttons"><button onClick={() => discard.current?.close()}>Keep editing</button><button onClick={close}>Discard</button></div>
    </dialog>
  </dialog>;
}

import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, BookMarked, Check, ChevronLeft, CircleDot, GitPullRequest, Link2, Pause, Pencil, Play, Plus, Square, X } from "lucide-react";
import { useAsk } from "./Pages";
import { UpdateHost } from "./UpdateHost";
import { goalLinkLabel, goalLinkUrl, type ChatGoal, type ChatGoalChange, type ChatGoalDraft } from "./shared/chatGoal";
import type { Chat, MessageAgent, UnifiedHostStatus } from "./types";
import "./goalSheet.css";

const labels = { active: "Active", paused: "Paused", complete: "Completed" };

function GoalMark({ status }: { status?: ChatGoal["status"] }) {
  return <svg aria-hidden="true" className="goal-mark" data-status={status} viewBox="0 0 24 24" width="22" height="22"
    stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" fill="none">
    <circle cx="12" cy="12" r="10.5" /><circle cx="12" cy="12" r="6.8" />
    {status === "paused" ? <path d="M10 10v4m4-4v4" /> : status === "complete" ? <path d="m9 12 2 2 4-4" /> : <circle cx="12" cy="12" r="2" fill="currentColor" />}
  </svg>;
}

export function GoalButton({ goal, open }: { goal: ChatGoal; open: () => void }) {
  const label = `Manage goal: ${labels[goal.status]}`;
  return <button className="chathead-icon" aria-label={label} aria-haspopup="dialog" title={label} onClick={open}>
    <GoalMark status={goal.status} />
  </button>;
}

type Draft = ChatGoalDraft & { action: "start" | "edit"; expected?: string };
const blank = (expected?: string): Draft => ({ action: "start", ...(expected && { expected }), title: "", description: "", links: [] });

export function GoalSheet({ chat, outdated, close, agent }: { chat: Chat; outdated?: UnifiedHostStatus; close: () => void; agent?: MessageAgent }) {
  const goal = chat.chatGoal;
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const confirm = useAsk();
  const [draft, setDraft] = useState<Draft | undefined>(() => goal || outdated ? undefined : blank());
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stale = draft && draft.expected !== goal?.revision;
  const problem = stale ? "This goal changed. Reopen it to see the latest version." : error;
  const status = draft ? undefined : goal?.status;
  const heading = status ? labels[status] : draft?.action === "edit" ? "Edit goal" : "New goal";
  const links = draft?.links ?? goal?.links ?? [];
  const editing = !!draft;

  useLayoutEffect(() => {
    const sheet = dialog.current!;
    sheet.showModal();
    return () => sheet.close();
  }, []);
  useLayoutEffect(() => {
    const content = body.current!;
    content.scrollTop = 0;
    (content.querySelector<HTMLElement>("input") ?? content).focus({ preventScroll: true });
  }, [editing]);
  useLayoutEffect(() => {
    if (problem) body.current?.querySelector<HTMLElement>("[role=alert]")?.focus();
  }, [problem]);

  function edit(next?: Draft) {
    setError("");
    setUrl("");
    setDraft(next);
  }
  function fail(e: unknown) {
    setError(e instanceof Error ? e.message : String(e));
  }
  async function apply(change: ChatGoalChange) {
    if (busy || stale || !dialog.current?.open) return;
    setBusy(true);
    setError("");
    try {
      await window.botkins.changeChatGoal(chat.id, change);
      if (dialog.current?.open) close();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  }
  async function stop() {
    if (!goal) return;
    const clear = goal.status === "complete";
    if (await confirm.ask({ title: clear ? "Clear completed goal?" : "Stop goal?", body: "This removes the goal from this chat.",
      confirm: clear ? "Clear goal" : "Stop goal", danger: true, className: "chat-confirm" })) {
      await apply({ action: "stop", expected: goal.revision });
    }
  }
  async function remove(link: string) {
    if (draft && await confirm.ask({ title: "Remove link?", body: goalLinkLabel(link), confirm: "Remove link", danger: true, className: "chat-confirm" })) {
      setDraft({ ...draft, links: links.filter(value => value !== link) });
    }
  }
  function save(addOnly: boolean) {
    if (!draft) return;
    const link = url.trim() ? goalLinkUrl(url.trim()) : null;
    if (url.trim() && !link) return setError("Enter an http:// or https:// link.");
    if (link && links.includes(link)) return setError("This link is already attached.");
    const next = { ...draft, links: link ? [...links, link] : links };
    if (!addOnly) return void apply({ ...next, title: next.title.trim(), description: next.description.trim(), ...(draft.action === "start" && agent && { agent }) });
    edit(next);
  }

  return createPortal(<>
    <dialog ref={dialog} className="goal-sheet" aria-label={status ? `Goal: ${heading}` : heading}
      onCancel={e => { e.preventDefault(); close(); }}>
      <header>
        {draft && goal && <button aria-label="Back to goal" disabled={busy} onClick={() => edit()}><ChevronLeft size={18} /></button>}
        <h2 data-status={status}><GoalMark status={status} />{heading}</h2>
        {goal && status && status !== "complete" && <button aria-label="Edit goal" title="Edit goal" disabled={busy}
          onClick={() => edit({ action: "edit", expected: goal.revision, title: goal.title, description: goal.description, links: goal.links })}>
          <Pencil size={17} /></button>}
        <button aria-label="Close goal" className="goal-close" onClick={close}><X size={17} /></button>
      </header>
      <div className="goal-body" ref={body} tabIndex={0}>
        {problem && <p role="alert" tabIndex={-1}>{problem}</p>}
        {outdated ? <UpdateHost name={outdated.name} hostId={outdated.id} what="do this from here" /> : draft ? <>
          <label>Title<input value={draft.title} disabled={busy} required onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          <label>Description<textarea rows={3} value={draft.description} disabled={busy} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
          <div><label htmlFor="goal-url">Links</label><div className="goal-add">
            <input id="goal-url" type="url" placeholder="https://" value={url} disabled={busy} onChange={e => { setUrl(e.target.value); setError(""); }}
              onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); save(true); } }} />
            <button type="button" disabled={busy || !url.trim()} onClick={() => save(true)}><Plus size={15} />Add link</button>
          </div></div>
        </> : goal ? <>
          <h3>{goal.title}</h3>
          {goal.description && <p>{goal.description}</p>}
          {goal.reason && <p className="goal-reason">{goal.reason}</p>}
        </> : <p role="status">This goal was removed.</p>}
        {!outdated && !!links.length && <div className="goal-links">{links.map(link => {
          const safe = goalLinkUrl(link);
          const label = safe ? goalLinkLabel(safe) : "Invalid link";
          const Icon = label.startsWith("PR #") ? GitPullRequest : label.startsWith("Issue #") ? CircleDot : label.includes("/") ? BookMarked : Link2;
          return <span key={link}>
            <button title={safe ?? undefined} disabled={!safe} onClick={() => safe && void window.botkins.openLink(safe).catch(fail)}>
              <Icon size={15} />{label}<ArrowUpRight size={14} />
            </button>
            {draft && <button aria-label={`Remove ${label}`} disabled={busy} onClick={() => void remove(link)}><X size={15} /></button>}
          </span>;
        })}</div>}
      </div>
      {!outdated && <footer>
        {draft ? <button disabled={busy || !draft.title.trim() || stale} onClick={() => save(false)}>
          {draft.action === "edit" ? <><Check size={16} />Save changes</> : <><Play size={16} />Start goal</>}
        </button> : <>
          {!goal || goal.status === "complete" ? <button disabled={busy} onClick={() => edit(blank(goal?.revision))}><Plus size={17} />New goal</button>
            : <button disabled={busy} onClick={() => void apply({ action: goal.status === "paused" ? "resume" : "pause", expected: goal.revision })}>
              {goal.status === "paused" ? <><Play size={15} fill="currentColor" />Resume</> : <><Pause size={15} fill="currentColor" />Pause goal</>}
            </button>}
          {goal && <button className="goal-stop" disabled={busy} onClick={() => void stop()}><Square size={13} fill="currentColor" />{goal.status === "complete" ? "Clear" : "Stop"}</button>}
        </>}
      </footer>}
    </dialog>
    {confirm.node}
  </>, document.body);
}

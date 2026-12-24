// A channel's goals, its Brief and what they were before. Every line says who wrote it. When someone else changed a
// line while it was being edited, nothing is written over: both texts are shown and the person chooses.
import { Check, History, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { RichText } from "../RichText";
import { shortTime, useAsk } from "../Pages";
import { isConflict, type ChannelAuthor, type ChannelChange, type ChannelGoal } from "../shared/channel";
import type { Project } from "../types";
import { said } from "./ChannelForm";

const api = window.botkins;
const by = (author?: ChannelAuthor) => (author ? author.name + (author.kind === "guest" ? " (guest)" : "") : "");

/** Two versions of one thing, and the choice between them. */
export function Clash({ theirs, mine, busy, keep, use }: { theirs: string | null; mine: string; busy?: boolean; keep: () => void; use: () => void }) {
  return (
    <div className="channel-clash" role="alert">
      <strong>{theirs === null ? "Someone removed this while you were editing." : "Someone else changed this while you were editing."}</strong>
      {theirs !== null && <div><small>Now</small><p>{theirs || "Empty"}</p></div>}
      <div><small>Yours</small><p>{mine || "Empty"}</p></div>
      <span className="channel-buttons">
        <button type="button" className="face-pill" disabled={busy} onClick={keep}>Keep theirs</button>
        <button type="button" className="face-pill" data-primary="" disabled={busy} onClick={use}>Use mine</button>
      </span>
    </div>
  );
}

export function ChannelGoals({ channelId, goals, edit }: { channelId: string; goals: ChannelGoal[]; edit: boolean }) {
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string; base: number }>();
  const [clash, setClash] = useState<{ id: string; text: string; current: ChannelGoal | null }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialogs = useAsk();
  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await what(); } catch (e) { setError(said(e)); } finally { setBusy(false); }
  };
  const save = (id: string, words: string, base: number) => run(async () => {
    const answer = await api["channelWork.saveGoal"](channelId, { id, text: words, base });
    setEditing(undefined);
    setClash(isConflict<ChannelGoal>(answer) ? { id, text: words, current: answer.conflict.current } : undefined);
  });
  const add = (words: string) => run(async () => {
    await api["channelWork.saveGoal"](channelId, { text: words });
    setText("");
    setClash(undefined);
  });
  const done = (goal: ChannelGoal) => run(async () => {
    const answer = await api["channelWork.saveGoal"](channelId, { id: goal.id, done: !goal.done, base: goal.updatedAt });
    if (isConflict(answer)) setError("Someone just changed this goal. Look at it again, then check it off.");
  });
  const remove = async (goal: ChannelGoal) => {
    if (!(await dialogs.ask({ title: "Remove this goal?", body: goal.text, confirm: "Remove goal", danger: true }))) return;
    await run(async () => {
      const answer = await api["channelWork.removeGoal"](channelId, goal.id, goal.updatedAt);
      if (isConflict(answer)) setError("Someone just changed this goal, so it was kept. Look at it again.");
    });
  };
  return (
    <section className="channel-block" aria-labelledby="channel-goals">
      <h2 id="channel-goals">Goals</h2>
      {goals.length > 0 && (
        <ul>
          {goals.map((goal) => (
            <li key={goal.id} data-done={goal.done || undefined}>
              <input type="checkbox" checked={goal.done} disabled={!edit || busy} aria-label={(goal.done ? "Reopen " : "Reached: ") + goal.text} onChange={() => void done(goal)} />
              {editing?.id === goal.id ? (
                <form className="channel-line" onSubmit={(e) => { e.preventDefault(); if (editing.text.trim()) void save(goal.id, editing.text.trim(), editing.base); }}>
                  <input autoFocus aria-label="Goal" maxLength={500} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(undefined); } }} />
                  <button className="face-round" aria-label="Save goal" title="Save" disabled={busy || !editing.text.trim()}><Check size={17} /></button>
                </form>
              ) : (
                <span className="channel-main"><strong>{goal.text}</strong>
                  <small>{by(goal.author)}{goal.updatedBy && goal.updatedBy.id !== goal.author.id ? " · changed by " + by(goal.updatedBy) : ""} · {shortTime(goal.updatedAt)}</small></span>
              )}
              {edit && editing?.id !== goal.id && <>
                <button type="button" className="channel-icon" aria-label={"Edit " + goal.text} title="Edit" onClick={() => setEditing({ id: goal.id, text: goal.text, base: goal.updatedAt })}><Pencil size={16} /></button>
                <button type="button" className="channel-icon" aria-label={"Remove " + goal.text} title="Remove" disabled={busy} onClick={() => void remove(goal)}><Trash2 size={16} /></button>
              </>}
            </li>
          ))}
        </ul>
      )}
      {clash && <Clash theirs={clash.current ? clash.current.text : null} mine={clash.text} busy={busy} keep={() => setClash(undefined)}
        use={() => void (clash.current ? save(clash.id, clash.text, clash.current.updatedAt) : add(clash.text))} />}
      {!goals.length && <p className="channel-quiet">No goals yet.</p>}
      {edit && (
        <form className="channel-line" onSubmit={(e: FormEvent) => { e.preventDefault(); if (text.trim()) void add(text.trim()); }}>
          <input aria-label="New goal" placeholder="Add a goal" maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
          <button className="face-round" aria-label="Add goal" title="Add" disabled={busy || !text.trim()}><Plus size={18} /></button>
        </form>
      )}
      {error && <p className="channel-bad" role="alert">{error}</p>}
      {dialogs.node}
    </section>
  );
}

/** The Brief every bot in the channel reads. */
export function ChannelBrief({ project, byline }: { project: Project; byline: string }) {
  const brief = project.brief;
  const [editing, setEditing] = useState<{ text: string; base: number | null }>();
  const [clash, setClash] = useState<{ text: string; updatedAt: number } | null>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (text: string, base: number | null) => {
    setBusy(true);
    setError("");
    try {
      const answer = await api["channelWork.saveBrief"](project.id, text, base);
      if (isConflict<{ text: string; updatedAt: number }>(answer)) setClash(answer.conflict.current);
      else { setEditing(undefined); setClash(undefined); }
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="channel-block" aria-labelledby="channel-brief">
      <h2 id="channel-brief">Brief
        {!editing && <button type="button" className="channel-icon" aria-label="Edit the brief" title="Edit" onClick={() => setEditing({ text: brief?.text ?? "", base: brief?.updatedAt ?? null })}><Pencil size={16} /></button>}
      </h2>
      {editing && clash !== undefined ? (
        <Clash theirs={clash?.text ?? null} mine={editing.text} busy={busy} keep={() => { setEditing(undefined); setClash(undefined); }} use={() => void save(editing.text, clash?.updatedAt ?? null)} />
      ) : editing ? (
        <form onSubmit={(e) => { e.preventDefault(); void save(editing.text, editing.base); }}>
          <textarea autoFocus aria-label="Brief" rows={9} maxLength={20000} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
          <span className="channel-buttons">
            <button type="button" className="face-pill" onClick={() => setEditing(undefined)}>Cancel</button>
            <button className="face-pill" data-primary="" disabled={busy}>Save</button>
          </span>
        </form>
      ) : brief?.text ? <><div className="channel-brief"><RichText text={brief.text} /></div>{byline && <p className="channel-quiet">{byline}</p>}</>
        : <p className="channel-quiet">What every bot here should know: decisions, conventions, where things are.</p>}
      {error && <p className="channel-bad" role="alert">{error}</p>}
    </section>
  );
}

/** The changes History shows before "Show more". */
const FIRST_CHANGES = 5;
const WHAT = { details: "the channel’s details", goal: "a goal", brief: "the brief" };
const short = (value: unknown, nameOf: (id: string) => string): string => {
  if (value === null || value === "") return "Nothing";
  if (typeof value === "string") return value.slice(0, 160);
  const v = value as { text?: string; done?: boolean; title?: string; purpose?: string; botIds?: string[]; leadId?: string };
  return [v.text, v.done && "Reached", v.title, v.purpose, v.botIds?.map(nameOf).join(", "), v.leadId && "Lead: " + nameOf(v.leadId)].filter(Boolean).join(" · ").slice(0, 160) || "Nothing";
};

/** Earlier versions of the goals, the Brief and the details, each of which can be put back. */
export function ChannelHistory({ channelId, nameOf, stamp }: { channelId: string; nameOf: (id: string) => string; /** Changes when the channel does. */ stamp: string }) {
  const [entries, setEntries] = useState<ChannelChange[]>();
  const [all, setAll] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api["channelWork.history"](channelId).then((list) => live && setEntries(list), (e) => live && setError(said(e)));
    return () => { live = false; };
  }, [channelId, stamp]);
  const restore = async (id: string) => {
    setBusy(true);
    setError("");
    try {
      const answer = await api["channelWork.restore"](channelId, id);
      if (isConflict(answer)) setError("That can’t be put back as it was. Look at what is there now.");
      setEntries(await api["channelWork.history"](channelId));
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="channel-block" aria-labelledby="channel-history">
      <h2 id="channel-history">History</h2>
      {entries?.length ? (
        <ul>
          {(all ? entries : entries.slice(0, FIRST_CHANGES)).map((e) => (
            <li key={e.id}>
              <History size={17} aria-hidden="true" />
              <span className="channel-main"><strong>{by(e.author)} {e.before === null || e.before === "" ? "added" : e.after === null ? "removed" : "changed"} {WHAT[e.what]}</strong>
                <small>Before: {short(e.before, nameOf)}</small><small>{shortTime(e.at)}</small></span>
              <button type="button" className="face-pill" disabled={busy} onClick={() => void restore(e.id)}>Restore</button>
            </li>
          ))}
        </ul>
      ) : <p className="channel-quiet">{entries ? "Nothing has changed yet." : error ? "" : "Loading…"}</p>}
      {!all && (entries?.length ?? 0) > FIRST_CHANGES && <button type="button" className="textbutton" onClick={() => setAll(true)}>Show more</button>}
      {error && <p className="channel-bad" role="alert">{error}</p>}
    </section>
  );
}

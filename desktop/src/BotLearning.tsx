// A bot's self-improvement (desktop/hill-climber.mjs), on the bot's page: its switch, one short list of
// what it noted and changed with counts, each a tap away from its detail, and Reset behind a confirm.
// The phone has the same card (mobile/src/features/bots/BotLearning.tsx), in the same words.
import { useEffect, useId, useRef, useState } from "react";
import { Switch } from "glisse";
import { BookOpen, ChevronRight, Eye, History, ListChecks, Minus, Plus, X } from "lucide-react";
import LoadingGrid from "./LoadingGrid";
import { useAsk } from "./Pages";
import { errorText } from "./SettingsRows";
import type { Bot, BotLearning as Learning, LearningChange, LearningPatch, LearningPattern, LearnedSkill, State } from "./types";
import "./access.css";

/** Whether the computer this window uses has per-bot self-improvement. */
export const hasLearning = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("self-improvement-v1");

type Detail = "pending" | "open" | "recent" | "skills";
const TITLES: Record<Detail, string> = { pending: "Waiting to review", open: "Changes being watched", recent: "Recently decided", skills: "Learned skills" };
const FROM = { bot: "This bot's own number.", computer: "The computer's default.", default: "The default." } as const;
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };

export default function BotLearning({ state, bot }: { state: State; bot: Bot }) {
  const [view, setView] = useState<Learning>();
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<Detail>();
  const dialogs = useAsk();
  const id = useId();
  // Read again after each of this bot's turns: a turn adds signals, and a review changes things.
  const turns = state.runs.filter((r) => state.chats.some((c) => c.id === r.chatId && c.botId === bot.id)).map((r) => r.id + r.status).join();
  useEffect(() => {
    let live = true;
    window.botkins
      .botLearning(bot.id)
      .then((v) => live && setView(v))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [bot.id, turns]);
  const set = (patch: LearningPatch) => {
    setError("");
    // The control moves at once; the computer's answer then replaces it.
    if (view)
      setView({
        ...view,
        ...(patch.on !== undefined && { on: patch.on }),
        ...(patch.report !== undefined && { report: patch.report }),
        ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" }),
        ...(patch.forgetSkill && { learnedSkills: view.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
      });
    void window.botkins
      .setBotLearning(bot.id, patch)
      .then(setView)
      .catch((e) => setError(errorText(e)));
  };
  const reset = async () => {
    const yes = await dialogs.ask({ title: "Reset what " + bot.name + " noted?", body: "This forgets every correction, failure, change and count it kept for self-improvement. Its memory and profile stay as they are.", confirm: "Reset", danger: true });
    if (yes) set({ reset: true });
  };
  const forget = async (skill: LearnedSkill) => {
    const yes = await dialogs.ask({ title: "Remove the skill " + skill.name + "?", body: bot.name + " stops using what it learned here. Its other skills, memory and profile stay as they are.", confirm: "Remove", danger: true });
    if (yes) set({ forgetSkill: skill.name });
  };
  const rows: { key: Detail; icon: typeof Eye; title: string; count: number }[] = view
    ? [
        { key: "pending", icon: ListChecks, title: TITLES.pending, count: view.pending.length },
        { key: "open", icon: Eye, title: TITLES.open, count: view.open.length },
        { key: "recent", icon: History, title: TITLES.recent, count: view.recent.length },
        ...(view.learnedSkills ? [{ key: "skills" as const, icon: BookOpen, title: TITLES.skills, count: view.learnedSkills.length }] : []),
      ]
    : [];
  const max = view?.maxChanges;
  return (
    <section className="profile-card profile-manage" aria-labelledby={id + "-title"}>
      <h2 id={id + "-title"}>Self-improvement</h2>
      <p className="muted">
        {bot.name} notes when you correct it, state a rule, or a tool fails, then quietly improves its own memory and instructions. Each change is measured and taken back if it didn't help.
      </p>
      {!view ? (
        error ? <p className="field-error" role="alert">{error}</p> : <LoadingGrid compact label="Loading" />
      ) : (
        <>
          <div className="switch-row compact">
            <label htmlFor={id + "-on"}>
              <strong>Learn from chats</strong>
              <small>{!view.hostOn ? "Off on this computer: Settings › Chat." : view.running ? "Reviewing now." : view.lastRetro ? "Last review " + new Date(view.lastRetro.at).toLocaleString() + "." : "No review yet."}</small>
            </label>
            <Switch id={id + "-on"} aria-label="Learn from chats" checked={view.on} disabled={!view.hostOn} onCheckedChange={(on) => set({ on })} />
          </div>
          <div className="switch-row compact">
            <label htmlFor={id + "-feed"}>
              <strong>Tell me in Feed</strong>
              <small>One post when a review changes something, with how to undo it.</small>
            </label>
            <Switch id={id + "-feed"} aria-label="Tell me in Feed" checked={view.report} disabled={!view.on || !view.hostOn} onCheckedChange={(report) => set({ report })} />
          </div>
          {max !== undefined && (
            <div className="switch-row compact">
              <label>
                <strong>Changes per review</strong>
                <small>{FROM[view.maxChangesFrom ?? "default"]} Up to this many changes each time it reviews itself.</small>
              </label>
              <span className="learning-stepper" role="group" aria-label="Changes per review">
                <button type="button" aria-label="Fewer" disabled={max <= 1 || !view.on} onClick={() => set({ maxChanges: max - 1 })}>
                  <Minus size={14} />
                </button>
                <output aria-live="polite">{max}</output>
                <button type="button" aria-label="More" disabled={max >= 10 || !view.on} onClick={() => set({ maxChanges: max + 1 })}>
                  <Plus size={14} />
                </button>
              </span>
            </div>
          )}
          <div className="group">
            {rows.map(({ key, icon: Icon, title, count }) => (
              <button key={key} type="button" className="group-row" disabled={!count} onClick={() => setDetail(key)}>
                <Icon size={16} />
                <span className="row-main">{title}</span>
                <span className="muted">{count}</span>
                <ChevronRight size={16} className="row-chevron" />
              </button>
            ))}
            <button type="button" className="group-row danger" disabled={!rows.some((r) => r.count)} onClick={() => void reset()}>
              <span className="row-main">Reset…</span>
            </button>
          </div>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
      {detail && view && <LearningDetail title={TITLES[detail]} view={view} detail={detail} forget={forget} close={() => setDetail(undefined)} />}
      {dialogs.node}
    </section>
  );
}

function LearningDetail({ title, view, detail, forget, close }: { title: string; view: Learning; detail: Detail; forget: (skill: LearnedSkill) => void; close: () => void }) {
  const [open, setOpen] = useState<string>();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="task-dialog pick-dialog" aria-label={title} onCancel={close} onClose={close}>
      <div className="sectionhead">
        <h2>{title}</h2>
        <button type="button" aria-label="Close dialog" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <ul className="learning-list">
        {detail === "skills"
          ? (view.learnedSkills ?? []).map((s) => (
              <li key={s.name}>
                <strong>
                  {s.name}
                  {s.verdict && <span className="muted"> · {s.verdict === "watching" ? "Watching" : s.verdict === "kept" ? "Kept" : "Taken back"}</span>}
                </strong>
                <p className="muted">{s.description}</p>
                {open === s.name && <pre className="memory-peek">{s.instructions}</pre>}
                <span className="learning-actions">
                  <button type="button" className="textbutton" onClick={() => setOpen(open === s.name ? undefined : s.name)}>
                    {open === s.name ? "Hide" : "View"}
                  </button>
                  <button type="button" className="textbutton danger" onClick={() => forget(s)}>
                    Remove…
                  </button>
                </span>
              </li>
            ))
          : detail === "pending"
          ? view.pending.map((p) => (
              <li key={p.key}>
                <strong>
                  {KIND[p.kind]} · {p.count}× in {p.chats.length} {p.chats.length === 1 ? "chat" : "chats"}
                </strong>
                <p className="muted">{p.samples[0]}</p>
                <small className="muted">Last {new Date(p.last).toLocaleDateString()}</small>
              </li>
            ))
          : (detail === "open" ? view.open : view.recent).map((c) => (
              <li key={c.id}>
                <strong>
                  {VERDICT[c.verdict]} · {c.target}
                </strong>
                <p>{c.change}</p>
                {(c.reason || c.note) && <small className="muted">{c.reason ?? c.note}</small>}
                {c.undo && <small className="muted">Undo: {c.undo}</small>}
              </li>
            ))}
      </ul>
    </dialog>
  );
}

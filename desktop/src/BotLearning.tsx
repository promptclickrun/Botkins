// A bot's self-improvement (desktop/hill-climber.mjs) and background upkeep (desktop/upkeep.mjs),
// on the bot's page: switches, daily upkeep limit, active run Stop, open repairs, recent upkeep runs
// with Undo behind a confirm, and Reset behind a confirm.
// The phone has the same card (mobile/src/features/bots/BotLearning.tsx), in the same words.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Switch } from "glisse";
import { BookOpen, ChevronRight, Clock, Eye, History, ListChecks, Minus, Plus, RotateCcw, Square, Wrench, X } from "lucide-react";
import LoadingGrid from "./LoadingGrid";
import { useAsk } from "./Pages";
import { errorText } from "./SettingsRows";
import type { Bot, BotLearning as Learning, LearningChange, LearningPatch, LearningPattern, LearnedSkill, State, UpkeepRun } from "./types";
import "./access.css";

/** Whether the computer this window uses has per-bot self-improvement. */
export const hasLearning = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("self-improvement-v1");
const hasUpkeep = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("upkeep-v1");

type Detail = "pending" | "open" | "recent" | "skills" | "repairs" | "upkeep";
const TITLES: Record<Detail, string> = {
  pending: "Waiting to review",
  open: "Changes being watched",
  recent: "Recently decided",
  skills: "Learned skills",
  repairs: "Open repairs",
  upkeep: "Recent upkeep runs",
};
const FROM = { bot: "This bot's own number.", computer: "The computer's default.", default: "The default." } as const;
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };
const UPKEEP_STATUS: Record<string, string> = { promoted: "Promoted", undone: "Undone", skipped: "Skipped", rejected: "Rejected" };
const LIMIT_CHOICES = [0.1, 0.25, 0.5, 1, 2, 5];
const fmtUsd = (n: number) => "$" + (Number.isFinite(n) ? n : 0).toFixed(2);
const runSummary = (r: UpkeepRun) => {
  if (r.summary) return r.summary;
  if (r.changes?.length) return r.changes.map((c) => c.summary || `${c.op} ${c.target}`).join("; ");
  if (r.targets?.length) return r.targets.map((t) => `${t.op} ${t.path}`).join(", ");
  if (r.reason) return r.reason;
  return r.status === "skipped" ? "Skipped" : "No changes";
};

export default function BotLearning({ state, bot }: { state: State; bot: Bot }) {
  const [view, setView] = useState<Learning>();
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [detail, setDetail] = useState<Detail>();
  const dialogs = useAsk();
  const id = useId();
  const upkeepSupported = hasUpkeep(state);
  // Read again after each of this bot's turns: a turn adds signals, and a review changes things.
  const turns = state.runs.filter((r) => state.chats.some((c) => c.id === r.chatId && c.botId === bot.id)).map((r) => r.id + r.status).join();
  const reload = useCallback(() => {
    let live = true;
    window.botkins
      .botLearning(bot.id)
      .then((v) => live && setView(v))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [bot.id]);
  useEffect(() => reload(), [reload, turns]);
  const set = (patch: LearningPatch) => {
    setError("");
    // The control moves at once; the computer's answer then replaces it.
    if (view)
      setView({
        ...view,
        ...(patch.on !== undefined && { on: patch.on }),
        ...(patch.report !== undefined && { report: patch.report }),
        ...(patch.upkeep !== undefined && { upkeep: patch.upkeep }),
        ...(patch.upkeepLimit === null && { upkeepLimit: null, upkeepDailyCap: 0.25, upkeepLimitFrom: "default" }),
        ...(typeof patch.upkeepLimit === "number" && { upkeepLimit: patch.upkeepLimit, upkeepDailyCap: patch.upkeepLimit, upkeepLimitFrom: "bot" }),
        ...(patch.passes && view.upkeepPasses && {
          upkeepPasses: view.upkeepPasses.map((p) => (p.id in patch.passes! ? { ...p, enabled: patch.passes![p.id] !== false } : p)),
        }),
        ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" }),
        ...(patch.forgetSkill && { learnedSkills: view.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
      });
    void window.botkins
      .setBotLearning(bot.id, patch)
      .then(setView)
      .catch((e) => setError(errorText(e)));
  };
  const stopUpkeep = async () => {
    setError("");
    setStopping(true);
    try {
      await window.botkins.upkeepStop(bot.id);
      const next = await window.botkins.botLearning(bot.id);
      setView(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStopping(false);
    }
  };
  const undoRun = async (run: UpkeepRun) => {
    const what = runSummary(run);
    const yes = await dialogs.ask({
      title: "Undo " + run.passId + "?",
      body: "This restores the previous files and records from " + new Date(run.at).toLocaleString() + (what ? ": " + what : "."),
      confirm: "Undo",
      danger: true,
    });
    if (!yes) return;
    setError("");
    setBusyId(run.promoteId);
    try {
      const res = await window.botkins.upkeepUndo(run.promoteId);
      if (!res.ok) setError(res.reason || "Could not undo this upkeep run.");
      const next = await window.botkins.botLearning(bot.id);
      setView(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(undefined);
    }
  };
  const reset = async () => {
    const yes = await dialogs.ask({ title: "Reset what " + bot.name + " noted?", body: "This forgets every correction, failure, change and count it kept for self-improvement. Its memory and profile stay as they are.", confirm: "Reset", danger: true });
    if (yes) set({ reset: true });
  };
  const forget = async (skill: LearnedSkill) => {
    const yes = await dialogs.ask({ title: "Remove the skill " + skill.name + "?", body: bot.name + " stops using what it learned here. Its other skills, memory and profile stay as they are.", confirm: "Remove", danger: true });
    if (yes) set({ forgetSkill: skill.name });
  };
  const repairs = view?.openRepairs ?? [];
  const upkeepRuns = view?.upkeepRuns ?? [];
  const upkeepPasses = view?.upkeepPasses ?? [];
  const rows: { key: Detail; icon: typeof Eye; title: string; count: number }[] = view
    ? [
        ...(repairs.length > 0 || upkeepSupported ? [{ key: "repairs" as const, icon: Wrench, title: TITLES.repairs, count: repairs.length }] : []),
        { key: "pending", icon: ListChecks, title: TITLES.pending, count: view.pending.length },
        { key: "open", icon: Eye, title: TITLES.open, count: view.open.length },
        { key: "recent", icon: History, title: TITLES.recent, count: view.recent.length },
        ...(view.learnedSkills ? [{ key: "skills" as const, icon: BookOpen, title: TITLES.skills, count: view.learnedSkills.length }] : []),
        ...(upkeepSupported ? [{ key: "upkeep" as const, icon: Clock, title: TITLES.upkeep, count: upkeepRuns.length }] : []),
      ]
    : [];
  const max = view?.maxChanges;
  const dailyCap = view?.upkeepDailyCap ?? 0.25;
  const spendToday = view?.upkeepSpendToday ?? 0;
  const limitOptions = LIMIT_CHOICES.includes(dailyCap) ? LIMIT_CHOICES : [...LIMIT_CHOICES, dailyCap].sort((a, b) => a - b);
  const upkeepStatusLine = !view
    ? ""
    : view.upkeepHostOn === false
      ? "Off on this computer: Settings › Chat."
      : view.upkeepRunning && view.upkeepActivePass
        ? "Running " + view.upkeepActivePass.passId + " now."
        : view.upkeepOnBattery
          ? "Paused while on battery."
          : view.upkeepBudgetReached
            ? "Daily upkeep limit reached until midnight."
            : "Quiet-moment and scheduled upkeep passes.";
  const previewRuns = upkeepRuns.slice(0, 5);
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
          {upkeepSupported && view.upkeep !== undefined && (
            <>
              <div className="switch-row compact">
                <label htmlFor={id + "-upkeep"}>
                  <strong>Background upkeep</strong>
                  <small>{upkeepStatusLine}</small>
                </label>
                <Switch
                  id={id + "-upkeep"}
                  aria-label="Background upkeep"
                  checked={view.upkeep}
                  disabled={!view.on || !view.hostOn || view.upkeepHostOn === false}
                  onCheckedChange={(upkeep) => set({ upkeep })}
                />
              </div>
              {view.upkeepRunning && (
                <div className="switch-row compact">
                  <label>
                    <strong>{view.upkeepActivePass ? "Running " + view.upkeepActivePass.passId : "Upkeep running"}</strong>
                    <small>{view.upkeepActivePass?.startedAt ? "Started " + new Date(view.upkeepActivePass.startedAt).toLocaleTimeString() : "In progress"}</small>
                  </label>
                  <button type="button" className="textbutton danger learning-inline-btn" disabled={stopping} onClick={() => void stopUpkeep()}>
                    <Square size={12} /> {stopping ? "Stopping…" : "Stop"}
                  </button>
                </div>
              )}
              <div className="switch-row compact">
                <label htmlFor={id + "-limit"}>
                  <strong>Daily upkeep limit</strong>
                  <small>
                    {fmtUsd(spendToday)} / {fmtUsd(dailyCap)} today.
                    {view.upkeepBudgetReached ? " Paused until midnight." : " Priced at API rates across all billing kinds."}
                  </small>
                </label>
                <select
                  id={id + "-limit"}
                  aria-label="Daily upkeep limit"
                  value={view.upkeepLimit === null || view.upkeepLimit === undefined ? "default" : String(view.upkeepLimit)}
                  disabled={!view.on || !view.hostOn || view.upkeep === false || view.upkeepHostOn === false}
                  onChange={(e) => {
                    const raw = e.target.value;
                    set({ upkeepLimit: raw === "default" ? null : Number(raw) });
                  }}
                >
                  <option value="default">$0.25 (default)</option>
                  {limitOptions.map((n) => (
                    <option key={n} value={String(n)}>
                      {fmtUsd(n)}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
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
          {upkeepSupported && upkeepPasses.length > 0 && (
            <div className="learning-subblock">
              <h3 className="learning-subhead">Upkeep passes</h3>
              {upkeepPasses.map((p) => (
                <div key={p.id} className="switch-row compact">
                  <label htmlFor={id + "-pass-" + p.id}>
                    <strong>{p.id}</strong>
                    <small>{p.cadence}{p.lastRun ? " · Last " + new Date(p.lastRun).toLocaleString() : ""}</small>
                  </label>
                  <Switch
                    id={id + "-pass-" + p.id}
                    aria-label={"Upkeep pass " + p.id}
                    checked={p.enabled}
                    disabled={!view.on || !view.hostOn || view.upkeep === false || view.upkeepHostOn === false}
                    onCheckedChange={(enabled) => set({ passes: { [p.id]: enabled } })}
                  />
                </div>
              ))}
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
            <button type="button" className="group-row danger" disabled={!rows.some((r) => r.key !== "upkeep" && r.key !== "repairs" && r.count)} onClick={() => void reset()}>
              <span className="row-main">Reset…</span>
            </button>
          </div>
          {upkeepSupported && previewRuns.length > 0 && (
            <div className="learning-subblock">
              <div className="learning-subhead-row">
                <h3 className="learning-subhead">Recent upkeep runs</h3>
                {upkeepRuns.length > previewRuns.length && (
                  <button type="button" className="textbutton" onClick={() => setDetail("upkeep")}>
                    View all ({upkeepRuns.length})
                  </button>
                )}
              </div>
              <ul className="learning-runs">
                {previewRuns.map((run) => (
                  <li key={run.promoteId || run.runId + run.at} className="learning-run-row">
                    <div className="learning-run-main">
                      <strong>
                        {run.passId}
                        <span className="muted"> · {UPKEEP_STATUS[run.status] ?? run.status}</span>
                        {run.cost > 0 && <span className="muted"> · {fmtUsd(run.cost)}</span>}
                      </strong>
                      <p className="muted">{runSummary(run)}</p>
                      <small className="muted">{new Date(run.at).toLocaleString()}</small>
                    </div>
                    {run.canUndo && !run.undone && (
                      <button
                        type="button"
                        className="textbutton danger learning-inline-btn"
                        disabled={busyId === run.promoteId}
                        onClick={() => void undoRun(run)}
                      >
                        <RotateCcw size={13} /> {busyId === run.promoteId ? "Undoing…" : "Undo"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
      {detail && view && (
        <LearningDetail
          title={TITLES[detail]}
          view={view}
          detail={detail}
          busyId={busyId}
          forget={forget}
          undoRun={undoRun}
          close={() => setDetail(undefined)}
        />
      )}
      {dialogs.node}
    </section>
  );
}

function LearningDetail({
  title,
  view,
  detail,
  busyId,
  forget,
  undoRun,
  close,
}: {
  title: string;
  view: Learning;
  detail: Detail;
  busyId?: string;
  forget: (skill: LearnedSkill) => void;
  undoRun: (run: UpkeepRun) => void;
  close: () => void;
}) {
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
        {detail === "repairs"
          ? (view.openRepairs ?? []).map((r) => (
              <li key={r.id}>
                <strong>{r.label}</strong>
                <small className="muted">Opened {new Date(r.openedAt).toLocaleString()} · {r.status}</small>
              </li>
            ))
          : detail === "upkeep"
          ? (view.upkeepRuns ?? []).map((r) => (
              <li key={r.promoteId || r.runId + r.at}>
                <strong>
                  {r.passId}
                  <span className="muted"> · {UPKEEP_STATUS[r.status] ?? r.status}</span>
                  {r.cost > 0 && <span className="muted"> · {fmtUsd(r.cost)}</span>}
                  {r.recovered && <span className="muted"> · Recovered</span>}
                </strong>
                <p>{runSummary(r)}</p>
                {r.changes?.length > 1 && (
                  <small className="muted">{r.changes.map((c) => `${c.target}: ${c.summary || c.op}`).join(" · ")}</small>
                )}
                <small className="muted">
                  {new Date(r.at).toLocaleString()}
                  {r.model ? " · " + r.model : ""}
                </small>
                {r.canUndo && !r.undone && (
                  <span className="learning-actions">
                    <button
                      type="button"
                      className="textbutton danger learning-inline-btn"
                      disabled={busyId === r.promoteId}
                      onClick={() => undoRun(r)}
                    >
                      <RotateCcw size={13} /> {busyId === r.promoteId ? "Undoing…" : "Undo"}
                    </button>
                  </span>
                )}
              </li>
            ))
          : detail === "skills"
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

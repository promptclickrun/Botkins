// A bot's self-improvement (desktop/hill-climber.mjs) and background upkeep (desktop/upkeep.mjs),
// on the bot's page: switches, today's upkeep spend, active run Stop, open repairs, recent upkeep runs
// with Undo behind a confirm, and Reset behind a confirm.
// The phone has the same card (mobile/src/features/bots/BotLearning.tsx), in the same words.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Switch } from "glisse";
import { BookOpen, ChevronRight, Clock, Eye, History, ListChecks, Minus, Plus, RotateCcw, SlidersHorizontal, Square, Wrench, X } from "lucide-react";
import LoadingGrid from "./LoadingGrid";
import { useAsk } from "./Pages";
import { More, errorText } from "./SettingsRows";
import { parseScopedBotId } from "./botRowOrder";
import { agentIntent, LEARNING_COPY, LEARNING_POLICY_CAP, policyAvailable, recoveryMessage, sendIntent, type Intent, type PolicyView } from "./shared/learningConsent";
import { fmtUsd, UPKEEP_SPEND_NOTE, UPKEEP_SPEND_TITLE, upkeepSpendToday } from "./shared/upkeepSpend";
import type { Bot, BotLearning as Learning, LearningChange, LearningPatch, LearningPattern, LearnedSkill, RepairThread, State, UpkeepRun } from "./types";
import "./access.css";

/** Undefined is local. Null means a remote bot whose host is not currently known. */
export function remoteHostFor(state: State, bot?: Pick<Bot, "hostId" | "hostMember">) {
  if (state.remote?.using) return state.remote.using;
  if (state.remote?.unified && bot?.hostId && bot.hostId !== "local") {
    return state.remote.unifiedHosts?.find((h) => h.id === bot.hostId) ?? state.remote.hosts?.find((h) => h.id === bot.hostId) ?? null;
  }
  return undefined;
}

/** Whether the computer owning this bot has per-bot self-improvement. */
export function hasLearning(state: State, bot?: Pick<Bot, "hostId" | "hostMember">) {
  const host = remoteHostFor(state, bot);
  return host === undefined || (!!host && !!host.capabilities?.includes("self-improvement-v1"));
}

/** Whether the computer owning this bot has background upkeep controls. */
export function hasUpkeep(state: State, bot?: Pick<Bot, "hostId" | "hostMember">) {
  const host = remoteHostFor(state, bot);
  return host === undefined || (!!host && !!host.capabilities?.includes("upkeep-v1"));
}

type Detail = "pending" | "open" | "recent" | "skills" | "repairs" | "passes" | "upkeep";
const TITLES: Record<Detail, string> = {
  pending: "Waiting to review",
  open: "Changes being watched",
  recent: "Recently decided",
  skills: "Learned skills",
  repairs: "Repair threads",
  passes: "Upkeep passes",
  upkeep: "Upkeep runs",
};
const FROM = { bot: "Set for this bot", computer: "Same as Settings", default: "Same as Settings" } as const;
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };
const UPKEEP_STATUS: Record<string, string> = { promoted: "Applied", undone: "Undone", skipped: "Skipped", rejected: "Rejected" };
const REPAIR_STATUS: Record<string, string> = { open: "Open", repaired: "Repaired", expired: "Closed" };
const repairMeta = (r: RepairThread) =>
  [
    REPAIR_STATUS[r.status] ?? r.status,
    "Opened " + new Date(r.openedAt).toLocaleString(),
    r.closedAt ? "Closed " + new Date(r.closedAt).toLocaleString() : "",
    r.source?.length ? r.source.length + (r.source.length === 1 ? " message ref" : " message refs") : "",
  ]
    .filter(Boolean)
    .join(" · ");
const runSummary = (r: UpkeepRun) => {
  if (r.summary) return r.summary;
  if (r.changes?.length) return r.changes.map((c) => c.summary || `${c.op} ${c.target}`).join("; ");
  if (r.targets?.length) return r.targets.map((t) => `${t.op} ${t.path}`).join(", ");
  if (r.reason) return r.reason;
  return r.status === "skipped" ? "Skipped" : "No changes";
};

const SKILL_STATUS: Record<string, string> = { trial: "Trial", kept: "Kept", retired: "Retired" };
const skillStatus = (s: LearnedSkill) => {
  if (s.measure?.status) return SKILL_STATUS[s.measure.status] ?? s.measure.status;
  if (s.verdict) return s.verdict === "watching" ? "Watching" : s.verdict === "kept" ? "Kept" : "Taken back";
  return "Legacy";
};
const fmtDate = (iso?: string | null) => {
  if (!iso) return "";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : "";
};

type Props = {
  state: State;
  bot: Bot;
  openChat?: (chatId: string, messageIndex?: number) => void;
};

export default function BotLearning(props: Props) {
  const { state, bot } = props;
  const remote = remoteHostFor(state, bot);
  const host = remote?.id ?? "local";
  const marker = state.remote?.unified && remote ? state.remote.unifiedHosts?.find((h) => h.id === host)?.learningRevision : state.settings.learningRevision;
  const policy = remote === undefined ? marker !== undefined : !!remote?.capabilities?.includes(LEARNING_POLICY_CAP);
  return <BotLearningPage key={`${host}:${bot.id}:${policy}`} {...props} host={host} marker={marker} policy={policy} />;
}

function BotLearningPage({ state, bot, openChat, host, marker, policy }: Props & { host: string; marker?: number; policy: boolean }) {
  const [loaded, setView] = useState<Learning>();
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string>();
  const [busySkill, setBusySkill] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [detail, setDetail] = useState<Detail>();
  const dialogs = useAsk();
  const id = useId();
  const upkeepSupported = hasUpkeep(state, bot);
  const mountedRef = useRef(true);
  const committedRef = useRef<Learning | undefined>(undefined);
  const saveSeqRef = useRef(0);
  const committedSeqRef = useRef(0);
  const [policyView, setPolicyView] = useState<PolicyView>();
  const [saving, setSaving] = useState(false);
  const pending = useRef<Intent | null>(null);
  const takePolicy = useCallback((next: PolicyView) => {
    setPolicyView((held) => policyAvailable(held) && policyAvailable(next) && held.revision > next.revision ? held : next);
  }, []);
  const unified = state.remote?.unified;
  useEffect(() => {
    if (!policy) return;
    let live = true;
    const read = unified ? window.botkins.learningPolicy(bot.id) : window.botkins.learningPolicy();
    read.then((next) => { if (live) takePolicy(next); }).catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [bot.id, unified, policy, marker, takePolicy]);
  const rawId = parseScopedBotId(bot.id)?.rawId ?? bot.id;
  const agent = policyAvailable(policyView) && marker !== -1 ? policyView.agents.find((a) => a.id === rawId) : undefined;
  const view = loaded && policy ? { ...loaded, on: agent?.on ?? false, hostOn: policyAvailable(policyView) && policyView.on } : loaded;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Read again after each of this bot's turns: a turn adds signals, and a review changes things.
  const turns = state.runs.filter((r) => state.chats.some((c) => c.id === r.chatId && c.botId === bot.id)).map((r) => r.id + r.status).join();
  const reload = useCallback(() => {
    let live = true;
    const seq = saveSeqRef.current;
    window.botkins
      .botLearning(bot.id)
      .then((v) => {
        if (!live || !mountedRef.current || seq < committedSeqRef.current) return;
        committedSeqRef.current = seq;
        committedRef.current = v;
        if (saveSeqRef.current === seq) setView(v);
      })
      .catch((e) => {
        if (live && mountedRef.current && saveSeqRef.current === seq) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [bot.id]);
  useEffect(() => reload(), [reload, turns]);
  const set = (patch: LearningPatch) => {
    setError("");
    const seq = ++saveSeqRef.current;
    const skillTarget = patch.keepSkill ?? patch.retireSkill ?? patch.restoreSkill ?? patch.forgetSkill;
    if (skillTarget) setBusySkill(skillTarget);
    // The control moves at once; the computer's answer then replaces it.
    if (!patch.keepSkill && !patch.retireSkill && !patch.restoreSkill) {
      setView((cur) => {
        if (!cur) return cur;
        return {
          ...cur,
          ...(patch.on !== undefined && { on: patch.on }),
          ...(patch.report !== undefined && { report: patch.report }),
          ...(patch.upkeep !== undefined && { upkeep: patch.upkeep }),
          ...(patch.passes && cur.upkeepPasses && {
            upkeepPasses: cur.upkeepPasses.map((p) => (p.id in patch.passes! ? { ...p, enabled: patch.passes![p.id] !== false } : p)),
          }),
          ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" }),
          ...(patch.forgetSkill && { learnedSkills: cur.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
        };
      });
    }
    void Promise.resolve()
      .then(() => window.botkins.setBotLearning(bot.id, patch))
      .then((next) => {
        if (!mountedRef.current) return;
        if (next && seq >= committedSeqRef.current) {
          committedSeqRef.current = seq;
          committedRef.current = next;
        }
        if (saveSeqRef.current === seq) {
          if (next) setView(next);
          else if (committedRef.current) setView(committedRef.current);
        }
      })
      .catch((e) => {
        if (!mountedRef.current || saveSeqRef.current !== seq) return;
        if (committedRef.current) setView(committedRef.current);
        setError(errorText(e));
      })
      .finally(() => {
        if (mountedRef.current && skillTarget) setBusySkill(undefined);
      });
  };
  const toggleLearning = async (on: boolean) => {
    if (!policy) return set({ on });
    if (!agent || !policyAvailable(policyView) || saving) return;
    const previous = pending.current;
    // A marker refresh must not turn a retry into permission to override a newer choice.
    const intent = previous?.change.agent?.on === on ? previous : agentIntent(bot.id, on, policyView.revision);
    pending.current = intent;
    setSaving(true);
    setError("");
    try {
      const out = await sendIntent(intent, (change) => window.botkins.setLearningPolicy(change, host), () => mountedRef.current);
      if (out.status === "cancelled") return;
      pending.current = null;
      takePolicy(out.result.view);
      setError(out.message ?? "");
    } catch (e) {
      if (mountedRef.current) setError(errorText(e));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };
  const stopUpkeep = async () => {
    setError("");
    setStopping(true);
    try {
      await window.botkins.upkeepStop(bot.id);
      const seq = ++saveSeqRef.current;
      const next = await window.botkins.botLearning(bot.id);
      if (mountedRef.current && seq >= committedSeqRef.current) {
        committedSeqRef.current = seq;
        committedRef.current = next;
        if (saveSeqRef.current === seq) setView(next);
      }
    } catch (e) {
      if (mountedRef.current) setError(errorText(e));
    } finally {
      if (mountedRef.current) setStopping(false);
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
      const seq = ++saveSeqRef.current;
      const next = await window.botkins.botLearning(bot.id);
      if (mountedRef.current && seq >= committedSeqRef.current) {
        committedSeqRef.current = seq;
        committedRef.current = next;
        if (saveSeqRef.current === seq) setView(next);
      }
    } catch (e) {
      if (mountedRef.current) setError(errorText(e));
    } finally {
      if (mountedRef.current) setBusyId(undefined);
    }
  };
  const reset = async () => {
    const yes = await dialogs.ask({ title: "Reset what " + bot.name + " noted?", body: "This forgets every correction, failure, change and count it kept for self-improvement. Its memory and profile stay as they are.", confirm: "Reset", danger: true });
    if (yes) set({ reset: true });
  };
  const keepSkill = (skill: LearnedSkill) => set({ keepSkill: skill.name });
  const retireSkill = async (skill: LearnedSkill) => {
    const yes = await dialogs.ask({
      title: "Retire the skill " + skill.name + "?",
      body: bot.name + " stops loading this skill in new sessions, while keeping its record and measurement history so you can restore it later.",
      confirm: "Retire",
      danger: true,
    });
    if (yes) set({ retireSkill: skill.name });
  };
  const restoreSkill = (skill: LearnedSkill) => set({ restoreSkill: skill.name });
  const forget = async (skill: LearnedSkill) => {
    const yes = await dialogs.ask({ title: "Remove the skill " + skill.name + "?", body: bot.name + " stops using what it learned here. Its other skills, memory and profile stay as they are.", confirm: "Remove", danger: true });
    if (yes) set({ forgetSkill: skill.name });
  };
  const repairs = view?.repairs ?? view?.openRepairs ?? [];
  const upkeepRuns = view?.upkeepRuns ?? [];
  const upkeepPasses = view?.upkeepPasses ?? [];
  type DetailRow = { key: Detail; icon: typeof Eye; title: string; count: number };
  // What it learned, and any repair still open, stays in sight. The rest is for looking into, under More.
  const rows: DetailRow[] = view
    ? ([
        { key: "repairs", icon: Wrench, title: TITLES.repairs, count: repairs.length },
        { key: "pending", icon: ListChecks, title: TITLES.pending, count: view.pending.length },
        { key: "open", icon: Eye, title: TITLES.open, count: view.open.length },
        { key: "recent", icon: History, title: TITLES.recent, count: view.recent.length },
        { key: "skills", icon: BookOpen, title: TITLES.skills, count: view.learnedSkills?.length ?? 0 },
      ] as DetailRow[]).filter((row) => row.count > 0)
    : [];
  const moreRows: DetailRow[] = ([
    { key: "passes", icon: SlidersHorizontal, title: TITLES.passes, count: upkeepSupported ? upkeepPasses.length : 0 },
    { key: "upkeep", icon: Clock, title: TITLES.upkeep, count: upkeepSupported ? upkeepRuns.length : 0 },
  ] as DetailRow[]).filter((row) => row.count > 0);
  const drawRow = ({ key, icon: Icon, title, count }: DetailRow) => (
    <button key={key} type="button" className="group-row" onClick={() => setDetail(key)}>
      <Icon size={16} />
      <span className="row-main">{title}</span>
      <span className="muted">{count}</span>
      <ChevronRight size={16} className="row-chevron" />
    </button>
  );
  const max = view?.maxChanges;
  const spentToday = view ? upkeepSpendToday(view) : undefined;
  const upkeepEnabled = !!view && view.on && view.hostOn && view.upkeep !== false && view.upkeepHostOn !== false;
  const upkeepStatusLine = !view
    ? ""
    : view.upkeepHostOn === false
      ? "Off on this computer: Settings › Chat."
      : view.upkeepOnBattery && !view.upkeepRunning
        ? "Paused while on battery."
        : "Tidies memory and checks changes when the computer is quiet.";
  return (
    <section className="profile-card profile-manage" aria-label="Self-improvement">
      <p className="muted">
        {bot.name} learns from corrections and failures, and changes its own memory and instructions. Changes that don’t help are taken back.
      </p>
      {!view ? (
        error ? <p className="field-error" role="alert">{error}</p> : <LoadingGrid compact label="Loading" />
      ) : (
        <>
          {policy && !agent ? (
            policyView ? <p role="status">{recoveryMessage(policyView) ?? LEARNING_COPY.agentUnavailable}</p> : !error && <LoadingGrid compact label="Loading" />
          ) : <div className="switch-row compact">
            <label htmlFor={id + "-on"}>
              <strong>Learn from chats</strong>
              <small>{!view.hostOn ? "Off on this computer: Settings › Chat." : view.running ? "Reviewing now." : view.lastRetro ? "Last review " + new Date(view.lastRetro.at).toLocaleString() + "." : "No review yet."}</small>
            </label>
            <Switch id={id + "-on"} aria-label="Learn from chats" checked={view.on} disabled={!view.hostOn || saving} onCheckedChange={(on) => void toggleLearning(on)} />
          </div>}
          {!policy && <div className="switch-row compact">
            <label htmlFor={id + "-feed"}>
              <strong>Tell me in Feed</strong>
              <small>One post when a review changes something, with how to undo it.</small>
            </label>
            <Switch id={id + "-feed"} aria-label="Tell me in Feed" checked={view.report} disabled={!view.on || !view.hostOn} onCheckedChange={(report) => set({ report })} />
          </div>}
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
                    <strong>Running now</strong>
                    <small>{view.upkeepActivePass?.startedAt ? "Started " + new Date(view.upkeepActivePass.startedAt).toLocaleTimeString() : "In progress"}</small>
                  </label>
                  <button type="button" className="textbutton danger learning-inline-btn" disabled={stopping} onClick={() => void stopUpkeep()}>
                    <Square size={12} /> {stopping ? "Stopping…" : "Stop"}
                  </button>
                </div>
              )}
              {spentToday !== undefined && (
                <div className="switch-row compact">
                  <label>
                    <strong>{UPKEEP_SPEND_TITLE}</strong>
                    <small>{UPKEEP_SPEND_NOTE}</small>
                  </label>
                  <span className="muted">{spentToday}</span>
                </div>
              )}
            </>
          )}
          {rows.length ? <div className="group">{rows.map(drawRow)}</div> : <p className="muted">Nothing learned yet.</p>}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <More>
            <div>
              {max !== undefined && (
                <div className="switch-row compact">
                  <label>
                    <strong>Changes per review</strong>
                    <small>{FROM[view.maxChangesFrom ?? "default"]}</small>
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
                {moreRows.map(drawRow)}
                <button type="button" className="group-row danger" disabled={!rows.some((row) => row.key !== "repairs")} onClick={() => void reset()}>
                  <span className="row-main">Reset…</span>
                </button>
              </div>
            </div>
          </More>
        </>
      )}
      {detail && view && (
        <LearningDetail
          title={TITLES[detail]}
          view={view}
          detail={detail}
          error={error}
          busyId={busyId}
          busySkill={busySkill}
          upkeepEnabled={upkeepEnabled}
          togglePass={(passId, enabled) => set({ passes: { [passId]: enabled } })}
          keepSkill={keepSkill}
          retireSkill={(s) => void retireSkill(s)}
          restoreSkill={restoreSkill}
          forget={(s) => void forget(s)}
          openChat={openChat}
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
  error,
  busyId,
  busySkill,
  upkeepEnabled,
  togglePass,
  keepSkill,
  retireSkill,
  restoreSkill,
  forget,
  openChat,
  undoRun,
  close,
}: {
  title: string;
  view: Learning;
  detail: Detail;
  error?: string;
  busyId?: string;
  busySkill?: string;
  upkeepEnabled: boolean;
  togglePass: (passId: string, enabled: boolean) => void;
  keepSkill: (skill: LearnedSkill) => void;
  retireSkill: (skill: LearnedSkill) => void;
  restoreSkill: (skill: LearnedSkill) => void;
  forget: (skill: LearnedSkill) => void;
  openChat?: (chatId: string, messageIndex?: number) => void;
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
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <ul className="learning-list">
        {detail === "passes"
          ? (view.upkeepPasses ?? []).map((p) => (
              <li key={p.id}>
                <div className="switch-row compact">
                  <label>
                    <strong>{p.id}</strong>
                    <small>{p.cadence}{p.lastRun ? " · Last " + new Date(p.lastRun).toLocaleString() : ""}</small>
                  </label>
                  <Switch
                    aria-label={"Upkeep pass " + p.id}
                    checked={p.enabled}
                    disabled={!upkeepEnabled}
                    onCheckedChange={(enabled) => togglePass(p.id, enabled)}
                  />
                </div>
              </li>
            ))
          : detail === "repairs"
          ? (view.repairs ?? view.openRepairs ?? []).map((r) => (
              <li key={r.id}>
                <strong>{r.label}</strong>
                {r.changed && <p>{r.changed}</p>}
                <small className="muted">{repairMeta(r)}</small>
              </li>
            ))
          : detail === "upkeep"
          ? (view.upkeepRuns ?? []).map((r) => (
              <li key={r.promoteId || r.runId + r.at}>
                <strong>
                  {new Date(r.at).toLocaleString()}
                  <span className="muted"> · {UPKEEP_STATUS[r.status] ?? r.status}</span>
                  {r.cost > 0 && <span className="muted"> · {fmtUsd(r.cost)}</span>}
                  {r.recovered && <span className="muted"> · Recovered</span>}
                </strong>
                <p>{runSummary(r)}</p>
                {r.changes?.length > 1 && (
                  <small className="muted">{r.changes.map((c) => `${c.target}: ${c.summary || c.op}`).join(" · ")}</small>
                )}
                <small className="muted">{[r.passId, r.model].filter(Boolean).join(" · ")}</small>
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
          ? (view.learnedSkills ?? []).map((s) => {
              const status = s.measure?.status;
              const isRetired = status === "retired";
              const isBusy = busySkill === s.name;
              const nextReviewText = fmtDate(s.nextReview);
              const links = s.evidenceLinks ?? [];
              return (
                <li key={s.name} className={isRetired ? "learning-skill-retired" : undefined}>
                  <div className="learning-skill-head">
                    <strong>{s.name}</strong>
                    <span className={"learning-skill-status" + (status ? " status-" + status : "")}>{skillStatus(s)}</span>
                  </div>
                  <p className="muted">{s.description}</p>
                  {isRetired && <small className="muted">Not loaded in sessions</small>}
                  {open === s.name && <div className="learning-skill-meta">
                    {s.trend && <small className="muted">Trend: {s.trend.summary}</small>}
                    {!isRetired && nextReviewText && <small className="muted">Next review: {nextReviewText}</small>}
                    {s.measure?.proxy && <small className="muted">Measured by: {s.measure.proxy}</small>}
                    {s.measure?.successCriterion && <small className="muted">Works when: {s.measure.successCriterion}</small>}
                    {s.measure?.rationale && <small className="muted">Note: {s.measure.rationale}</small>}
                  </div>}
                  {open === s.name && links.length > 0 && (
                    <div className="learning-evidence-row" aria-label="Learned from">
                      <small className="muted">Learned from:</small>
                      {links.map((ev, idx) =>
                        ev.type === "chat" && ev.available && openChat ? (
                          <button
                            key={ev.chatId + ":" + ev.message + ":" + idx}
                            type="button"
                            className="textbutton learning-evidence-link"
                            onClick={() => {
                              close();
                              openChat(ev.chatId, ev.message);
                            }}
                          >
                            {ev.chatTitle || "Chat"}
                            {ev.messageTime ? " (" + new Date(ev.messageTime).toLocaleDateString() + ")" : ""}
                          </button>
                        ) : (
                          <span key={idx} className="learning-evidence-muted">
                            {ev.type === "chat"
                              ? ev.available
                                ? (ev.chatTitle || "Chat") + (ev.messageTime ? " (" + new Date(ev.messageTime).toLocaleDateString() + ")" : "")
                                : (ev.chatTitle ? ev.chatTitle + ": " : "") + (ev.status || "no longer in the chat")
                              : ev.label}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                  {open === s.name && <pre className="memory-peek">{s.instructions}</pre>}
                  <span className="learning-actions">
                    <button type="button" className="textbutton" onClick={() => setOpen(open === s.name ? undefined : s.name)}>
                      {open === s.name ? "Hide details" : "Details"}
                    </button>
                    {isRetired ? (
                      <>
                        <button type="button" className="textbutton" disabled={isBusy} onClick={() => restoreSkill(s)}>
                          Restore
                        </button>
                        <button type="button" className="textbutton" disabled={isBusy} onClick={() => keepSkill(s)}>
                          Keep
                        </button>
                      </>
                    ) : (
                      <>
                        {status !== "kept" && (
                          <button type="button" className="textbutton" disabled={isBusy} onClick={() => keepSkill(s)}>
                            Keep
                          </button>
                        )}
                        <button type="button" className="textbutton danger" disabled={isBusy} onClick={() => retireSkill(s)}>
                          Retire…
                        </button>
                      </>
                    )}
                    <button type="button" className="textbutton danger" disabled={isBusy} onClick={() => forget(s)}>
                      Remove…
                    </button>
                  </span>
                </li>
              );
            })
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

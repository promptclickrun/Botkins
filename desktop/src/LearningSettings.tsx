// Settings › Chat › Learning ("learning-policy-v1", desktop/desktop/learning-policy.mjs): two independent switches,
// Learn as you go and Show learning updates (off by default), and the on-demand history with plain reasons,
// expandable details (evidence, before and after, usage) and Undo behind a confirm. Undo takes back only what
// was learned and refuses when that was edited since (desktop/hill-climber.mjs undoChange).
// The phone has the same group in the same words (mobile/src/features/settings/Learning.tsx).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, LoaderCircle, RotateCcw } from "lucide-react";
import { useAsk } from "./Pages";
import { Group, SwitchRow, errorText } from "./SettingsRows";
import { sendIntent } from "./LearningSetup";
import { historyRows, LEARNING_COPY, type HistoryRow, type Intent, policyAvailable, type PolicyView, switchIntent } from "./shared/learningConsent";
import type { Bot, BotLearning } from "./types";
import "./learning.css";

const api = window.botkins;

export function LearningSettings({ bots, fallback, rest }: {
  bots: Bot[];
  /** What shows when the computer has no learning policy (or it isn't in force there yet). */
  fallback: ReactNode;
  /** The rest of self-improvement (reviews and upkeep), given whether learning is on. */
  rest: (on: boolean) => ReactNode;
}) {
  const [view, setView] = useState<PolicyView | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"learn" | "showUpdates" | null>(null);
  // One request id per change: a retry after a lost reply resends it and the computer applies it once.
  const pending = useRef(new Map<string, Intent>());
  useEffect(() => {
    let live = true;
    api.learningPolicy().then((v) => live && setView(v as PolicyView)).catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);
  if (failed || (view && !policyAvailable(view))) return <>{fallback}</>;
  if (!policyAvailable(view)) return null;
  const flip = async (key: "learn" | "showUpdates", value: boolean) => {
    const existing = pending.current.get(key);
    const intent = existing && existing.change[key] === value ? existing : switchIntent(key, value, view);
    pending.current.set(key, intent);
    setBusy(key);
    setMessage("");
    try {
      setMessage((await sendIntent(intent, setView)) ?? "");
      pending.current.delete(key);
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <Group title={LEARNING_COPY.settingsTitle} footer={message ? <span role="status">{message}</span> : undefined}>
        <SwitchRow label={LEARNING_COPY.learn} help={LEARNING_COPY.learnHelp} checked={view.on} disabled={busy !== null} onChange={(on) => void flip("learn", on)} />
        <SwitchRow label={LEARNING_COPY.updates} help={LEARNING_COPY.updatesHelp} checked={view.showUpdates} disabled={busy !== null} onChange={(on) => void flip("showUpdates", on)} />
        <LearningHistory bots={bots} />
      </Group>
      {rest(view.on)}
    </>
  );
}

/** The history, loaded when opened: each change with its reason, details and Undo. */
export function LearningHistory({ bots }: { bots: Bot[] }) {
  const [open, setOpen] = useState(false);
  const [views, setViews] = useState<Record<string, BotLearning>>();
  const [problem, setProblem] = useState("");
  const [undoing, setUndoing] = useState<string | null>(null);
  const dialogs = useAsk();
  const owned = bots.filter((b) => !b.hostMember);
  const load = async () => {
    setProblem("");
    const entries = await Promise.all(owned.map(async (b) => [b.id, await api.botLearning(b.id).catch(() => null)] as const));
    setViews(Object.fromEntries(entries.filter((e): e is readonly [string, BotLearning] => !!e[1])));
  };
  useEffect(() => {
    if (open && !views) void load();
  }, [open]);
  const rows = views ? historyRows(owned.filter((b) => views[b.id]).map((b) => ({ id: b.id, name: b.name, history: views[b.id].history, proposals: views[b.id].proposals }))) : [];
  const undo = async (row: HistoryRow) => {
    const yes = await dialogs.ask({ title: "Undo “" + row.title.slice(0, 80) + "”?", body: LEARNING_COPY.undoConfirm, confirm: LEARNING_COPY.undo });
    if (!yes || !row.undo) return;
    setUndoing(row.key);
    setProblem("");
    try {
      const next = await api.setBotLearning(row.botId, { undo: row.undo });
      setViews((v) => ({ ...v, [row.botId]: next }));
    } catch (e) {
      setProblem(errorText(e));
      // What changed since shows as it is now.
      await load().catch(() => {});
    } finally {
      setUndoing(null);
    }
  };
  return (
    <div className="learning-history">
      <button type="button" className="learning-history-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} aria-hidden="true" className={open ? "open" : undefined} />
        <span>
          <strong>{LEARNING_COPY.history}</strong>
          <small>{LEARNING_COPY.historyHelp}</small>
        </span>
      </button>
      {open && (
        <div className="learning-history-body">
          {problem && <p role="alert" className="learning-history-problem">{problem}</p>}
          {!views ? (
            <p role="status" className="learning-history-empty"><LoaderCircle size={14} className="spin" /> Loading…</p>
          ) : !rows.length ? (
            <p className="learning-history-empty">{LEARNING_COPY.historyEmpty}</p>
          ) : (
            <ol className="learning-history-list">
              {rows.map((row) => (
                <li key={row.key}>
                  <div className="learning-history-head">
                    <div>
                      <strong>{row.title}</strong>
                      <small>{[row.botName, new Date(row.at).toLocaleString(), row.status].join(" · ")}</small>
                    </div>
                    {row.undo && (
                      <button type="button" className="set-button" disabled={undoing !== null} onClick={() => void undo(row)}>
                        {undoing === row.key ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} aria-hidden="true" />}
                        {LEARNING_COPY.undo}
                      </button>
                    )}
                  </div>
                  {row.reason && <p>{row.reason}</p>}
                  {(row.details.length > 0 || row.undoNote) && (
                    <details>
                      <summary>Details</summary>
                      <dl>
                        {row.details.map((d) => (
                          <div key={d.label}>
                            <dt>{d.label}</dt>
                            <dd>{d.value}</dd>
                          </div>
                        ))}
                        {row.undoNote && (
                          <div>
                            <dt>Undo</dt>
                            <dd>{row.undoNote}</dd>
                          </div>
                        )}
                      </dl>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {dialogs.node}
    </div>
  );
}

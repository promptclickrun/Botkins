// Settings › Chat › Learning ("learning-policy-v1", desktop/desktop/learning-policy.mjs): two independent switches,
// Learn as you go and Show learning updates (off by default), and the on-demand history with plain reasons,
// expandable details (evidence, before and after, usage) and Undo behind a confirm. Undo takes back only what
// was learned and refuses when that was edited since (desktop/hill-climber.mjs undoChange).
// The phone has the same group in the same words (mobile/src/features/settings/Learning.tsx).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, LoaderCircle, RotateCcw } from "lucide-react";
import { useAsk } from "./Pages";
import { Group, SwitchRow, errorText } from "./SettingsRows";
import { sendTo } from "./LearningSetup";
import { historyRows, LEARNING_COPY, type HistoryRow, type Intent, policyAvailable, type PolicyView, recoveryMessage, sendIntent, switchIntent } from "./shared/learningConsent";
import type { Bot, BotLearning } from "./types";
import "./learning.css";

const api = window.botkins;

export function LearningSettings({ bots, fallback, rest, host = "local", marker }: {
  bots: Bot[];
  /** What shows when the computer has no learning policy (or it isn't in force there yet). */
  fallback: ReactNode;
  /** What follows on the page, given whether learning is on, or null while that isn't known. */
  rest: (on: boolean | null) => ReactNode;
  /** The computer Settings is for: the learning calls reach it and no other (desktop/unified-hosts.mjs). */
  host?: string;
  /** Its owner-only learning marker (settings.learningRevision): another device's change reads the view again. */
  marker?: number;
}) {
  // Each computer gets its own state: nothing from another computer shows or is sent here.
  return <HostLearning key={host} host={host} marker={marker} bots={bots} fallback={fallback} rest={rest} />;
}

function HostLearning({ bots, fallback, rest, host, marker }: { bots: Bot[]; fallback: ReactNode; rest: (on: boolean | null) => ReactNode; host: string; marker?: number }) {
  const [view, setView] = useState<PolicyView | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"learn" | "showUpdates" | null>(null);
  // One request id per change: a retry after a lost reply resends it and the computer applies it once.
  const pending = useRef(new Map<string, Intent>());
  const live = useRef(true);
  useEffect(() => () => void (live.current = false), []);
  // A slower read never replaces a newer view (a write's reply can come first).
  const take = (next: PolicyView) => live.current && setView((held) => (held && policyAvailable(held) && policyAvailable(next) && next.revision < held.revision ? held : next));
  useEffect(() => {
    api.learningPolicy().then((v) => take(v as PolicyView)).catch(() => live.current && setFailed(true));
  }, [marker]);
  // A record held for recovery shows why, never the earlier switches (which would not be what the computer uses).
  const held = recoveryMessage(view);
  if (held) return <><Group title={LEARNING_COPY.settingsTitle}><p role="status" className="learning-held">{held}</p></Group>{rest(null)}</>;
  if (failed || (view && !policyAvailable(view))) return <>{fallback}</>;
  if (!policyAvailable(view)) return <>{null}{rest(null)}</>;
  const flip = async (key: "learn" | "showUpdates", value: boolean) => {
    const existing = pending.current.get(key);
    const intent = existing && existing.change[key] === value ? existing : switchIntent(key, value, view);
    pending.current.set(key, intent);
    setBusy(key);
    setMessage("");
    try {
      // Bound to this computer: after Settings moved (this view unmounts), nothing more is sent anywhere.
      const out = await sendIntent(intent, sendTo(host), () => live.current);
      if (out.status === "cancelled" || !live.current) return;
      take(out.result.view);
      setMessage(out.message ?? "");
      pending.current.delete(key);
    } catch (e) {
      if (live.current) setMessage(errorText(e));
    } finally {
      if (live.current) setBusy(null);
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
  const [failed, setFailed] = useState(0);
  const [undoing, setUndoing] = useState<string | null>(null);
  const dialogs = useAsk();
  const live = useRef(true);
  useEffect(() => () => void (live.current = false), []);
  const owned = bots.filter((b) => !b.hostMember);
  const load = async () => {
    setProblem("");
    const entries = await Promise.all(owned.map(async (b) => [b.id, await api.botLearning(b.id).catch(() => null)] as const));
    if (!live.current) return;
    setFailed(entries.filter((e) => !e[1]).length);
    setViews(Object.fromEntries(entries.filter((e): e is readonly [string, BotLearning] => !!e[1])));
  };
  useEffect(() => {
    if (open && !views) void load();
  }, [open]);
  const rows = views ? historyRows(owned.filter((b) => views[b.id]).map((b) => ({ id: b.id, name: b.name, history: views[b.id].history, proposals: views[b.id].proposals, repairs: views[b.id].repairs }))) : [];
  const allFailed = !!views && failed > 0 && Object.keys(views).length === 0;
  const undo = async (row: HistoryRow) => {
    const yes = await dialogs.ask({ title: "Undo “" + row.title.slice(0, 80) + "”?", body: LEARNING_COPY.undoConfirm, confirm: LEARNING_COPY.undo });
    if (!yes || !row.undo) return;
    setUndoing(row.key);
    setProblem("");
    try {
      const next = await api.setBotLearning(row.botId, { undo: row.undo });
      if (live.current) setViews((v) => ({ ...v, [row.botId]: next }));
    } catch (e) {
      if (!live.current) return;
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
          {failed > 0 && (
            <p role="alert" className="learning-history-problem">
              {LEARNING_COPY.historyFailed}{" "}
              <button type="button" className="set-link" onClick={() => { setViews(undefined); void load(); }}>Try again</button>
            </p>
          )}
          {!views ? (
            <p role="status" className="learning-history-empty"><LoaderCircle size={14} className="spin" /> Loading…</p>
          ) : allFailed ? null : !rows.length ? (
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

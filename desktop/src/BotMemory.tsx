import { useCallback, useEffect, useState } from "react";
import type { Bot, MemoryExplainEntry, MemoryHistoryEntry, State } from "./types";
import { useAsk } from "./Pages";
import { Row, errorText } from "./SettingsRows";
import { stopCancel } from "./SkillsSettings";
import BotMemoryImport from "./BotMemoryImport";
import { MEMORY_IMPORT_CAPABILITY } from "./shared/memoryImport";
import "./integrations.css";

const api = window.botkins;
/** Characters a bot's memory may hold (desktop/memory.mjs MEMORY_MAX). */
export const MEMORY_LIMIT = 24000;

const KIND_LABELS: Record<string, string> = {
  all: "All kinds",
  world: "World",
  experience: "Experience",
  opinion: "Opinion",
  rule: "Rule",
  reflection: "Reflection",
  episode: "Daily log",
  person: "People",
};

const STATUS_LABELS: Record<string, string> = { superseded: "Replaced", forgotten: "Forgotten", erased: "Erased" };

function formatSource(source: MemoryHistoryEntry["source"] | undefined): string {
  if (!source) return "Unknown source";
  if (source.type === "chat") {
    const title = source.chatTitle ? `"${source.chatTitle}"` : "chat";
    return source.status === "missing" ? `Chat ${title} (message removed)` : `Chat ${title}`;
  }
  return source.note || source.type;
}

function formatWhen(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return "";
  }
}

/** Edit bot › Memory: what the bot reads in each chat (MEMORY.md), everything it remembered (search, details, forget, undo, erase), and Import. */
export default function BotMemory({ bot, state }: { bot: Bot; state?: State }) {
  const targetRemote = state?.remote?.using ?? (state?.remote?.unified && bot.hostId && bot.hostId !== "local" ? state.remote.hosts?.find((h) => h.id === bot.hostId) : undefined);
  const hasContinuity = !targetRemote || !!targetRemote.capabilities?.includes("continuity-v1");
  const hasMemoryImport = !targetRemote || !!targetRemote.capabilities?.includes(MEMORY_IMPORT_CAPABILITY);
  const [tab, setTab] = useState<"current" | "history" | "import">("current");
  const [saved, setSaved] = useState<string>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  // History view state (loaded on demand one tap deeper).
  const [history, setHistory] = useState<MemoryHistoryEntry[]>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [explainById, setExplainById] = useState<Record<string, MemoryExplainEntry | "failed" | null>>({});
  const [explainingId, setExplainingId] = useState<string | null>(null);
  const [shareOverride, setShareOverride] = useState<"default" | "on" | "off">(bot.continuityShare ?? "default");
  const dialogs = useAsk();

  /** `shown` is the text on screen when a view opens: words typed while it reads again stay. */
  const loadCurrent = useCallback(async (shown?: string) => {
    setError("");
    try {
      const value = await api.botMemory(bot.id);
      setSaved(value);
      setText((now) => (shown !== undefined && now !== shown ? now : value));
    } catch (e) {
      setError(errorText(e));
    }
  }, [bot.id]);

  const loadHistory = useCallback(async () => {
    if (!hasContinuity) return;
    setHistoryLoading(true);
    setError("");
    try {
      const res = await api.botMemoryHistory(bot.id, {
        query: query.trim() || undefined,
        kind: kind === "all" ? undefined : kind,
        includeDaily: true,
        includeForgotten: true,
        includeSuperseded,
        limit: 150,
      });
      setHistory(res.entries ?? []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setHistoryLoading(false);
    }
  }, [bot.id, hasContinuity, includeSuperseded, kind, query]);

  useEffect(() => {
    setSaved(undefined);
    setHistory(undefined);
    setExplainById({});
    setNote("");
    setTab("current");
    setShareOverride(bot.continuityShare ?? "default");
    void loadCurrent();
  }, [bot.id, loadCurrent]);

  useEffect(() => {
    setShareOverride(bot.continuityShare ?? "default");
  }, [bot.continuityShare]);

  useEffect(() => {
    if (tab !== "history" || !hasContinuity) return;
    const handle = window.setTimeout(() => {
      void loadHistory();
    }, query.trim() ? 180 : 0);
    return () => window.clearTimeout(handle);
  }, [tab, hasContinuity, loadHistory, query]);

  async function write(value: string, done: string) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.setBotMemory(bot.id, value);
      await loadCurrent();
      setNote(done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    const ok = await dialogs.ask({
      title: "Clear " + bot.name + "'s memory?",
      body: bot.name + " forgets everything saved here. Chats are kept.",
      confirm: "Clear memory",
      danger: true,
    });
    if (ok) await write("", "Memory cleared.");
  }

  async function toggleExplain(entryId: string) {
    if (explainById[entryId] !== undefined) {
      setExplainById((prev) => {
        const next = { ...prev };
        delete next[entryId];
        return next;
      });
      return;
    }
    setExplainingId(entryId);
    setError("");
    try {
      const res = await api.botMemoryExplain(bot.id, { id: entryId });
      setExplainById((prev) => ({ ...prev, [entryId]: res.entries?.[0] ?? null }));
    } catch (e) {
      setError(errorText(e));
      // A failed read still opens, so Erase stays reachable.
      setExplainById((prev) => ({ ...prev, [entryId]: "failed" }));
    } finally {
      setExplainingId(null);
    }
  }

  async function forgetEntry(entry: MemoryHistoryEntry) {
    const ok = await dialogs.ask({
      title: "Forget this memory?",
      body: `Remove "${entry.text.slice(0, 140)}" from ${bot.name}'s chats and search. You can undo this for 30 days.`,
      confirm: "Forget",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.botMemoryForget(bot.id, entry.id);
      await Promise.all([loadCurrent(), loadHistory()]);
      setNote("Memory forgotten. You can undo it for 30 days.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function undoForget(entry: MemoryHistoryEntry) {
    const ok = await dialogs.ask({
      title: "Restore this memory?",
      body: `Put "${entry.text.slice(0, 140)}" back into ${bot.name}'s memory.`,
      confirm: "Restore",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.botMemoryUndoForget(bot.id, entry.id);
      await Promise.all([loadCurrent(), loadHistory()]);
      setNote("Memory restored.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function eraseEntry(entry: MemoryHistoryEntry) {
    const ok = await dialogs.ask({
      title: "Erase permanently?",
      body: `Removes "${entry.text.slice(0, 140)}" from memory, daily logs, MEMORY.md and undo copies for good. Chats with bots that could see it restart, and it isn't learned again.`,
      confirm: "Erase permanently",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.botMemoryErase(bot.id, entry.id);
      setExplainById((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      await Promise.all([loadCurrent(), loadHistory()]);
      setNote("Memory permanently erased.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function changeShare(nextVal: "default" | "on" | "off") {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const res = await api.setBotContinuityShare(bot.id, nextVal === "default" ? null : nextVal);
      setShareOverride(res.continuityShare ?? "default");
      await loadHistory();
      setNote("Memory sharing updated.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const dirty = saved !== undefined && text !== saved;
  const over = text.length > MEMORY_LIMIT;

  // Each view reads again as it opens, so what the bot just remembered is there. Unsaved words stay.
  const show = (next: typeof tab) => {
    setNote("");
    setTab(next);
    if (next === "current" && !dirty) void loadCurrent(text);
  };
  const views = [["current", "Current"], ...(hasContinuity ? [["history", "History"]] : []), ["import", "Import"]] as [typeof tab, string][];

  return (
    <section className="set-group int-memory" {...stopCancel}>
      {(hasContinuity || hasMemoryImport) && (
        <div className="segmented" role="tablist" aria-label="Memory views">
          {views.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => tab !== id && show(id)}>
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === "current" ? (
        <>
          <div className="set-card">
            <div className="set-row stacked">
              <label className="visually-hidden" htmlFor="bot-memory">
                {bot.name}'s memory
              </label>
              <textarea
                id="bot-memory"
                className="int-mono-area"
                rows={13}
                spellCheck={false}
                disabled={saved === undefined}
                aria-describedby="bot-memory-count"
                placeholder={saved === undefined ? "Loading…" : "Nothing saved yet. Add facts " + bot.name + " should always know, one per line."}
                value={text}
                onChange={(e) => {
                  setNote("");
                  setText(e.target.value);
                }}
              />
            </div>
            <div className="set-actions">
              <span className={"set-wait int-count-note" + (over ? " over" : "")} id="bot-memory-count" role={note ? "status" : undefined}>
                {note || [text.length >= MEMORY_LIMIT * 0.8 && text.length.toLocaleString() + " of " + MEMORY_LIMIT.toLocaleString() + " characters", dirty && "Not saved"].filter(Boolean).join(" · ") || bot.name + " reads this in every chat that only you are in."}
              </span>
              {saved && (
                <button type="button" className="set-button danger" disabled={busy} onClick={() => void clear()}>
                  Clear memory…
                </button>
              )}
              {dirty && !busy && (
                <button type="button" className="set-button" onClick={() => setText(saved ?? "")}>
                  Discard
                </button>
              )}
              {dirty && (
                <button type="button" className="set-button primary" disabled={busy || over} onClick={() => void write(text, "Memory saved.")}>
                  {busy ? "Saving…" : "Save"}
                </button>
              )}
            </div>
          </div>
        </>
      ) : tab === "import" ? (
        <BotMemoryImport
          bot={bot}
          supported={hasMemoryImport}
          hostName={targetRemote?.name}
          onImported={() => {
            void loadCurrent();
            void loadHistory();
          }}
        />
      ) : (
        <>
          <div className="set-card">
            <div className="set-row int-mem-toolbar">
              <input
                type="search"
                className="int-mem-search"
                aria-label="Search memory"
                placeholder="Search memory"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select aria-label="Filter by kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                {Object.entries(KIND_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
              <label className="int-mem-check">
                <input type="checkbox" checked={includeSuperseded} onChange={(e) => setIncludeSuperseded(e.target.checked)} />
                Show replaced
              </label>
            </div>
            {historyLoading && history === undefined ? (
              <div className="set-row">
                <span className="set-wait">Loading…</span>
              </div>
            ) : history === undefined ? null : !history.length ? (
              <div className="set-row">
                <span className="set-wait">{query.trim() || kind !== "all" ? "Nothing matches." : "Nothing remembered yet."}</span>
              </div>
            ) : (
              <ul className="int-mem-list">
                {history.map((entry) => {
                  const detail = explainById[entry.id];
                  const expanded = detail !== undefined;
                  return (
                    <li key={entry.id} className={"int-mem-item" + (entry.status !== "live" ? " muted" : "")}>
                      <div className="int-mem-text">{entry.text}</div>
                      <div className="int-mem-meta">
                        {entry.sensitivity === "sensitive" && <span className="int-mem-tag">Sensitive</span>}
                        {entry.status !== "live" && <span className="int-mem-tag">{STATUS_LABELS[entry.status] ?? entry.status}</span>}
                        <span>{[KIND_LABELS[entry.kind] ?? entry.kind, formatSource(entry.source).replace(/\.$/, ""), formatWhen(entry.updatedAt || entry.createdAt)].filter(Boolean).join(" · ")}</span>
                      </div>
                      <div className="int-mem-actions">
                        <button type="button" className="set-link" disabled={explainingId === entry.id} onClick={() => void toggleExplain(entry.id)}>
                          {explainingId === entry.id ? "Loading…" : expanded ? "Hide details" : "Details"}
                        </button>
                        {entry.store === "bank" && entry.status === "live" && (
                          <button type="button" className="set-link" disabled={busy} onClick={() => void forgetEntry(entry)}>
                            Forget…
                          </button>
                        )}
                        {entry.status === "forgotten" && entry.canUndo && (
                          <button type="button" className="set-link" disabled={busy} onClick={() => void undoForget(entry)}>
                            Undo…
                          </button>
                        )}
                        {expanded && entry.status !== "erased" && (
                          <button type="button" className="set-link danger-link" disabled={busy} onClick={() => void eraseEntry(entry)}>
                            Erase…
                          </button>
                        )}
                      </div>
                      {expanded && (
                        <div className="int-mem-explain">
                          {detail === "failed" ? (
                            <p>Details didn't load.</p>
                          ) : !detail ? (
                            <p>Details are not available for this entry.</p>
                          ) : (
                            <>
                              <p>
                                <strong>Source:</strong> {formatSource(detail.source)}
                                {detail.source.excerpt ? `: "${detail.source.excerpt}"` : ""}
                              </p>
                              <p>
                                <strong>Entry ID:</strong> <code>{detail.id}</code> · Confidence {Math.round((detail.confidence ?? 0) * 100)}%{entry.day ? " · " + entry.day : ""}
                              </p>
                              {detail.chain.length > 1 && (
                                <div className="int-mem-chain">
                                  <strong>Earlier versions ({detail.chain.length}):</strong>
                                  <ol>
                                    {detail.chain.map((step) => (
                                      <li key={step.id}>
                                        <span>{step.text}</span>
                                        <small>
                                          {" "}
                                          ({formatSource(step.source)}, {formatWhen(step.createdAt)})
                                        </small>
                                      </li>
                                    ))}
                                  </ol>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {note && (
              <div className="set-actions">
                <span className="set-wait" role="status">
                  {note}
                </span>
              </div>
            )}
          </div>
          {!!history?.length && <p className="set-foot">Forget can be undone for 30 days. Erase, under Details, can’t be undone.</p>}
          <div className="set-card">
            <Row label="Share with other bots">
              {(id) => (
                <select id={id} disabled={busy} value={shareOverride} onChange={(e) => void changeShare(e.target.value as "default" | "on" | "off")}>
                  <option value="default">Same as Settings</option>
                  <option value="on">Share, except sensitive</option>
                  <option value="off">This bot only</option>
                </select>
              )}
            </Row>
          </div>
        </>
      )}

      {error && (
        <p className="set-status error-text" role="alert">
          {error}{" "}
          {(tab === "current" ? saved : tab === "history" ? history : true) === undefined && (
            <button type="button" className="set-link" onClick={() => void (tab === "current" ? loadCurrent() : loadHistory())}>
              Try again
            </button>
          )}
        </p>
      )}
      {dialogs.node}
    </section>
  );
}


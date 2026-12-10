import { useCallback, useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import type { Bot, MemoryExplainEntry, MemoryHistoryEntry, State } from "./types";
import { useAsk } from "./Pages";
import { errorText } from "./SettingsRows";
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

/** Bots & capabilities › Memory: the bot's hot MEMORY.md plus tiered History (search, explain, forget, undo, erase). */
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
  const [explainById, setExplainById] = useState<Record<string, MemoryExplainEntry | null>>({});
  const [explainingId, setExplainingId] = useState<string | null>(null);
  const [shareOverride, setShareOverride] = useState<"default" | "on" | "off">(bot.continuityShare ?? "default");
  const dialogs = useAsk();

  const loadCurrent = useCallback(async () => {
    setError("");
    try {
      const value = await api.botMemory(bot.id);
      setSaved(value);
      setText(value);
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
      body: `Put "${entry.text.slice(0, 140)}" back into ${bot.name}'s bank.`,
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
      body: `Permanently scrub "${entry.text.slice(0, 140)}" from bank, daily logs, MEMORY.md, and undo copies. Open sessions for bots that could see it will restart, and background upkeep will not re-learn it.`,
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

  return (
    <section className="set-group int-memory" {...stopCancel}>
      <div className="int-grouphead">
        <h3>Memory</h3>
        <span>
          {(hasContinuity || hasMemoryImport) && (
            <span className="int-mem-tabs" role="tablist" aria-label="Memory views">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "current"}
                className={"set-button" + (tab === "current" ? " primary" : "")}
                onClick={() => setTab("current")}
              >
                Current
              </button>
              {hasContinuity && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "history"}
                  className={"set-button" + (tab === "history" ? " primary" : "")}
                  onClick={() => setTab("history")}
                >
                  History
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={tab === "import"}
                className={"set-button" + (tab === "import" ? " primary" : "")}
                onClick={() => setTab("import")}
              >
                Import
              </button>
            </span>
          )}
          {tab === "current" && !dirty && (
            <button type="button" className="set-link int-refresh" disabled={busy || saved === undefined} onClick={() => void loadCurrent().then(() => setNote(""))}>
              <RotateCw size={12} aria-hidden="true" />
              Refresh
            </button>
          )}
          {tab === "history" && (
            <button type="button" className="set-link int-refresh" disabled={busy || historyLoading} onClick={() => void loadHistory().then(() => setNote(""))}>
              <RotateCw size={12} aria-hidden="true" />
              Refresh
            </button>
          )}
        </span>
      </div>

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
                aria-describedby="bot-memory-help bot-memory-count"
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
                {note || text.length.toLocaleString() + " of " + MEMORY_LIMIT.toLocaleString() + " characters" + (dirty ? " · Not saved" : "")}
              </span>
              <button type="button" className="set-button danger" disabled={busy || !saved} onClick={() => void clear()}>
                Clear memory…
              </button>
              {dirty && (
                <button type="button" className="set-button" disabled={busy} onClick={() => setText(saved ?? "")}>
                  Revert
                </button>
              )}
              <button type="button" className="set-button primary" disabled={busy || !dirty || over} onClick={() => void write(text, "Memory saved.")}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
          <p className="set-foot" id="bot-memory-help">
            {bot.name} loads these hot lines in every owner-only chat. {hasContinuity ? "Open History to search bank entries, daily logs, sources, and undo forgotten items." : "You can edit or remove them."}
          </p>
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
                aria-label="Search memory history"
                placeholder="Search bank and daily logs…"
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
                Replaced
              </label>
            </div>
            <div className="set-row">
              <label htmlFor="bot-memory-share">Share bank memories</label>
              <select
                id="bot-memory-share"
                disabled={busy}
                value={shareOverride}
                onChange={(e) => void changeShare(e.target.value as "default" | "on" | "off")}
              >
                <option value="default">Computer default</option>
                <option value="on">Share non-sensitive</option>
                <option value="off">This bot only</option>
              </select>
            </div>
            {historyLoading && history === undefined ? (
              <div className="set-row">
                <span className="set-wait">Loading history…</span>
              </div>
            ) : !history?.length ? (
              <div className="set-row">
                <span className="set-wait">No memory entries match right now.</span>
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
                        <span className="int-mem-tag">{KIND_LABELS[entry.kind] ?? entry.kind}</span>
                        <span className="int-mem-tag">{entry.store === "daily" ? (entry.day || "daily") : entry.store === "people" ? "people" : "bank"}</span>
                        <span className="int-mem-tag">{Math.round((entry.confidence ?? 0) * 100)}%</span>
                        {entry.sensitivity === "sensitive" && <span className="int-mem-tag">sensitive</span>}
                        {entry.status !== "live" && <span className="int-mem-tag">{entry.status}</span>}
                        <span>{formatSource(entry.source)}</span>
                        {formatWhen(entry.updatedAt || entry.createdAt) && <span>{formatWhen(entry.updatedAt || entry.createdAt)}</span>}
                      </div>
                      <div className="int-mem-actions">
                        <button type="button" className="set-link" disabled={explainingId === entry.id} onClick={() => void toggleExplain(entry.id)}>
                          {explainingId === entry.id ? "Loading…" : expanded ? "Hide details" : "Explain"}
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
                        {entry.status !== "erased" && (
                          <button type="button" className="set-link danger-link" disabled={busy} onClick={() => void eraseEntry(entry)}>
                            Erase…
                          </button>
                        )}
                      </div>
                      {expanded && (
                        <div className="int-mem-explain">
                          {!detail ? (
                            <p>Details are not available for this entry.</p>
                          ) : (
                            <>
                              <p>
                                <strong>Source:</strong> {formatSource(detail.source)}
                                {detail.source.excerpt ? `: "${detail.source.excerpt}"` : ""}
                              </p>
                              <p>
                                <strong>Entry ID:</strong> <code>{detail.id}</code> · Confidence {Math.round((detail.confidence ?? 0) * 100)}% · Status {detail.status}
                              </p>
                              {detail.chain.length > 1 && (
                                <div className="int-mem-chain">
                                  <strong>History chain ({detail.chain.length}):</strong>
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
          <p className="set-foot">
            Forget hides a bank entry right away and keeps an Undo copy for 30 days. Erase permanently scrubs bank entries, daily logs, and MEMORY.md and restarts affected sessions.
          </p>
        </>
      )}

      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {dialogs.node}
    </section>
  );
}


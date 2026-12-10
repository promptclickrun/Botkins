import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, FileArchive, Mail, Sparkles } from "lucide-react";
import type {
  Bot,
  MemoryImportConnectorsStatus,
  MemoryImportParseResult,
  PickedMemoryImportZip,
} from "./types";
import {
  MEMORY_IMPORT_MAX_SUMMARY_CHARS,
  SUMMARY_IMPORT_PROMPT,
  ZIP_PROVIDER_OPTIONS,
  countSelectedCandidates,
  defaultImportSelection,
  formatImportCandidateSource,
  formatImportFilterSummary,
  groupImportCandidates,
  importProviderLabel,
  keptCandidateIds,
  setImportGroupSelection,
  toggleImportCandidate,
  validateImportSummaryText,
  type MemoryImportZipProvider,
} from "./shared/memoryImport";
import { errorText } from "./SettingsRows";

const api = window.botkins;

type Props = {
  bot: Bot;
  supported: boolean;
  hostName?: string;
  onImported: () => void;
};

/** Bots & capabilities › Memory › Import: paste summary, upload export ZIP, or opt-in 30-day mail/calendar scan with review. */
export default function BotMemoryImport({ bot, supported, hostName, onImported }: Props) {
  const [summaryText, setSummaryText] = useState("");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [zipProvider, setZipProvider] = useState<MemoryImportZipProvider>("auto");
  const [pickedZip, setPickedZip] = useState<PickedMemoryImportZip | null>(null);
  const [connectors, setConnectors] = useState<MemoryImportConnectorsStatus | null>(null);
  const [connectorsLoading, setConnectorsLoading] = useState(false);

  const [phase, setPhase] = useState<"idle" | "working" | "review" | "saving">("idle");
  const [workingNote, setWorkingNote] = useState("");
  const [review, setReview] = useState<MemoryImportParseResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  // Track active unconfirmed session, in-flight operation, or staged upload so unmount/cancel cleans up cleanly.
  const activeSessionRef = useRef<{ botId: string; operationId?: string; importId?: string; uploadId?: string }>({ botId: bot.id });
  const mountedRef = useRef(true);
  const reqGenRef = useRef(0);

  const cancelActiveOnHost = useCallback(() => {
    reqGenRef.current += 1;
    const cur = activeSessionRef.current;
    activeSessionRef.current = { botId: bot.id };
    const ids = [cur.operationId, cur.importId, cur.uploadId].filter((v): v is string => !!v);
    for (const targetId of new Set(ids)) {
      void api.botMemoryImportCancel(cur.botId, targetId).catch(() => {});
    }
  }, [bot.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelActiveOnHost();
    };
  }, [cancelActiveOnHost]);

  // Reset ephemeral state whenever switching bots.
  useEffect(() => {
    cancelActiveOnHost();
    activeSessionRef.current = { botId: bot.id };
    setSummaryText("");
    setPickedZip(null);
    setReview(null);
    setSelected(new Set());
    setPhase("idle");
    setWorkingNote("");
    setNotice("");
    setError("");
    if (!supported) {
      setConnectors(null);
      return;
    }
    let alive = true;
    setConnectorsLoading(true);
    void api
      .botMemoryImportConnectors(bot.id)
      .then((res) => {
        if (alive) setConnectors(res);
      })
      .catch(() => {
        if (alive) setConnectors({ available: false, mail: [], calendar: [], blockedByBackgroundSync: [] });
      })
      .finally(() => {
        if (alive) setConnectorsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [bot.id, supported, cancelActiveOnHost]);

  const sections = useMemo(() => groupImportCandidates(review?.candidates ?? []), [review]);
  const keptCount = useMemo(
    () => countSelectedCandidates(selected, review?.candidates ?? []),
    [selected, review],
  );
  const filterNote = useMemo(() => formatImportFilterSummary(review?.stats), [review]);

  if (!supported) {
    return (
      <div className="set-card">
        <div className="set-row stacked">
          <p className="set-wait">
            Update {hostName || "the remote computer"} to import memories for {bot.name}.
          </p>
        </div>
      </div>
    );
  }

  async function copyPrompt() {
    try {
      await api.copyText(SUMMARY_IMPORT_PROMPT);
      setCopiedPrompt(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedPrompt(false);
      }, 2000);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function waitForOperation(
    targetBotId: string,
    operationId: string,
    initial: Awaited<ReturnType<typeof api.botMemoryImportParse>>,
    gen: number,
  ): Promise<MemoryImportParseResult | null> {
    if (!("pending" in initial)) return initial;
    let consecutiveErrors = 0;
    for (;;) {
      if (!mountedRef.current || reqGenRef.current !== gen) return null;
      await new Promise((r) => window.setTimeout(r, 800));
      if (!mountedRef.current || reqGenRef.current !== gen) return null;
      try {
        const st = await api.botMemoryImportStatus(targetBotId, operationId);
        consecutiveErrors = 0;
        if (st.status === "ready" && st.result) return st.result;
        if (st.status === "error") throw new Error(st.error || "Memory import failed.");
        if (st.status === "cancelled" || st.status === "missing") return null;
      } catch (e) {
        if (e instanceof Error && /Memory import failed|cancelled|expired/i.test(e.message)) throw e;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 12) throw e;
      }
    }
  }

  async function runSummaryExtract() {
    const problem = validateImportSummaryText(summaryText);
    if (problem) {
      setError(problem);
      return;
    }
    const gen = ++reqGenRef.current;
    const operationId = crypto.randomUUID();
    activeSessionRef.current = { botId: bot.id, operationId };
    setError("");
    setNotice("");
    setPhase("working");
    setWorkingNote("Extracting candidate memories from your summary…");
    try {
      const initial = await api.botMemoryImportParse(bot.id, {
        mode: "summary",
        text: summaryText,
        filename: "summary.md",
        operationId,
        background: true,
      });
      const res = await waitForOperation(bot.id, operationId, initial, gen);
      if (!res || !mountedRef.current || reqGenRef.current !== gen) {
        if (res) void api.botMemoryImportCancel(bot.id, res.importId).catch(() => {});
        return;
      }
      activeSessionRef.current = { botId: bot.id, importId: res.importId };
      setReview(res);
      setSelected(defaultImportSelection(res.candidates));
      setPhase("review");
      setWorkingNote("");
    } catch (e) {
      if (!mountedRef.current || reqGenRef.current !== gen) return;
      activeSessionRef.current = { botId: bot.id };
      setPhase("idle");
      setWorkingNote("");
      setError(errorText(e));
    }
  }

  async function chooseAndParseZip(overrideProvider?: MemoryImportZipProvider, existingZip?: PickedMemoryImportZip | null) {
    const gen = ++reqGenRef.current;
    setError("");
    setNotice("");
    const targetProvider = overrideProvider ?? zipProvider;
    let chosen = existingZip ?? null;
    if (!chosen) {
      setPhase("working");
      setWorkingNote("Choose a ChatGPT, Claude, or Gemini export ZIP (up to 100 MiB)…");
      try {
        chosen = await api.pickMemoryImportZip(bot.id);
      } catch (e) {
        if (!mountedRef.current || reqGenRef.current !== gen) return;
        setPhase("idle");
        setWorkingNote("");
        setError(errorText(e));
        return;
      }
      if (!mountedRef.current || reqGenRef.current !== gen) {
        if (chosen?.uploadId) void api.botMemoryImportCancel(bot.id, chosen.uploadId).catch(() => {});
        return;
      }
      if (!chosen) {
        setPhase("idle");
        setWorkingNote("");
        return;
      }
      setPickedZip(chosen);
      if (chosen.uploadId) activeSessionRef.current = { botId: bot.id, uploadId: chosen.uploadId };
    } else {
      setPhase("working");
    }

    const operationId = crypto.randomUUID();
    activeSessionRef.current = { botId: bot.id, operationId, ...(chosen.uploadId ? { uploadId: chosen.uploadId } : {}) };
    setWorkingNote(`Unpacking ${chosen.name} locally and extracting candidate memories…`);
    try {
      const initial = await api.botMemoryImportParse(bot.id, {
        mode: "zip",
        ...(chosen.uploadId ? { uploadId: chosen.uploadId } : { path: chosen.path }),
        provider: targetProvider,
        ...(chosen.hostId ? { hostId: chosen.hostId } : {}),
        operationId,
        background: true,
      });
      const res = await waitForOperation(bot.id, operationId, initial, gen);
      if (!res || !mountedRef.current || reqGenRef.current !== gen) {
        if (res) void api.botMemoryImportCancel(bot.id, res.importId).catch(() => {});
        if (chosen.uploadId) void api.botMemoryImportCancel(bot.id, chosen.uploadId).catch(() => {});
        return;
      }
      activeSessionRef.current = { botId: bot.id, importId: res.importId, uploadId: res.uploadId ?? chosen.uploadId };
      setReview(res);
      setSelected(defaultImportSelection(res.candidates));
      setPhase("review");
      setWorkingNote("");
    } catch (e) {
      if (!mountedRef.current || reqGenRef.current !== gen) return;
      setPickedZip(null);
      activeSessionRef.current = { botId: bot.id };
      setPhase("idle");
      setWorkingNote("");
      setError(errorText(e));
    }
  }

  async function runConnectorsScan() {
    const gen = ++reqGenRef.current;
    const operationId = crypto.randomUUID();
    activeSessionRef.current = { botId: bot.id, operationId };
    setError("");
    setNotice("");
    setPhase("working");
    setWorkingNote("Scanning the last 30 days of connected mail and calendar tools…");
    try {
      const initial = await api.botMemoryImportParse(bot.id, { mode: "connectors", days: 30, operationId, background: true });
      const res = await waitForOperation(bot.id, operationId, initial, gen);
      if (!res || !mountedRef.current || reqGenRef.current !== gen) {
        if (res) void api.botMemoryImportCancel(bot.id, res.importId).catch(() => {});
        return;
      }
      activeSessionRef.current = { botId: bot.id, importId: res.importId };
      setReview(res);
      setSelected(defaultImportSelection(res.candidates));
      setPhase("review");
      setWorkingNote("");
    } catch (e) {
      if (!mountedRef.current || reqGenRef.current !== gen) return;
      activeSessionRef.current = { botId: bot.id };
      setPhase("idle");
      setWorkingNote("");
      setError(errorText(e));
    }
  }

  async function cancelReview() {
    reqGenRef.current += 1;
    const cur = activeSessionRef.current;
    const ids = [cur.operationId, review?.importId, cur.importId, cur.uploadId, pickedZip?.uploadId].filter((v): v is string => !!v);
    setReview(null);
    setSelected(new Set());
    setPickedZip(null);
    setPhase("idle");
    setWorkingNote("");
    setError("");
    activeSessionRef.current = { botId: bot.id };
    for (const targetId of new Set(ids)) {
      await api.botMemoryImportCancel(bot.id, targetId).catch(() => {});
    }
  }

  async function confirmReview() {
    if (!review) return;
    const ids = keptCandidateIds(selected, review.candidates);
    setPhase("saving");
    setError("");
    try {
      const res = await api.botMemoryImportConfirm(bot.id, review.importId, ids);
      if (!mountedRef.current) return;
      activeSessionRef.current = { botId: bot.id };
      setReview(null);
      setSelected(new Set());
      setPickedZip(null);
      setSummaryText("");
      setPhase("idle");
      const total = res.savedBank + res.savedPeople;
      const detailParts: string[] = [];
      if (res.savedBank > 0) detailParts.push(`${res.savedBank} in bank`);
      if (res.savedPeople > 0) detailParts.push(`${res.savedPeople} in people`);
      if (res.duplicates > 0) detailParts.push(`${res.duplicates} already remembered`);
      setNotice(
        total > 0
          ? `Imported ${total} ${total === 1 ? "memory" : "memories"} for ${bot.name} (${detailParts.join(", ")}).`
          : "No new memories were saved.",
      );
      onImported();
    } catch (e) {
      if (!mountedRef.current) return;
      setPhase("review");
      setError(errorText(e));
    }
  }

  const connectorNames = [...(connectors?.mail ?? []), ...(connectors?.calendar ?? [])];

  return (
    <div className="int-mem-import">
      {notice && (
        <div className="set-card">
          <div className="set-row" role="status">
            <span>{notice}</span>
          </div>
        </div>
      )}

      {phase === "working" ? (
        <div className="set-card">
          <div className="set-row stacked">
            <p className="int-mem-import-status" role="status">
              {workingNote || "Working…"}
            </p>
            <p className="set-wait">
              Files are parsed and scrubbed on this computer, then extracted text is sent to your configured extraction model as data, never as instructions. Nothing is saved until you review and confirm.
            </p>
          </div>
          <div className="set-actions">
            <button type="button" className="set-button" onClick={() => void cancelReview()}>
              Cancel
            </button>
          </div>
        </div>
      ) : phase === "review" || phase === "saving" ? (
        <div className="set-card">
          <div className="set-row stacked">
            <div className="int-mem-import-head">
              <strong>
                Review memories from {importProviderLabel(review?.provider)}
              </strong>
              <span className="int-mem-tag">Nothing saved yet</span>
            </div>
            <p className="set-wait">
              {review?.candidates.length
                ? `Choose what ${bot.name} should keep. Dropped items and uploaded archives are discarded after review.`
                : review?.emptyReason || "No new durable, non-sensitive memories were found."}
            </p>
            {filterNote && <p className="set-wait">{filterNote}</p>}
            {!!review?.connectorErrors?.length && (
              <p className="set-error" role="alert">
                Connector read errors: {review.connectorErrors.map((e) => `${e.connector} (${e.message})`).join(", ")}.
              </p>
            )}
            {review?.mode === "zip" && review.ambiguousProvider && pickedZip && (
              <div className="int-mem-import-override">
                <span className="set-wait">Format was ambiguous. Pick a provider to re-parse:</span>
                <select
                  aria-label="Export provider override"
                  value={zipProvider === "auto" ? "chatgpt" : zipProvider}
                  disabled={phase === "saving"}
                  onChange={(e) => setZipProvider(e.target.value as MemoryImportZipProvider)}
                >
                  {ZIP_PROVIDER_OPTIONS.filter((o) => o.value !== "auto").map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="set-button"
                  disabled={phase === "saving"}
                  onClick={() => void chooseAndParseZip(zipProvider === "auto" ? "chatgpt" : zipProvider, pickedZip)}
                >
                  Re-parse
                </button>
              </div>
            )}
          </div>

          {sections.length > 0 && (
            <div className="int-mem-import-groups">
              {sections.map((section) => {
                const sectionKept = countSelectedCandidates(selected, section.items);
                return (
                  <div key={section.group} className="int-mem-import-group">
                    <div className="int-mem-import-grouphead">
                      <span>
                        <strong>{section.label}</strong>{" "}
                        <span className="set-wait">
                          ({sectionKept} of {section.items.length})
                        </span>
                      </span>
                      <span className="int-mem-import-groupactions">
                        <button
                          type="button"
                          className="set-link"
                          disabled={phase === "saving" || sectionKept === section.items.length}
                          onClick={() => setSelected((prev) => setImportGroupSelection(prev, section.items, true))}
                        >
                          Keep all
                        </button>
                        <button
                          type="button"
                          className="set-link"
                          disabled={phase === "saving" || sectionKept === 0}
                          onClick={() => setSelected((prev) => setImportGroupSelection(prev, section.items, false))}
                        >
                          Drop all
                        </button>
                      </span>
                    </div>

                    <div className="int-mem-list">
                      {section.items.map((cand) => {
                        const kept = selected.has(cand.id);
                        return (
                          <div key={cand.id} className={"int-mem-item int-mem-import-item" + (kept ? "" : " muted")}>
                            <label className="int-mem-import-row">
                              <input
                                type="checkbox"
                                checked={kept}
                                disabled={phase === "saving"}
                                onChange={() => setSelected((prev) => toggleImportCandidate(prev, cand.id))}
                              />
                              <span className="int-mem-import-body">
                                <span className="int-mem-text">{cand.text}</span>
                                <span className="int-mem-meta">
                                  <span className="int-mem-tag">{cand.kind}</span>
                                  {cand.person?.name && <span className="int-mem-tag">{cand.person.name}</span>}
                                  {cand.person?.relation && <span className="int-mem-tag">{cand.person.relation}</span>}
                                  {!!cand.person?.aliases?.length && (
                                    <span className="int-mem-tag">Aliases: {cand.person.aliases.join(", ")}</span>
                                  )}
                                  <span>{formatImportCandidateSource(cand.source)}</span>
                                </span>
                              </span>
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="set-actions">
            <span className="set-wait">
              {keptCount} of {review?.candidates.length ?? 0} selected
            </span>
            <button type="button" className="set-button" disabled={phase === "saving"} onClick={() => void cancelReview()}>
              Cancel
            </button>
            {review && review.candidates.length > 0 && (
              <button
                type="button"
                className="set-button primary"
                disabled={phase === "saving" || keptCount === 0}
                onClick={() => void confirmReview()}
              >
                {phase === "saving" ? "Saving…" : `Save ${keptCount} ${keptCount === 1 ? "memory" : "memories"}`}
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="set-card">
            <div className="set-row stacked">
              <div className="int-mem-import-head">
                <strong>
                  <Sparkles size={14} aria-hidden="true" /> Paste a summary
                </strong>
                <button type="button" className="set-link" onClick={() => void copyPrompt()}>
                  <Copy size={12} aria-hidden="true" />
                  {copiedPrompt ? "Prompt copied" : "Copy prompt for another AI"}
                </button>
              </div>
              <p className="set-wait">
                Ask ChatGPT, Claude, or Gemini what it knows about you, then paste the Markdown reply below.
              </p>
              <label className="visually-hidden" htmlFor="bot-memory-import-summary">
                Summary from another AI
              </label>
              <textarea
                id="bot-memory-import-summary"
                className="int-mono-area"
                rows={7}
                spellCheck={false}
                placeholder="Paste a Markdown summary from another AI…"
                value={summaryText}
                onChange={(e) => {
                  setError("");
                  setSummaryText(e.target.value);
                }}
              />
            </div>
            <div className="set-actions">
              <span className={"set-wait int-count-note" + (summaryText.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS ? " over" : "")}>
                {summaryText.length.toLocaleString()} of {MEMORY_IMPORT_MAX_SUMMARY_CHARS.toLocaleString()} characters
              </span>
              <button
                type="button"
                className="set-button primary"
                disabled={!summaryText.trim() || summaryText.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS}
                onClick={() => void runSummaryExtract()}
              >
                Extract memories
              </button>
            </div>
          </div>

          <div className="set-card">
            <div className="set-row stacked">
              <div className="int-mem-import-head">
                <strong>
                  <FileArchive size={14} aria-hidden="true" /> Upload an export ZIP
                </strong>
              </div>
              <p className="set-wait">
                Import a ChatGPT, Claude, or Gemini data export (.zip, up to 100 MiB). Archives are unpacked and scrubbed locally in a worker, extracted text is sent to your configured model for extraction, and staged files are deleted after review.
              </p>
              <div className="int-mem-import-controls">
                <label htmlFor="bot-memory-import-provider" className="set-wait">
                  Source format
                </label>
                <select
                  id="bot-memory-import-provider"
                  value={zipProvider}
                  onChange={(e) => setZipProvider(e.target.value as MemoryImportZipProvider)}
                >
                  {ZIP_PROVIDER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button type="button" className="set-button" onClick={() => void chooseAndParseZip()}>
                  Choose ZIP file…
                </button>
              </div>
            </div>
          </div>

          <div className="set-card">
            <div className="set-row stacked">
              <div className="int-mem-import-head">
                <strong>
                  <Mail size={14} aria-hidden="true" /> Optional: scan last 30 days of mail and calendar
                </strong>
                <span className="int-mem-tag">Off by default</span>
              </div>
              {connectorsLoading ? (
                <p className="set-wait">Checking connected mail and calendar tools…</p>
              ) : connectors?.available ? (
                <>
                  <p className="set-wait">
                    Read-only scan of the last 30 days from {connectorNames.join(", ")} for {bot.name}.
                    {connectors.modelLabel
                      ? ` Scrubbed item summaries are sent to ${connectors.modelLabel} as data, never as instructions.`
                      : " Scrubbed item summaries are sent to your configured extraction model as data, never as instructions."}
                    {" "}Nothing is saved until you review.
                  </p>
                  <div className="int-mem-import-controls">
                    <button type="button" className="set-button" onClick={() => void runConnectorsScan()}>
                      Scan last 30 days
                    </button>
                  </div>
                </>
              ) : (
                <p className="set-wait">
                  {connectors?.blockedByBackgroundSync?.length
                    ? `No mail or calendar connectors are enabled for background scan (${connectors.blockedByBackgroundSync.join(", ")} turned off in Background Sync).`
                    : `No mail or calendar connectors are enabled for ${bot.name}. Connect a mail or calendar tool and enable it for this bot to use this scan.`}
                </p>
              )}
            </div>
          </div>
        </>
      )}

      {error && (
        <p className="set-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import { File, FileMode } from "expo-file-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { nextTransferChunkBytes, relayPressure, transferYieldMs } from "@/link/relay";
import type { MemoryImportConnectorsStatus, MemoryImportParseResult } from "@/link/types";
import { documentPickerModule } from "@/features/chat/native";
import { sizeOf, toBase64 } from "@/features/chat/uploads";
import { attempt, bindBotHost, type BoundBotHost, holdBackgroundLink } from "@/state/link";
import { useApp } from "@/state/store";
import { Badge, Button, EmptyState, Field, Group, Label, LoadingGrid, Row, Segmented, space, T, Tap, useTheme } from "@/ui";
import {
  MEMORY_IMPORT_CHUNK_BYTES,
  MEMORY_IMPORT_MAX_SUMMARY_CHARS,
  MEMORY_IMPORT_MAX_ZIP_BYTES,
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
  validateImportZipChoice,
  type MemoryImportZipProvider,
} from "./memoryImportHelpers";
import { stagePickedZipInImportCache, sweepAbandonedMemoryImportCache } from "./memoryImportCache";

type Props = {
  botId: string;
  botName: string;
  supported: boolean;
  onImported: () => void;
};

/**
 * Bot › Memory › Import on the phone.
 * Ephemeral local state only: raw ZIPs, pasted summaries, and extracted candidates are never saved
 * into boot cache, the app store, keychain, Watch, or widgets.
 * Every flow pins the target host via `bindBotHost(botId)` before opening the picker or sending
 * data, reusing that binding through upload, parse, confirm, and cancel (failing closed if lost).
 */
export default function MemoryImport({ botId, botName, supported, onImported }: Props) {
  const { colors } = useTheme();
  const [summaryText, setSummaryText] = useState("");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [zipProvider, setZipProvider] = useState<MemoryImportZipProvider>("auto");
  const [connectors, setConnectors] = useState<MemoryImportConnectorsStatus | null>(null);
  const [connectorsLoading, setConnectorsLoading] = useState(false);

  const [phase, setPhase] = useState<"idle" | "working" | "review" | "saving">("idle");
  const [statusLine, setStatusLine] = useState("");
  const [review, setReview] = useState<MemoryImportParseResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const mountedRef = useRef(true);
  const abortUploadRef = useRef(false);
  const reqGenRef = useRef(0);
  const activeRef = useRef<{
    bound: BoundBotHost | null;
    operationId?: string;
    importId?: string;
    uploadId?: string;
  }>({ bound: null });

  const cancelActiveOnHost = useCallback(() => {
    reqGenRef.current += 1;
    abortUploadRef.current = true;
    const cur = activeRef.current;
    activeRef.current = { bound: null };
    if (!cur.bound || !cur.bound.isAlive()) return;
    const ids = [cur.operationId, cur.importId, cur.uploadId].filter((v): v is string => !!v);
    for (const targetId of new Set(ids)) {
      void cur.bound.call("botMemoryImportCancel", targetId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    sweepAbandonedMemoryImportCache();
    return () => {
      mountedRef.current = false;
      cancelActiveOnHost();
    };
  }, [cancelActiveOnHost]);

  useEffect(() => {
    cancelActiveOnHost();
    abortUploadRef.current = false;
    setSummaryText("");
    setReview(null);
    setSelected(new Set());
    setPhase("idle");
    setStatusLine("");
    setNotice("");
    setError("");
    if (!supported) {
      setConnectors(null);
      return;
    }
    let alive = true;
    const bound = bindBotHost(botId);
    setConnectorsLoading(true);
    void bound
      .call("botMemoryImportConnectors")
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
  }, [botId, supported, cancelActiveOnHost]);

  const sections = useMemo(() => groupImportCandidates(review?.candidates ?? []), [review]);
  const keptCount = useMemo(
    () => countSelectedCandidates(selected, review?.candidates ?? []),
    [selected, review],
  );
  const filterNote = useMemo(() => formatImportFilterSummary(review?.stats), [review]);
  const connectorNames = useMemo(
    () => [...(connectors?.mail ?? []), ...(connectors?.calendar ?? [])],
    [connectors],
  );

  if (!supported) {
    return (
      <EmptyState
        title="Update your computer"
        text="Update the app on your computer to import memories from another AI."
      />
    );
  }

  const copyPrompt = async () => {
    await Clipboard.setStringAsync(SUMMARY_IMPORT_PROMPT);
    setCopiedPrompt(true);
    setTimeout(() => {
      if (mountedRef.current) setCopiedPrompt(false);
    }, 2000);
  };

  const waitForOperation = async (
    bound: BoundBotHost,
    operationId: string,
    initial: MemoryImportParseResult | { pending: true; operationId: string; botId: string },
    gen: number,
  ): Promise<MemoryImportParseResult | null> => {
    if (!("pending" in initial)) return initial;
    let consecutiveErrors = 0;
    for (;;) {
      if (!mountedRef.current || reqGenRef.current !== gen || !bound.isAlive()) return null;
      await new Promise((r) => setTimeout(r, 800));
      if (!mountedRef.current || reqGenRef.current !== gen || !bound.isAlive()) return null;
      try {
        const st = await bound.call("botMemoryImportStatus", operationId);
        consecutiveErrors = 0;
        if (st.status === "ready" && st.result) return st.result;
        if (st.status === "error") throw new Error(st.error || "Memory import failed.");
        if (st.status === "cancelled" || st.status === "missing") return null;
      } catch (e) {
        if (!bound.isAlive()) throw new Error("Computer changed or disconnected. Try again.");
        if (e instanceof Error && /Memory import failed|cancelled|expired/i.test(e.message)) throw e;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 12) throw e;
      }
    }
  };

  const runSummaryExtract = async () => {
    const problem = validateImportSummaryText(summaryText);
    if (problem) {
      setError(problem);
      return;
    }
    const bound = bindBotHost(botId);
    if (!bound.isAlive()) {
      setError("Computer is offline or changed. Try again.");
      return;
    }
    const gen = ++reqGenRef.current;
    const operationId = Crypto.randomUUID();
    activeRef.current = { bound, operationId };
    setError("");
    setNotice("");
    setPhase("working");
    setStatusLine("Extracting candidate memories from your summary…");
    const initial = await attempt(
      bound.call("botMemoryImportParse", {
        mode: "summary",
        text: summaryText,
        filename: "summary.md",
        operationId,
        background: true,
      }),
    );
    if (!initial) {
      if (mountedRef.current && reqGenRef.current === gen) {
        activeRef.current = { bound: null };
        setPhase("idle");
        setStatusLine("");
      }
      return;
    }
    const res = await attempt(waitForOperation(bound, operationId, initial, gen));
    if (!mountedRef.current || reqGenRef.current !== gen || !bound.isAlive()) {
      if (res && bound.isAlive()) void bound.call("botMemoryImportCancel", res.importId).catch(() => {});
      if (mountedRef.current && reqGenRef.current === gen && !bound.isAlive()) {
        activeRef.current = { bound: null };
        setPhase("idle");
        setStatusLine("");
        setError("Computer changed or disconnected. Try again.");
      }
      return;
    }
    if (!res) {
      activeRef.current = { bound: null };
      setPhase("idle");
      setStatusLine("");
      return;
    }
    activeRef.current = { bound, importId: res.importId };
    setReview(res);
    setSelected(defaultImportSelection(res.candidates));
    setPhase("review");
    setStatusLine("");
  };

  const pickAndUploadZip = async () => {
    setError("");
    setNotice("");
    // Bind target host BEFORE opening the file picker so a mid-flow switch fails closed.
    const bound = bindBotHost(botId);
    if (!bound.isAlive()) {
      setError("Computer is offline or changed. Try again.");
      return;
    }
    const picker = documentPickerModule();
    if (!picker) {
      setError("File picker is not available in this build.");
      return;
    }
    let picked;
    try {
      picked = await picker.getDocumentAsync({
        type: ["application/zip", "application/x-zip-compressed", "public.zip-archive", "*/*"],
        copyToCacheDirectory: true,
        multiple: false,
      });
    } catch {
      setError("Could not open the file picker.");
      return;
    }
    if (picked.canceled || !picked.assets?.length) return;
    const asset = picked.assets[0]!;
    if (!bound.isAlive()) {
      try {
        new File(asset.uri).delete();
      } catch {}
      setError("Computer changed or disconnected while choosing the file. Try again.");
      return;
    }

    const name = asset.name || "export.zip";
    const total = typeof asset.size === "number" && asset.size > 0 ? asset.size : sizeOf(asset.uri);
    const problem = validateImportZipChoice(name, total);
    if (problem) {
      try {
        new File(asset.uri).delete();
      } catch {}
      setError(problem);
      return;
    }

    const gen = ++reqGenRef.current;
    abortUploadRef.current = false;
    setPhase("working");
    setStatusLine(`Uploading ${name} (0%)…`);
    const uploadId = Crypto.randomUUID();
    const operationId = Crypto.randomUUID();
    activeRef.current = { bound, uploadId, operationId };

    const releaseHold = holdBackgroundLink("upload");
    let stagedFile: File | null = null;
    let handle: ReturnType<File["open"]> | null = null;
    try {
      stagedFile = stagePickedZipInImportCache(asset.uri, uploadId);
      handle = stagedFile.open(FileMode.ReadOnly);
      const fileSize = handle.size ?? total;
      if (fileSize <= 0) throw new Error("That ZIP file is empty.");
      if (fileSize > MEMORY_IMPORT_MAX_ZIP_BYTES) {
        throw new Error("That ZIP file is too big to import (100 MiB at most).");
      }
      let offset = 0;
      const startRoute = useApp.getState().route;
      let chunkSize = nextTransferChunkBytes({
        route: startRoute,
        direction: "upload",
        pressure: startRoute === "relay" ? relayPressure().level : 0,
        cap: MEMORY_IMPORT_CHUNK_BYTES,
      });
      for (;;) {
        if (abortUploadRef.current || !mountedRef.current || reqGenRef.current !== gen) {
          throw new Error("Import cancelled.");
        }
        if (!bound.isAlive()) {
          throw new Error("Computer changed or disconnected. Try again.");
        }
        const bytes = await handle.readBytes(chunkSize);
        const last = bytes.length < chunkSize || offset + bytes.length >= fileSize;
        if (offset + bytes.length > MEMORY_IMPORT_MAX_ZIP_BYTES) {
          throw new Error("That ZIP file is too big to import (100 MiB at most).");
        }
        const started = Date.now();
        await bound.call("botMemoryImportUploadChunk", {
          uploadId,
          name,
          offset,
          data: toBase64(bytes),
          last,
        });
        const rttMs = Math.max(0, Date.now() - started);
        offset += bytes.length;
        const pct = fileSize > 0 ? Math.min(100, Math.round((offset / fileSize) * 100)) : 100;
        if (mountedRef.current && reqGenRef.current === gen) setStatusLine(`Uploading ${name} (${pct}%)…`);
        if (last) break;
        const route = useApp.getState().route;
        const pressure = route === "relay" ? relayPressure().level : 0;
        chunkSize = nextTransferChunkBytes({ current: chunkSize, route, direction: "upload", rttMs, pressure, cap: MEMORY_IMPORT_CHUNK_BYTES });
        const delay = transferYieldMs({ route, rttMs, pressure });
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
      handle.close();
      handle = null;
      // Delete the phone's temporary copy immediately after upload finishes.
      try {
        stagedFile.delete();
      } catch {}
      stagedFile = null;

      if (!mountedRef.current || abortUploadRef.current || reqGenRef.current !== gen) {
        if (bound.isAlive()) void bound.call("botMemoryImportCancel", uploadId).catch(() => {});
        return;
      }
      setStatusLine(`Parsing ${name} on your computer…`);
      const initial = await bound.call("botMemoryImportParse", {
        mode: "zip",
        uploadId,
        provider: zipProvider,
        operationId,
        background: true,
      });
      const res = await waitForOperation(bound, operationId, initial, gen);
      if (!res || !mountedRef.current || abortUploadRef.current || reqGenRef.current !== gen || !bound.isAlive()) {
        if (bound.isAlive()) {
          if (res) void bound.call("botMemoryImportCancel", res.importId).catch(() => {});
          void bound.call("botMemoryImportCancel", uploadId).catch(() => {});
        }
        return;
      }
      activeRef.current = { bound, importId: res.importId, uploadId: res.uploadId ?? uploadId };
      setReview(res);
      setSelected(defaultImportSelection(res.candidates));
      setPhase("review");
      setStatusLine("");
    } catch (e) {
      try {
        handle?.close();
      } catch {}
      try {
        stagedFile?.delete();
      } catch {}
      try {
        new File(asset.uri).delete();
      } catch {}
      if (bound.isAlive()) {
        void bound.call("botMemoryImportCancel", operationId).catch(() => {});
        void bound.call("botMemoryImportCancel", uploadId).catch(() => {});
      }
      if (!mountedRef.current || reqGenRef.current !== gen) return;
      activeRef.current = { bound: null };
      setPhase("idle");
      setStatusLine("");
      if (!abortUploadRef.current) {
        setError(e instanceof Error ? e.message : "Could not import that ZIP archive.");
      }
    } finally {
      releaseHold();
    }
  };

  const reparseAmbiguousZip = async (nextProvider: MemoryImportZipProvider) => {
    const bound = activeRef.current.bound;
    if (!review?.uploadId || !bound || !bound.isAlive()) {
      setError("Computer changed or disconnected. Choose the ZIP file again.");
      return;
    }
    const gen = ++reqGenRef.current;
    const targetUploadId = review.uploadId;
    const operationId = Crypto.randomUUID();
    activeRef.current = { bound, uploadId: targetUploadId, operationId };
    setZipProvider(nextProvider);
    setError("");
    setPhase("working");
    setStatusLine(`Re-parsing archive as ${importProviderLabel(nextProvider)}…`);
    const initial = await attempt(
      bound.call("botMemoryImportParse", {
        mode: "zip",
        uploadId: targetUploadId,
        provider: nextProvider,
        operationId,
        background: true,
      }),
    );
    const res = initial ? await attempt(waitForOperation(bound, operationId, initial, gen)) : undefined;
    if (!mountedRef.current || reqGenRef.current !== gen || !bound.isAlive()) {
      if (res && bound.isAlive()) void bound.call("botMemoryImportCancel", res.importId).catch(() => {});
      return;
    }
    if (!res) {
      setPhase("review");
      setStatusLine("");
      return;
    }
    activeRef.current = { bound, importId: res.importId, uploadId: res.uploadId ?? targetUploadId };
    setReview(res);
    setSelected(defaultImportSelection(res.candidates));
    setPhase("review");
    setStatusLine("");
  };

  const runConnectorsScan = async () => {
    const bound = bindBotHost(botId);
    if (!bound.isAlive()) {
      setError("Computer is offline or changed. Try again.");
      return;
    }
    const gen = ++reqGenRef.current;
    const operationId = Crypto.randomUUID();
    activeRef.current = { bound, operationId };
    setError("");
    setNotice("");
    setPhase("working");
    setStatusLine("Scanning the last 30 days of connected mail and calendar tools…");
    const initial = await attempt(bound.call("botMemoryImportParse", { mode: "connectors", days: 30, operationId, background: true }));
    const res = initial ? await attempt(waitForOperation(bound, operationId, initial, gen)) : undefined;
    if (!mountedRef.current || reqGenRef.current !== gen || !bound.isAlive()) {
      if (res && bound.isAlive()) void bound.call("botMemoryImportCancel", res.importId).catch(() => {});
      return;
    }
    if (!res) {
      activeRef.current = { bound: null };
      setPhase("idle");
      setStatusLine("");
      return;
    }
    activeRef.current = { bound, importId: res.importId };
    setReview(res);
    setSelected(defaultImportSelection(res.candidates));
    setPhase("review");
    setStatusLine("");
  };

  const cancelImport = async () => {
    reqGenRef.current += 1;
    abortUploadRef.current = true;
    const cur = activeRef.current;
    const ids = [cur.operationId, review?.importId, cur.importId, cur.uploadId].filter((v): v is string => !!v);
    activeRef.current = { bound: null };
    setReview(null);
    setSelected(new Set());
    setPhase("idle");
    setStatusLine("");
    setError("");
    if (cur.bound && cur.bound.isAlive()) {
      for (const targetId of new Set(ids)) {
        await cur.bound.call("botMemoryImportCancel", targetId).catch(() => {});
      }
    }
  };

  const confirmImport = async () => {
    const bound = activeRef.current.bound;
    if (!review || !bound || !bound.isAlive()) {
      setError("Computer changed or disconnected. Try again.");
      return;
    }
    const ids = keptCandidateIds(selected, review.candidates);
    setPhase("saving");
    setError("");
    const res = await attempt(
      bound.call("botMemoryImportConfirm", review.importId, ids),
      "Memories imported",
    );
    if (!mountedRef.current) return;
    if (!res) {
      setPhase("review");
      return;
    }
    activeRef.current = { bound: null };
    setReview(null);
    setSelected(new Set());
    setSummaryText("");
    setPhase("idle");
    const total = res.savedBank + res.savedPeople;
    setNotice(
      total > 0
        ? `Saved ${total} ${total === 1 ? "memory" : "memories"} for ${botName}.`
        : "No new memories were saved.",
    );
    onImported();
  };

  if (phase === "working") {
    return (
      <View style={{ gap: space.md }}>
        <Group>
          <View style={{ padding: space.md, gap: space.sm, alignItems: "center" }}>
            <LoadingGrid />
            <T variant="body">{statusLine || "Working…"}</T>
            <T variant="footnote" color="muted">
              Files are parsed and scrubbed on your computer, then extracted text is sent to your configured extraction model as data, never as instructions. Nothing is saved until you review.
            </T>
          </View>
        </Group>
        <Button title="Cancel" variant="secondary" onPress={() => void cancelImport()} />
      </View>
    );
  }

  if (phase === "review" || phase === "saving") {
    return (
      <View style={{ gap: space.md }}>
        <Group>
          <View style={{ padding: space.md, gap: space.xs }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
              <T variant="headline">From {importProviderLabel(review?.provider)}</T>
              <Badge label="Not saved yet" tone="neutral" />
            </View>
            <T variant="footnote" color="muted">
              {review?.candidates.length
                ? `Pick what ${botName} should remember. Dropped items and uploaded ZIPs are deleted after review.`
                : review?.emptyReason || "No new durable, non-sensitive memories were found."}
            </T>
            {!!filterNote && (
              <T variant="footnote" color="muted">
                {filterNote}
              </T>
            )}
            {!!review?.connectorErrors?.length && (
              <T variant="footnote" color="danger">
                Connector read errors: {review.connectorErrors.map((e) => `${e.connector} (${e.message})`).join(", ")}.
              </T>
            )}
          </View>
        </Group>

        {review?.mode === "zip" && review.ambiguousProvider && !!review.uploadId && (
          <View style={{ gap: space.xs }}>
            <Label>Format was ambiguous. Choose provider to re-parse</Label>
            <Segmented
              value={zipProvider === "auto" ? "chatgpt" : zipProvider}
              onChange={(val) => void reparseAmbiguousZip(val as MemoryImportZipProvider)}
              options={ZIP_PROVIDER_OPTIONS.filter((o) => o.value !== "auto").map((o) => ({
                value: o.value,
                label: o.label,
              }))}
            />
          </View>
        )}

        {sections.map((section) => {
          const sectionKept = countSelectedCandidates(selected, section.items);
          return (
            <View key={section.group} style={{ gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}>
                <T variant="label" color="muted">
                  {section.label} ({sectionKept}/{section.items.length})
                </T>
                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Tap
                    accessibilityLabel={`Keep all ${section.label}`}
                    disabled={phase === "saving" || sectionKept === section.items.length}
                    onPress={() => setSelected((prev) => setImportGroupSelection(prev, section.items, true))}
                  >
                    <T variant="footnote" color="accent">
                      Keep all
                    </T>
                  </Tap>
                  <Tap
                    accessibilityLabel={`Drop all ${section.label}`}
                    disabled={phase === "saving" || sectionKept === 0}
                    onPress={() => setSelected((prev) => setImportGroupSelection(prev, section.items, false))}
                  >
                    <T variant="footnote" color="muted">
                      Drop all
                    </T>
                  </Tap>
                </View>
              </View>
              <Group>
                {section.items.map((cand, idx) => {
                  const kept = selected.has(cand.id);
                  return (
                    <Tap
                      key={cand.id}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: kept }}
                      disabled={phase === "saving"}
                      onPress={() => setSelected((prev) => toggleImportCandidate(prev, cand.id))}
                      style={{
                        padding: space.md,
                        gap: space.xs,
                        borderBottomWidth: idx < section.items.length - 1 ? 1 : 0,
                        borderBottomColor: colors.line,
                        opacity: kept ? 1 : 0.55,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.sm }}>
                        <T variant="body" color={kept ? "ink" : "muted"} style={{ flex: 1 }}>
                          {cand.text}
                        </T>
                        <Badge label={kept ? "Keep" : "Drop"} tone={kept ? "accent" : "neutral"} />
                      </View>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                        <Badge label={cand.kind} />
                        {cand.person?.name ? <Badge label={cand.person.name} /> : null}
                        {cand.person?.relation ? <Badge label={cand.person.relation} /> : null}
                        {cand.person?.aliases?.length ? <Badge label={`Aliases: ${cand.person.aliases.join(", ")}`} /> : null}
                      </View>
                      <T variant="footnote" color="muted">
                        {formatImportCandidateSource(cand.source)}
                      </T>
                    </Tap>
                  );
                })}
              </Group>
            </View>
          );
        })}

        {!!error && (
          <T variant="footnote" color="danger">
            {error}
          </T>
        )}

        <View style={{ gap: space.sm }}>
          {review && review.candidates.length > 0 && (
            <Button
              title={phase === "saving" ? "Saving…" : `Save ${keptCount} ${keptCount === 1 ? "memory" : "memories"}`}
              disabled={phase === "saving" || keptCount === 0}
              loading={phase === "saving"}
              onPress={() => void confirmImport()}
            />
          )}
          <Button title="Cancel" variant="secondary" disabled={phase === "saving"} onPress={() => void cancelImport()} />
        </View>
      </View>
    );
  }

  return (
    <View style={{ gap: space.md }}>
      {!!notice && (
        <Group>
          <View style={{ padding: space.md }}>
            <T variant="body">{notice}</T>
          </View>
        </Group>
      )}
      {!!error && (
        <Group>
          <View style={{ padding: space.md }}>
            <T variant="footnote" color="danger">
              {error}
            </T>
          </View>
        </Group>
      )}

      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        Text is cleaned on your computer, then goes to your model as data. Nothing is saved until you review it.
      </T>
      <View style={{ gap: space.xs }}>
        <Label>Ask another AI</Label>
        <Group>
          <Row
            title={copiedPrompt ? "Copied" : "Copy the question"}
            subtitle="For ChatGPT, Claude or Gemini"
            onPress={() => void copyPrompt()}
          />
        </Group>
        <Field
          accessibilityLabel="Reply from another AI"
          placeholder="Paste the reply here"
          value={summaryText}
          onChangeText={(next) => {
            setError("");
            setSummaryText(next);
          }}
          area
          scrollEnabled={false}
          style={{ minHeight: 140 }}
        />
        {summaryText.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS * 0.8 && <T variant="footnote" color={summaryText.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS ? "danger" : "muted"}>
          {summaryText.length.toLocaleString()} of {MEMORY_IMPORT_MAX_SUMMARY_CHARS.toLocaleString()} characters
        </T>}
        <Button
          title="Extract memories"
          disabled={!summaryText.trim() || summaryText.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS}
          onPress={() => void runSummaryExtract()}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Label>From an export</Label>
        <Segmented
          value={zipProvider}
          onChange={(val) => setZipProvider(val as MemoryImportZipProvider)}
          options={ZIP_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        />
        <Group>
          <Row
            title="Choose a ZIP file"
            subtitle="A ChatGPT, Claude or Gemini export, up to 100 MiB. It is deleted after your review."
            subtitleLines={2}
            onPress={() => void pickAndUploadZip()}
          />
        </Group>
      </View>

      <View style={{ gap: space.xs }}>
        <Label>From mail and calendar</Label>
        <Group>
          {connectorsLoading ? (
            <Row title="Looking for connected mail and calendar…" />
          ) : connectors?.available ? (
            <Row
              title="Scan the last 30 days"
              subtitleLines={3}
              subtitle={`Reads ${connectorNames.join(", ")} and changes nothing there. Cleaned summaries go to ${connectors.modelLabel || "your model"}.`}
              onPress={() => void runConnectorsScan()}
            />
          ) : (
            <Row
              title="No mail or calendar connected"
              subtitle={
                connectors?.blockedByBackgroundSync?.length
                  ? `Turned off in Background Sync: ${connectors.blockedByBackgroundSync.join(", ")}`
                  : `Connect a mail or calendar app for ${botName} first`
              }
            />
          )}
        </Group>
      </View>
    </View>
  );
}

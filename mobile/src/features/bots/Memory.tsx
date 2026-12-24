import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, ScrollView, useWindowDimensions, View } from "react-native";
import type { MemoryExplainEntry, MemoryHistoryEntry } from "@/link/types";
import { ChoiceMenu } from "@/features/settings/Chat";
import { useBot, useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Badge, Button, Chip, EmptyState, Field, Group, Loading, Row, Segmented, Sheet, space, T, useTheme } from "@/ui";
import MemoryImport from "./MemoryImport";
import { MEMORY_IMPORT_CAPABILITY } from "./memoryImportHelpers";

const CONTINUITY_CAP = "continuity-v1";
const KIND_OPTIONS = [
  { value: "all", label: "All" },
  { value: "world", label: "World" },
  { value: "experience", label: "Experience" },
  { value: "opinion", label: "Opinion" },
  { value: "rule", label: "Rule" },
  { value: "reflection", label: "Reflection" },
  { value: "episode", label: "Daily" },
  { value: "person", label: "People" },
] as const;

const KIND_LABELS: Record<string, string> = { ...Object.fromEntries(KIND_OPTIONS.filter((option) => option.value !== "all").map((option) => [option.value, option.label])), person: "People" };
const STATUS_LABELS: Record<string, string> = { superseded: "Replaced", forgotten: "Forgotten", erased: "Erased" };
const SHARE_OPTIONS = [
  { value: "default", label: "Same as Settings" },
  { value: "on", label: "Share, except sensitive" },
  { value: "off", label: "This bot only" },
];

function formatSource(source: MemoryHistoryEntry["source"] | undefined): string {
  if (!source) return "Unknown source";
  if (source.type === "chat") {
    const title = source.chatTitle ? `"${source.chatTitle}"` : "chat";
    return source.status === "missing" ? `Chat ${title} (removed)` : `Chat ${title}`;
  }
  return source.note || source.type;
}

function formatWhen(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

/** What a bot remembers between chats: hot MEMORY.md plus tiered History (one tap deeper). */
export default function Memory() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const continuitySupported = useCapability(CONTINUITY_CAP);
  const importSupported = useCapability(MEMORY_IMPORT_CAPABILITY);
  const { height } = useWindowDimensions();
  const { colors } = useTheme();
  const [tab, setTab] = useState<"current" | "history" | "import">("current");
  // undefined: loading. null: it didn't load.
  const [saved, setSaved] = useState<string | null | undefined>(undefined);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [attemptNo, setAttemptNo] = useState(0);

  // History tab state.
  const [history, setHistory] = useState<MemoryHistoryEntry[] | null | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<string>("all");
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [explainById, setExplainById] = useState<Record<string, MemoryExplainEntry | "failed" | null>>({});
  const [explainingId, setExplainingId] = useState<string | null>(null);
  const [shareOverride, setShareOverride] = useState<string>(bot?.continuityShare ?? "default");

  const reloadCurrent = useCallback(() => {
    let live = true;
    void attempt(api.botMemory(id)).then((memory) => {
      if (!live) return;
      setSaved(memory ?? null);
      setText(memory ?? "");
    });
    return () => {
      live = false;
    };
  }, [id]);

  const reloadHistory = useCallback(() => {
    if (!continuitySupported) return () => {};
    let live = true;
    void attempt(
      api.botMemoryHistory(id, {
        query: query.trim() || undefined,
        kind: kind === "all" ? undefined : kind,
        includeDaily: true,
        includeForgotten: true,
        includeSuperseded,
        limit: 150,
      }),
    ).then((res) => {
      if (!live) return;
      setHistory(res ? (res.entries ?? []) : null);
    });
    return () => {
      live = false;
    };
  }, [continuitySupported, id, includeSuperseded, kind, query]);

  useEffect(() => reloadCurrent(), [reloadCurrent, attemptNo]);

  useEffect(() => {
    setShareOverride(bot?.continuityShare ?? "default");
  }, [bot?.continuityShare]);

  useEffect(() => {
    if (tab !== "history" || !continuitySupported) return;
    const handle = setTimeout(() => {
      void reloadHistory();
    }, query.trim() ? 180 : 0);
    return () => clearTimeout(handle);
  }, [tab, continuitySupported, reloadHistory, query]);

  const save = async (next: string) => {
    setBusy(true);
    const done = await attempt(api.setBotMemory(id, next).then(() => true), next ? undefined : "Memory cleared");
    setBusy(false);
    return !!done;
  };
  const clear = () =>
    Alert.alert("Clear memory?", (bot?.name ?? "This bot") + " forgets everything it remembered.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Clear",
        style: "destructive",
        onPress: async () => {
          if (await save("")) {
            setSaved("");
            setText("");
          }
        },
      },
    ]);

  const toggleExplain = async (entryId: string) => {
    if (explainById[entryId] !== undefined) {
      setExplainById((prev) => {
        const next = { ...prev };
        delete next[entryId];
        return next;
      });
      return;
    }
    setExplainingId(entryId);
    const res = await attempt(api.botMemoryExplain(id, { id: entryId }));
    setExplainingId(null);
    // A failed read still opens, so Erase stays reachable.
    setExplainById((prev) => ({ ...prev, [entryId]: res ? (res.entries?.[0] ?? null) : "failed" }));
  };

  const forgetEntry = (entry: MemoryHistoryEntry) =>
    Alert.alert(
      "Forget this memory?",
      `Remove "${entry.text.slice(0, 120)}" from ${bot?.name ?? "this bot"}'s chats and search. You can undo this for 30 days.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Forget",
          style: "destructive",
          onPress: async () => {
            setBusy(true);
            const ok = await attempt(api.botMemoryForget(id, entry.id), "Memory forgotten");
            setBusy(false);
            if (ok) {
              reloadCurrent();
              reloadHistory();
            }
          },
        },
      ],
    );

  const undoForget = (entry: MemoryHistoryEntry) =>
    Alert.alert("Restore memory?", `Put "${entry.text.slice(0, 120)}" back into ${bot?.name ?? "this bot"}'s memory.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Restore",
        onPress: async () => {
          setBusy(true);
          const ok = await attempt(api.botMemoryUndoForget(id, entry.id), "Memory restored");
          setBusy(false);
          if (ok) {
            reloadCurrent();
            reloadHistory();
          }
        },
      },
    ]);

  const eraseEntry = (entry: MemoryHistoryEntry) =>
    Alert.alert(
      "Erase permanently?",
      `Removes "${entry.text.slice(0, 120)}" from memory, daily logs, MEMORY.md and undo copies for good. Chats with bots that could see it restart, and it isn't learned again.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Erase permanently",
          style: "destructive",
          onPress: async () => {
            setBusy(true);
            const ok = await attempt(api.botMemoryErase(id, entry.id), "Memory permanently erased");
            setBusy(false);
            if (ok) {
              setExplainById((prev) => {
                const next = { ...prev };
                delete next[entry.id];
                return next;
              });
              reloadCurrent();
              reloadHistory();
            }
          },
        },
      ],
    );

  const changeShare = async (nextVal: string) => {
    setBusy(true);
    const res = await attempt(api.setBotContinuityShare(id, nextVal === "default" ? null : (nextVal as "on" | "off")), "Sharing updated");
    setBusy(false);
    if (res) {
      setShareOverride(res.continuityShare ?? "default");
      reloadHistory();
    }
  };

  if (!bot)
    return (
      <Sheet title="Memory">
        <EmptyState title="This bot is gone" />
      </Sheet>
    );

  const showSave = tab === "current";
  return (
    <Sheet
      title="Memory"
      action={showSave ? "Save" : undefined}
      onAction={showSave ? async () => (await save(text)) && router.back() : undefined}
      actionDisabled={!showSave || typeof saved !== "string" || text === saved}
      actionLoading={busy}
    >
      {(continuitySupported || importSupported) && (
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "current", label: "Current" },
            ...(continuitySupported ? [{ value: "history" as const, label: "History" }] : []),
            { value: "import", label: "Import" },
          ]}
        />
      )}

      {tab === "current" ? (
        saved === undefined ? (
          <Loading />
        ) : saved === null ? (
          <EmptyState
            title="Memory didn't load"
            action="Try again"
            onAction={() => {
              setSaved(undefined);
              setAttemptNo(attemptNo + 1);
            }}
          />
        ) : (
          <>
            <Field accessibilityLabel={bot.name + "'s memory"} placeholder="Nothing remembered yet" value={text} onChangeText={setText} area scrollEnabled={false} style={{ minHeight: Math.max(220, height * 0.45) }} />
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{bot.name} reads this in every chat that only you are in.</T>
            {!!saved && <Button title="Clear memory…" variant="ghost" size="sm" onPress={clear} style={{ alignSelf: "center" }} />}
          </>
        )
      ) : tab === "import" ? (
        <MemoryImport
          botId={id}
          botName={bot.name}
          supported={importSupported}
          onImported={() => {
            reloadCurrent();
            reloadHistory();
          }}
        />
      ) : (
        <View style={{ gap: space.md }}>
          <Field accessibilityLabel="Search memory" placeholder="Search memory" value={query} onChangeText={setQuery} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs }}>
            {KIND_OPTIONS.map((opt) => (
              <Chip key={opt.value} label={opt.label} selected={kind === opt.value} onPress={() => setKind(opt.value)} />
            ))}
          </ScrollView>
          <Group>
            <Row title="Show replaced" toggled={includeSuperseded} onToggle={setIncludeSuperseded} />
          </Group>
          {history === undefined ? (
            <Loading />
          ) : history === null ? (
            <EmptyState title="History didn't load" action="Try again" onAction={() => void reloadHistory()} />
          ) : history.length === 0 ? (
            <EmptyState title={query.trim() || kind !== "all" ? "Nothing matches" : "Nothing remembered yet"} />
          ) : (
            <Group>
              {history.map((entry) => {
                const detail = explainById[entry.id];
                const expanded = detail !== undefined;
                return (
                  <View key={entry.id} style={{ padding: space.md, gap: space.xs, borderBottomWidth: 1, borderBottomColor: colors.line }}>
                    <T variant="body" color={entry.status !== "live" ? "muted" : "ink"}>
                      {entry.text}
                    </T>
                    {(entry.status !== "live" || entry.sensitivity === "sensitive") && (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                        {entry.status !== "live" && <Badge label={STATUS_LABELS[entry.status] ?? entry.status} tone="neutral" />}
                        {entry.sensitivity === "sensitive" && <Badge label="Sensitive" tone="warning" />}
                      </View>
                    )}
                    <T variant="footnote" color="muted">
                      {[KIND_LABELS[entry.kind] ?? entry.kind, formatSource(entry.source), formatWhen(entry.updatedAt || entry.createdAt)].filter(Boolean).join(" · ")}
                    </T>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, paddingTop: space.xs }}>
                      <Button title={explainingId === entry.id ? "Loading…" : expanded ? "Hide details" : "Details"} variant="ghost" size="sm" onPress={() => void toggleExplain(entry.id)} />
                      {entry.store === "bank" && entry.status === "live" && (
                        <Button title="Forget…" variant="ghost" size="sm" disabled={busy} onPress={() => forgetEntry(entry)} />
                      )}
                      {entry.status === "forgotten" && entry.canUndo && (
                        <Button title="Undo…" variant="ghost" size="sm" disabled={busy} onPress={() => undoForget(entry)} />
                      )}
                    </View>
                    {expanded && (
                      <View style={{ padding: space.sm, borderRadius: 10, backgroundColor: colors.canvas, gap: space.xs }}>
                        {detail === "failed" ? (
                          <T variant="footnote" color="muted">Details didn't load.</T>
                        ) : !detail ? (
                          <T variant="footnote" color="muted">No details for this one.</T>
                        ) : (
                          <>
                            <T variant="footnote" color="ink">
                              {formatSource(detail.source)}
                              {detail.source.excerpt ? `: "${detail.source.excerpt}"` : ""}
                            </T>
                            <T variant="footnote" color="muted">
                              {Math.round((detail.confidence ?? 0) * 100)}% sure · {detail.id}
                            </T>
                            {detail.chain.length > 1 && (
                              <View style={{ gap: 4 }}>
                                <T variant="footnote" weight="600" color="ink">
                                  How it changed
                                </T>
                                {detail.chain.map((step, idx) => (
                                  <T key={step.id} variant="footnote" color="muted">
                                    {idx + 1}. {step.text} ({formatSource(step.source)})
                                  </T>
                                ))}
                              </View>
                            )}
                          </>
                        )}
                        {entry.status !== "erased" && (
                          <Button title="Erase…" variant="ghost" size="sm" disabled={busy} onPress={() => eraseEntry(entry)} style={{ alignSelf: "flex-start" }} />
                        )}
                      </View>
                    )}
                  </View>
                );
              })}
            </Group>
          )}
          {!!history?.length && <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            Forget can be undone for 30 days. Erase, under Details, can't be undone.
          </T>}
          <Group>
            <ChoiceMenu title="Share with other bots" value={shareOverride} options={SHARE_OPTIONS} onChange={(v) => void changeShare(v)} />
          </Group>
        </View>
      )}
    </Sheet>
  );
}


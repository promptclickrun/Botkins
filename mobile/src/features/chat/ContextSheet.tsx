// The chat's context window, opened from the meter in the chat's header: how full it is and what
// fills it, the replies' tokens, the model's window, what is loaded for the chat, and Compact. It
// shows what the desktop's panel shows (src/ContextDetails.tsx), plus what the phone also knows.
import { router, useLocalSearchParams } from "expo-router";
import { CircleHelp } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import type { Catalog } from "@/link/types";
import { useBot, useChat, useModelsFor, usePart, useProvidersFor, useSettings, useWatchedChat } from "@/state/hooks";
import { myPlace, myself } from "./people";
import { api } from "@/state/link";
import { effectiveModel, findModel, modelName } from "@/state/models";
import { chatContext, useApp } from "@/state/store";
import { ago } from "@/state/time";
import { Badge, Button, EmptyState, Group, Label, Loading, ProviderIcon, radius, Row, Sheet, space, T, useTheme } from "@/ui";
import { triggerCompaction, useCompactionPill } from "./compactionStore";
import { BILLING_LABELS, BILLING_TONES, billingNote, chatCost, type CostRun, deltaText, kindRow, percentText, pointText, tokensShort, usd } from "./costMeter";
import { defaultProviderOf } from "../models/shared";
import {
  type BudgetPartTone,
  cacheBreakLabel,
  cacheNeedsTick,
  cacheTone,
  type ChatCacheState,
  chatRuns,
  type ChatTtft,
  chatTtft,
  contextBudget,
  contextTone,
  formatCacheStatus,
  formatCacheTtl,
  formatContextTokens,
  formatTtft,
  resolveCacheState,
  tokens,
  ttftPointText,
} from "./contextMath";

/** What is loaded for the chat: its tools, skills and commands, and each tool server. */
function useLoaded(botId: string | undefined, chatId: string) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!botId) return;
    let live = true;
    api
      .catalog(botId, chatId)
      .then((value) => live && setCatalog(value))
      .catch((reason: unknown) => live && setError(reason instanceof Error ? reason.message : "Couldn't load what's in use."));
    return () => {
      live = false;
    };
  }, [botId, chatId]);
  return { catalog, error };
}

export default function ContextSheet() {
  const { id: chatId = "" } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  const chat = useChat(chatId);
  const held = useApp((state) => chatContext(state, chat));
  const meta = usePart("meta");
  const bot = useBot(chat?.botId);
  const view = useWatchedChat(chatId);
  const recent = usePart("runs");
  const live = usePart("live");
  // The chat's run part is also its newest turn when that ended without a reply: only a working one is running.
  const activeRun = useApp((state) => state.running[chatId]);
  const running = activeRun?.status === "Working";
  const settings = useSettings();
  const { value: models } = useModelsFor(chat?.hostId);
  const { value: providers } = useProvidersFor(chat?.hostId);
  const loaded = useLoaded(chat?.botId, chatId);
  const compactionPill = useCompactionPill(chatId);
  const compacting = compactionPill?.status === "compacting";

  if (!chat)
    return (
      <Sheet title="Context">
        <EmptyState icon={CircleHelp} title="This chat is gone" action="Back" onAction={() => router.back()} />
      </Sheet>
    );

  const working = running || (!!live && chatId in live.streams);
  const context = held && held.limit > 0 ? held : undefined;
  const choice = effectiveModel(settings, bot, chat);
  const model = models ? findModel(models, choice, defaultProviderOf(providers)) : undefined;
  const runs = chatRuns(chatId, recent, view?.runs, activeRun);
  const budgetColor = (partTone: BudgetPartTone) => (partTone === "faint" ? colors.lineStrong : colors[partTone]);

  const mine = !chat || myPlace(chat, myself(meta)) === "manages";
  const compact = () => {
    if (working || compacting) return;
    void triggerCompaction(chatId, () => api.compact(chatId), { busy: working });
    router.back();
  };

  const budget = context ? contextBudget(context) : null;
  const ttft = chatTtft(runs);
  const percent = budget ? budget.percent : 0;
  const tone = contextTone(percent);
  const choices = loaded.catalog?.choices ?? [];
  const count = (kind: "Tool" | "Skill" | "Command") => choices.filter((choice) => choice.kind === kind).length;

  const subParts = budget && context
    ? [
        formatContextTokens(budget.current) + " of " + formatContextTokens(budget.limit),
        formatContextTokens(budget.free) + " free",
        ...(budget.messages !== undefined ? [budget.messages.toLocaleString() + (budget.messages === 1 ? " msg" : " msgs")] : []),
        ...(context.updatedAt ? ["updated " + (ago(context.updatedAt) === "now" ? "just now" : ago(context.updatedAt))] : []),
      ]
    : [];
  const visibleSegments = budget ? budget.segments.filter((seg) => seg.tokens > 0) : [];

  return (
    <Sheet title="Context">
      {budget && context ? (
        <View style={{ gap: space.md }}>
          <View style={{ gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <T variant="display" color={tone === "success" ? "ink" : tone} accessibilityLabel={"Context " + percent + "% used"}>
                {percent + "%"}
              </T>
              {ttft.count > 0 && <Badge label={"Avg TTFT " + formatTtft(ttft.avgMs)} tone="info" />}
            </View>
            <T variant="subhead" color="muted">
              {subParts.join(" · ")}
            </T>
          </View>
          {/* Bar 1: overall context window fill. */}
          <View
            accessible
            accessibilityLabel={"Context fill " + percent + "% (" + formatContextTokens(budget.current) + " of " + formatContextTokens(budget.limit) + ")"}
            style={{ height: 10, borderRadius: radius.pill, backgroundColor: colors.sunken, overflow: "hidden", flexDirection: "row" }}
          >
            <View style={{ width: percent + "%", backgroundColor: tone === "success" ? colors.accent : colors[tone] }} />
          </View>
          {budget.hasBreakdown ? (
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Label>{"Inside " + formatContextTokens(budget.current) + " used"}</Label>
                <T variant="caption" color="muted">
                  {budget.rows.length + (budget.rows.length === 1 ? " part" : " parts")}
                </T>
              </View>
              {/* Bar 2: 100%-normalized breakdown of used context so small slices remain legible. */}
              <View
                accessible
                accessibilityLabel={budget.segments.map((seg) => seg.label + " " + seg.percent + "%").join(", ")}
                style={{ height: 10, borderRadius: radius.pill, backgroundColor: colors.sunken, overflow: "hidden", flexDirection: "row", gap: 2 }}
              >
                {visibleSegments.map((seg) => (
                  <View key={seg.key} style={{ flex: seg.tokens, minWidth: 4, backgroundColor: budgetColor(seg.tone) }} />
                ))}
              </View>
              <Group>
                <View style={{ paddingHorizontal: space.md, paddingVertical: space.md, gap: space.md }}>
                  {budget.rows.map((row) => {
                    const color = budgetColor(row.tone);
                    return (
                      <View key={row.key} style={{ gap: 6 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
                            <Swatch color={color} />
                            <T variant="body" numberOfLines={1} style={{ flexShrink: 1 }}>
                              {row.label}
                            </T>
                            {!!row.subcount && (
                              <T variant="footnote" color="muted" numberOfLines={1}>
                                {row.subcount}
                              </T>
                            )}
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
                            <T variant="body" weight="600" style={{ fontVariant: ["tabular-nums"] }}>
                              {formatContextTokens(row.tokens)}
                            </T>
                            <T variant="footnote" color="muted" style={{ fontVariant: ["tabular-nums"], minWidth: 32, textAlign: "right" }}>
                              {row.percent + "%"}
                            </T>
                          </View>
                        </View>
                        <View style={{ height: 4, borderRadius: radius.pill, backgroundColor: colors.line, overflow: "hidden" }}>
                          <View style={{ width: (row.tokens > 0 ? Math.max(2, row.share * 100) : 0) + "%", height: "100%", borderRadius: radius.pill, backgroundColor: color }} />
                        </View>
                      </View>
                    );
                  })}
                </View>
              </Group>
            </View>
          ) : (
            <Group>
              <Row title="In use" value={formatContextTokens(budget.current)} leading={<Swatch color={tone === "success" ? colors.accent : colors[tone]} />} />
              <Row title="Free" value={formatContextTokens(budget.free)} leading={<Swatch color={colors.sunken} outline={colors.lineStrong} />} />
              {budget.messages !== undefined && <Row title="Messages in context" value={String(budget.messages)} />}
            </Group>
          )}
        </View>
      ) : (
        <T variant="subhead" color="muted">
          Not measured yet. It's measured after the next reply.
        </T>
      )}

      <CacheSection cache={context?.cache} />
      <TtftSection ttft={ttft} />

      {model && (
        <View>
          <Label>Model</Label>
          <Group>
            <Row
              title={model.name}
              subtitle={model.providerName}
              leading={<ProviderIcon provider={model.provider} name={model.providerName} size={32} tile />}
              value={model.contextWindow ? tokens(model.contextWindow) + " window" : undefined}
              chevron
              onPress={() => router.push({ pathname: "/chat/model-info", params: { model: model.id, provider: model.provider ?? "" } })}
            />
          </Group>
        </View>
      )}
      {!model && !!choice && (
        <View>
          <Label>Model</Label>
          <Group>
            <Row title={modelName(choice, models)} leading={<ProviderIcon provider={choice.provider} size={32} tile />} />
          </Group>
        </View>
      )}

      <CostSection runs={runs as CostRun[]} />

      {!!chat.botId && (
        <View>
          <Label>Loaded for this chat</Label>
          {loaded.catalog ? (
            <Group>
              <Row title="Tools" value={String(count("Tool"))} />
              <Row title="Skills" value={String(count("Skill"))} />
              <Row title="Commands" value={String(count("Command"))} />
              {loaded.catalog.servers.map((server) => (
                <Row key={server.name} title={server.name} subtitle="Tool server (MCP)" value={server.status} />
              ))}
            </Group>
          ) : loaded.error ? (
            <T variant="subhead" color="muted">
              {loaded.error}
            </T>
          ) : (
            <Loading />
          )}
        </View>
      )}

      {/* Compacting a chat is its starter's (and the owner's), not someone's who was invited to it. */}
      {mine && (
        <View style={{ gap: space.sm }}>
          <T variant="footnote" color="muted">
            Compact summarizes earlier turns to free room. The chat stays.
          </T>
          <Button title={compacting ? "Compacting…" : working ? "Compact after this turn" : "Compact"} onPress={compact} loading={compacting} disabled={working || compacting} wide />
        </View>
      )}
    </Sheet>
  );
}

/** Prompt cache window details: live countdown, requested vs observed TTL, break reason, and 1h->5m mismatch notice. */
function CacheSection({ cache }: { cache?: ChatCacheState | null }) {
  const { colors } = useTheme();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!cacheNeedsTick(cache, Date.now())) return;
    setNow(Date.now());
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (!cacheNeedsTick(cache, t)) clearInterval(id);
    }, 30_000);
    return () => clearInterval(id);
  }, [cache]);
  if (!cache) return null;
  const resolved = resolveCacheState(cache, now);
  const label = formatCacheStatus(cache, now);
  const tone = cacheTone(cache, now);
  const badgeTone = tone === "success" ? "success" : tone === "warning" ? "warning" : "neutral";
  const detail =
    resolved.status === "broken"
      ? "Broken by " + cacheBreakLabel(resolved.brokenReason).toLowerCase()
      : resolved.estimated
        ? "Estimated (automatic server-side cache)"
        : resolved.ttlObserved === "1h" || resolved.ttlObserved === "5m"
          ? "Observed " + resolved.ttlObserved + (resolved.ttlRequestedMs ? " · Requested " + formatCacheTtl(resolved.ttlRequestedMs) : "")
          : "Not reported by this provider";
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Label>Prompt cache</Label>
        <Badge label={label} tone={badgeTone} />
      </View>
      <Group>
        <Row title="Window" subtitle={detail} value={resolved.coldMisses > 0 ? resolved.coldMisses + (resolved.coldMisses === 1 ? " cold miss" : " cold misses") : undefined} />
        {resolved.ttlMismatch && (
          <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: 1, borderTopColor: colors.warning }}>
            <T variant="footnote" color="warning">
              1h cache was requested, but only 5m writes were observed in this session.
            </T>
          </View>
        )}
      </Group>
    </View>
  );
}

/** Per-turn TTFT summary and interactive sparkline (Option B, shared with desktop src/ContextDetails.tsx). */
function TtftSection({ ttft }: { ttft: ChatTtft }) {
  const { colors } = useTheme();
  const [picked, setPicked] = useState<number | null>(null);
  if (!ttft.count) return null;
  const shown = picked !== null ? ttft.points[picked] : null;
  const barHeight = 44;
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Label>Time to first token</Label>
        <T variant="caption" color="muted">
          {ttft.count + (ttft.count === 1 ? " turn" : " turns")}
        </T>
      </View>
      <Group>
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5 }}>
              <T variant="title3" weight="700" style={{ fontVariant: ["tabular-nums"] }}>
                {formatTtft(ttft.avgMs)}
              </T>
              <T variant="footnote" color="muted">
                avg
              </T>
            </View>
            <T variant="footnote" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {"p50 " + formatTtft(ttft.p50Ms) + " · latest " + formatTtft(ttft.latestMs)}
            </T>
          </View>
          <View style={{ height: barHeight, position: "relative" }}>
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: Math.min(barHeight - 1, Math.max(0, Math.round(ttft.avgShare * barHeight))),
                borderTopWidth: 1,
                borderStyle: "dashed",
                borderColor: colors.muted,
                zIndex: 1,
              }}
            />
            <View
              accessibilityLabel={"Time to first token per turn, last " + ttft.points.length + (ttft.points.length === 1 ? " turn" : " turns")}
              style={{ height: barHeight, flexDirection: "row", alignItems: "flex-end", gap: 3 }}
            >
              {ttft.points.map((point, i) => (
                <Pressable
                  key={point.id}
                  accessibilityRole="button"
                  accessibilityLabel={ttftPointText(point)}
                  onPress={() => setPicked(picked === i ? null : i)}
                  hitSlop={{ top: 12, bottom: 4 }}
                  style={{
                    flex: 1,
                    height: Math.max(6, Math.round(point.share * barHeight)),
                    borderTopLeftRadius: 2,
                    borderTopRightRadius: 2,
                    backgroundColor: picked === i ? colors.accent : point.latest ? colors.info : colors.lineStrong,
                  }}
                />
              ))}
            </View>
          </View>
          <T variant="footnote" color="muted">
            {shown
              ? ttftPointText(shown)
              : ttft.points.length > 1
                ? "Tap a bar for that turn's TTFT · dashed line is chat avg"
                : "Dashed line is chat avg"}
          </T>
        </View>
      </Group>
    </View>
  );
}

const SPLIT = [
  { key: "input", label: "Input", tone: "info" },
  { key: "cacheRead", label: "Cached", tone: "success" },
  { key: "cacheWrite", label: "Cache write", tone: "warning" },
  { key: "output", label: "Output", tone: "ink" },
] as const;

/**
 * The chat's cost at API prices, layout B (as the computer's src/ContextDetails.tsx draws it, from
 * the same src/shared/costMeter.ts): the billing badge, this turn and this chat, a sparkline of the
 * turns (tap a bar for its numbers), where the cost went, the cache, and a footnote by billing kind.
 */
function CostSection({ runs }: { runs: CostRun[] }) {
  const { colors } = useTheme();
  const cost = chatCost(runs, { includeWorking: true });
  const [picked, setPicked] = useState<number | null>(null);
  if (!cost.turns) return null;
  const kind = cost.billing ?? "unknown";
  const shown = picked !== null ? cost.points[picked] : null;
  const live = cost.latest?.status === "Working";
  const tone = (t: (typeof SPLIT)[number]["tone"]) => (t === "ink" ? colors.ink : colors[t]);
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Label>Cost at API prices</Label>
        {kind === "mixed" ? <Badge label="Mixed billing" /> : <Badge label={BILLING_LABELS[kind]} tone={BILLING_TONES[kind]} />}
      </View>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Tile label={live ? "This turn (so far)" : "This turn"} value={usd(cost.latestApi)} note={deltaText(cost.delta)} />
        <Tile label="This chat" value={cost.apiPriced ? usd(cost.apiCost) : "–"} note={cost.turns + (cost.turns === 1 ? " turn" : " turns")} />
      </View>
      {cost.billing === "mixed" && (
        <Group>
          {cost.byBilling.map((k) => {
            const row = kindRow(k);
            return <Row key={k.billing} title={row.label} value={row.value} />;
          })}
        </Group>
      )}
      {cost.points.length > 1 && (
        <View style={{ gap: space.xs }}>
          <View accessibilityLabel={"API price per turn, last " + cost.points.length + " turns"} style={{ height: 44, flexDirection: "row", alignItems: "flex-end", gap: 3 }}>
            {cost.points.map((point, i) => (
              <Pressable
                key={point.id}
                accessibilityLabel={pointText(point, i)}
                onPress={() => setPicked(picked === i ? null : i)}
                hitSlop={{ top: 12, bottom: 4 }}
                style={{ flex: 1, height: Math.max(6, point.share * 44), borderTopLeftRadius: 2, borderTopRightRadius: 2, backgroundColor: picked === i ? colors.accent : point.current ? colors.ink : point.apiCost === null ? colors.line : colors.lineStrong }}
              />
            ))}
          </View>
          <T variant="footnote" color="muted">
            {shown ? pointText(shown, picked!) : "Per turn, this chat. Tap a bar for its numbers."}
          </T>
        </View>
      )}
      {cost.split && (
        <View style={{ gap: space.xs }}>
          <Label>{"Where this chat's cost went"}</Label>
          <View accessible accessibilityLabel={SPLIT.map((p) => p.label + " " + Math.round(cost.split![p.key] * 100) + "%").join(", ")} style={{ height: 10, borderRadius: radius.pill, overflow: "hidden", flexDirection: "row", backgroundColor: colors.sunken }}>
            {SPLIT.map((p) => (cost.split![p.key] > 0 ? <View key={p.key} style={{ width: cost.split![p.key] * 100 + "%", backgroundColor: tone(p.tone) }} /> : null))}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md, rowGap: 2 }}>
            {SPLIT.map((p) => (
              <View key={p.key} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Swatch color={tone(p.tone)} />
                <T variant="footnote" color="muted">
                  {p.label + " " + Math.round(cost.split![p.key] * 100) + "%"}
                </T>
              </View>
            ))}
          </View>
        </View>
      )}
      <Group>
        <Row title="Tokens" value={tokensShort(cost.input + cost.cacheRead + cost.cacheWrite) + " in · " + tokensShort(cost.output) + " out"} />
        {cost.cacheHitRate !== null && <Row title="Cache hit rate" value={percentText(cost.cacheHitRate)} />}
        {cost.savedKnown && <Row title="Saved by the cache" value={usd(cost.saved)} />}
      </Group>
      <T variant="footnote" color="muted">
        {billingNote(cost.billing)}
      </T>
    </View>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel={label + ", " + value + (note ? ", " + note : "")} style={{ flex: 1, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken, gap: 1 }}>
      <T variant="footnote" color="muted">
        {label}
      </T>
      <T variant="title3">{value}</T>
      {!!note && (
        <T variant="caption" color="muted" weight="400">
          {note}
        </T>
      )}
    </View>
  );
}

function Swatch({ color, outline }: { color: string; outline?: string }) {
  return <View style={{ width: 12, height: 12, borderRadius: 4, backgroundColor: color, borderWidth: outline ? 1 : 0, borderColor: outline }} />;
}

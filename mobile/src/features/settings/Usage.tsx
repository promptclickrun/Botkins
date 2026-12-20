import { MenuView } from "@react-native-menu/menu";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { Bookmark, CalendarRange, ChartColumn, ChevronDown, ChevronRight, Clock3, CreditCard, Download, FileChartColumn, Gauge, Monitor } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, ScrollView, useWindowDimensions, View } from "react-native";
import type { UsageReport } from "@/link/types";
import { shareFrom } from "@/state/files";
import { useBots, useHostCapability, useHostMember, useModelsFor, useOnline, useSettings } from "@/state/hooks";
import { BillingFigures, CostBreakdown, DecisionFigures, PriceChart } from "@/features/usage/Cost";
import { openChat } from "@/features/chat/navigate";
import { api, attempt, callHost, hostView, loadUnifiedUsage } from "@/state/link";
import { useApp } from "@/state/store";
import { exportBotIdForHost } from "@/state/unified";
import { BotAvatar, Button, Chip, EmptyState, Group, IconTile, Label, Loading, Page, ProviderIcon, Row, Segmented, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { limitLine } from "@/features/models/limits";
import { summaryPeriods, type SummaryMeter, usageSummary } from "@/features/usage/summary";
import { useUsageRange } from "@/features/usage/rangeStore";
import { useProviderUsage } from "@/state/providerUsage";
import { useCacheClock, useCacheVisible } from "@/features/chat/useCacheClock";
import { cacheTone, formatCacheShort } from "@/features/chat/cacheWindow";
import {
  chartBars,
  chatSplitSegments,
  COMPARE_CHARTS,
  COMPARE_COLUMNS,
  compareSubtitle,
  compareRows,
  CONTEXT_SORTS,
  type ContextSortKey,
  contextDataStatus,
  contextSplitRows,
  contextSplitSegments,
  count,
  formatContextTokens,
  formatTtft,
  GROUPS,
  hasCost,
  type UsageGroup,
  type Grouping,
  hourLabel,
  outcomes,
  plainMetrics,
  quietColor,
  type Report,
  sortChatContextRows,
  SOURCE_COLORS,
  tabLabel,
  ttftSeries,
  USAGE_TABS,
  type UsageTab,
  bucketLabel,
  newViewId,
  QUICK_SPANS,
  rangeLabel,
  type UsageView,
  type ViewRange,
  viewRange,
  viewRangeLabel,
} from "@/features/usage/view";
import PlansPage, { Limits } from "./Limits";
import { botChips, harnessChips, tokens, type UsageDay, usageDays } from "./computer";
import { Card } from "./shared";

type Range = "1" | "7" | "30" | "90";
const RANGES: { value: Range; label: string }[] = [
  { value: "1", label: "Today" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
];

/** Only the full report remembers a computer filter. Bot and harness IDs belong to one report scope. */
let pickedRange: Range = "7";
let pickedFilters = { scope: "", harness: "", botId: "" };
let pickedTab: UsageTab = "overview";
let pickedHost: string = "all";
let pickedContextSort: ContextSortKey = "context";

const TTFT_CHART_HEIGHT = 76;

// Only the row whose label changes redraws. The charts and the sort stay outside the clock.
function ChatContextRow({ row, index, visible, sort, toneColor }: {
  row: ReturnType<typeof sortChatContextRows>[number];
  index: number;
  visible: boolean;
  sort: ContextSortKey;
  toneColor: (tone: "accent" | "info" | "warning" | "success") => string;
}) {
  const { colors } = useTheme();
  const tabular = { fontVariant: ["tabular-nums"] as ("tabular-nums")[] };
  const cacheNow = useCacheClock(row.cache, visible);
  const mini = chatSplitSegments(row);
  const metricSummary = (row.avgContext !== null ? formatContextTokens(row.avgContext) : "–") + " · " + formatTtft(row.avgFirstTokenMs);
  const cacheLabel = row.cache ? formatCacheShort(row.cache, cacheNow) : "n/a";
  const cTone = cacheTone(row.cache, cacheNow);
  const cacheColor = cTone === "success" ? "success" : cTone === "warning" ? "warning" : "muted";
  const subDetail =
    count(row.turns) +
    (row.turns === 1 ? " turn" : " turns") +
    (row.overheadPct !== null ? " · " + row.overheadPct + "% overhead" : "") +
    (typeof row.coldMisses === "number" ? " · " + count(row.coldMisses) + (row.coldMisses === 1 ? " cold miss" : " cold misses") : "");
  return (
    <Tap
      accessibilityRole="button"
      accessibilityLabel={row.title + ", " + row.botName + ", " + metricSummary + ", cache " + cacheLabel + ", " + subDetail}
      onPress={() => openChat(row.chatId)}
      style={[
        { paddingHorizontal: space.lg, paddingVertical: space.md, gap: 6, minHeight: 64 },
        index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <T variant="subhead" weight="600" numberOfLines={1} style={{ flex: 1 }}>
          {row.title}
          <T variant="subhead" color="muted">
            {" · " + row.botName}
          </T>
        </T>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <T variant="footnote" color={sort === "ttft" || sort === "context" ? "ink" : "muted"} style={tabular}>
            {metricSummary}
          </T>
          <ChevronRight size={16} color={colors.muted} />
        </View>
      </View>
      {mini.length > 0 ? (
        <View style={{ flexDirection: "row", gap: 1.5, height: 5, borderRadius: 999, overflow: "hidden", backgroundColor: colors.sunken }}>
          {mini.map((seg) => (
            <View key={seg.key} style={{ flex: Math.max(0.001, seg.share), height: "100%", backgroundColor: toneColor(seg.tone) }} />
          ))}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <T variant="caption" color="muted" numberOfLines={1} style={[tabular, { flex: 1 }]}>
          {subDetail}
        </T>
        <T variant="caption" color={cacheColor} weight="600" style={tabular}>
          {"cache: " + cacheLabel + (row.ttlMismatch ? " · 5m only" : "")}
        </T>
      </View>
    </Tap>
  );
}

/** Cross-chat Context & TTFT tab (Option 2): 2-up KPIs, stacked 4-part split and Avg TTFT cards, sort picker, and Channels-style chat rows. */
export function ContextTab({ report, days }: { report: UsageReport; days: number }) {
  const { colors } = useTheme();
  const [sort, setSortState] = useState<ContextSortKey>(pickedContextSort);
  const [pickedBucket, setPickedBucket] = useState<number | null>(null);
  const visible = useCacheVisible();
  const setSort = (next: ContextSortKey) => {
    pickedContextSort = next;
    setSortState(next);
  };
  const toneColor = (tone: "accent" | "info" | "warning" | "success") => {
    if (tone === "info") return colors.info;
    if (tone === "warning") return colors.warning;
    if (tone === "success") return colors.success;
    return colors.accent;
  };
  const shared = asReport(report);
  const status = contextDataStatus(shared);
  if (status.isLegacyHost) {
    return (
      <EmptyState
        icon={ChartColumn}
        title="Update your computer"
        text="Update the app on your computer to see cross-chat context and TTFT metrics."
      />
    );
  }
  if (!status.hasAny) {
    return (
      <EmptyState
        icon={ChartColumn}
        title="No context data yet"
        text="Context breakdown and TTFT metrics appear after turns complete in this range."
      />
    );
  }
  const ctx = shared.context!;
  const splitSegments = contextSplitSegments(ctx);
  const splitRows = contextSplitRows(ctx);
  const series = ttftSeries(shared);
  const hourly = report.bucket === "hour";
  const rows = sortChatContextRows(shared.byChatContext ?? [], sort);
  const currentSort = CONTEXT_SORTS.find((opt) => opt.id === sort) ?? CONTEXT_SORTS[0];
  const activeBucket = pickedBucket !== null ? series.buckets[pickedBucket] ?? null : null;
  const avgLineBottom = Math.max(4, Math.min(TTFT_CHART_HEIGHT - 4, Math.round(series.avgShare * TTFT_CHART_HEIGHT)));
  const avgTag = report.range ? "range avg" : days === 1 ? "today avg" : days + "d avg";
  const tabular = { fontVariant: ["tabular-nums"] as ("tabular-nums")[] };
  const mismatchSessions = ctx.ttlMismatchSessions ?? 0;

  return (
    <View style={{ gap: space.lg }}>
      {mismatchSessions > 0 && (
        <Card style={{ gap: 4, borderWidth: 1, borderColor: colors.warning }}>
          <T variant="subhead" weight="600">
            1h prompt cache downgrade detected
          </T>
          <T variant="footnote" color="muted">
            {count(mismatchSessions)} {mismatchSessions === 1 ? "session requested" : "sessions requested"} a 1h prompt cache, but only 5m writes were observed
            {ctx.ttlMismatches?.length ? " (" + ctx.ttlMismatches.slice(0, 3).map((m) => m.model).join(", ") + ")" : ""}.
          </T>
        </Card>
      )}
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Metric
            label="Avg context / turn"
            value={ctx.avgContext !== null ? formatContextTokens(ctx.avgContext) : "–"}
            note={ctx.peakContext !== null ? "peak " + formatContextTokens(ctx.peakContext) : "Not measured"}
          />
          <Metric
            label="Fixed overhead"
            value={ctx.overheadPct !== null ? ctx.overheadPct + "%" : "–"}
            note={ctx.overheadTokens !== null ? formatContextTokens(ctx.overheadTokens) + " / turn" : "Not measured"}
          />
        </View>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Metric
            label="Avg TTFT"
            value={formatTtft(ctx.avgFirstTokenMs)}
            note={ctx.ttftTurns > 0 ? "p50 " + formatTtft(ctx.p50FirstTokenMs) + " · p95 " + formatTtft(ctx.p95FirstTokenMs) : "Not measured"}
          />
          <Metric
            label="Cold misses"
            value={typeof ctx.coldMisses === "number" ? count(ctx.coldMisses) : "–"}
            note={
              mismatchSessions > 0
                ? count(mismatchSessions) + (mismatchSessions === 1 ? " TTL mismatch" : " TTL mismatches")
                : count(ctx.measuredChats) + (ctx.measuredChats === 1 ? " chat" : " chats")
            }
          />
        </View>
      </View>

      <Card style={{ gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <T variant="subhead" weight="600">
            Across {count(ctx.measuredChats)} {ctx.measuredChats === 1 ? "chat" : "chats"}
          </T>
          <T variant="caption" color="muted" style={tabular}>
            {count(ctx.contextTurns)} {ctx.contextTurns === 1 ? "turn" : "turns"}
          </T>
        </View>
        {status.hasContext ? (
          <>
            <View
              style={{ flexDirection: "row", gap: 2, height: 10, borderRadius: 999, overflow: "hidden", backgroundColor: colors.sunken }}
              accessibilityLabel="Context split across chats"
            >
              {splitSegments.map((seg) => (
                <View key={seg.key} style={{ flex: Math.max(0.001, seg.share), height: "100%", backgroundColor: toneColor(seg.tone) }} />
              ))}
            </View>
            <View style={{ gap: space.sm }}>
              {splitRows.map((row) => (
                <View key={row.key} style={{ gap: 5 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1 }}>
                      <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: toneColor(row.tone) }} />
                      <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {row.label}
                      </T>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
                      <T variant="footnote" weight="600" style={tabular}>
                        {formatContextTokens(row.tokens)}
                      </T>
                      <T variant="caption" color="muted" style={[tabular, { minWidth: 30, textAlign: "right" }]}>
                        {row.percent}%
                      </T>
                    </View>
                  </View>
                  <View style={{ height: 4, borderRadius: 999, overflow: "hidden", backgroundColor: colors.line }}>
                    <View
                      style={{
                        width: `${row.tokens > 0 ? Math.max(2, Math.round(row.share * 100)) : 0}%`,
                        height: "100%",
                        borderRadius: 999,
                        backgroundColor: toneColor(row.tone),
                      }}
                    />
                  </View>
                </View>
              ))}
            </View>
          </>
        ) : (
          <T variant="footnote" color="muted">
            No 4-part context breakdowns in this range yet.
          </T>
        )}
      </Card>

      <Card style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <T variant="subhead" weight="600">
            {hourly ? "Avg TTFT by hour" : "Avg TTFT by day"}
          </T>
          {ctx.p95FirstTokenMs !== null && (
            <T variant="caption" color="muted" style={tabular}>
              p95 {formatTtft(ctx.p95FirstTokenMs)}
            </T>
          )}
        </View>
        {series.hasData ? (
          <>
            <View style={{ position: "relative", height: TTFT_CHART_HEIGHT, marginTop: 4 }}>
              <View
                pointerEvents="none"
                style={{ position: "absolute", left: 0, right: 0, bottom: avgLineBottom, borderTopWidth: 1, borderStyle: "dashed", borderColor: colors.muted, zIndex: 1 }}
              />
              <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 3, height: TTFT_CHART_HEIGHT }}>
                {series.buckets.map((bucket, idx) => {
                  const selected = pickedBucket === idx;
                  const barHeight = bucket.hasData ? Math.max(6, Math.round(bucket.share * TTFT_CHART_HEIGHT)) : 3;
                  const bg = bucket.isLatest ? colors.info : bucket.hasData ? (selected ? colors.ink : colors.muted) : colors.line;
                  const opacity = bucket.isLatest ? 1 : bucket.hasData ? (selected ? 0.85 : 0.4) : 0.55;
                  return (
                    <Tap
                      key={bucket.date}
                      style={{ flex: 1, height: "100%", justifyContent: "flex-end" }}
                      hitSlop={4}
                      accessibilityRole="button"
                      accessibilityLabel={bucket.label + ": " + (bucket.hasData ? formatTtft(bucket.avgMs) : "no TTFT samples")}
                      onPress={() => setPickedBucket((cur) => (cur === idx ? null : idx))}
                    >
                      <View style={{ width: "100%", height: barHeight, borderTopLeftRadius: 3, borderTopRightRadius: 3, backgroundColor: bg, opacity }} />
                    </Tap>
                  );
                })}
              </View>
            </View>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm }}>
              <T variant="caption" color="muted">
                {series.buckets[0]?.label ?? ""}
              </T>
              <T variant="caption" color="muted" style={tabular}>
                {activeBucket
                  ? activeBucket.label + ": " + (activeBucket.hasData ? formatTtft(activeBucket.avgMs) : "no samples")
                  : avgTag + " " + formatTtft(series.avgMs)}
              </T>
              <T variant="caption" color="muted">
                {report.range ? (series.buckets[series.buckets.length - 1]?.label ?? "") : "Today"}
              </T>
            </View>
            {ctx.fastestChat && (
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md, paddingTop: space.sm, borderTopWidth: 1, borderTopColor: colors.line }}>
                <T variant="caption" color="muted" numberOfLines={1} style={[tabular, { flex: 1 }]}>
                  Fastest: {ctx.fastestChat.title} ({formatTtft(ctx.fastestChat.avgFirstTokenMs)})
                </T>
                {ctx.slowestChat && (
                  <T variant="caption" color="muted" numberOfLines={1} style={[tabular, { flex: 1, textAlign: "right" }]}>
                    Slowest: {ctx.slowestChat.title} ({formatTtft(ctx.slowestChat.avgFirstTokenMs)})
                  </T>
                )}
              </View>
            )}
          </>
        ) : (
          <T variant="footnote" color="muted">
            No TTFT measurements in this range yet.
          </T>
        )}
      </Card>

      <View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingRight: space.xs }}>
          <Label>By chat</Label>
          <MenuView
            title="Sort by"
            actions={CONTEXT_SORTS.map((opt) => ({
              id: opt.id,
              title: opt.label,
              state: opt.id === sort ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent }) => {
              const next = nativeEvent.event as ContextSortKey;
              if (CONTEXT_SORTS.some((opt) => opt.id === next)) setSort(next);
            }}
            shouldOpenOnLongPress={false}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={"Sort chats by " + currentSort.label}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 6, minHeight: 32 }}
            >
              <T variant="caption" color="muted" weight="600">
                SORT: {currentSort.shortLabel.toUpperCase()}
              </T>
              <ChevronDown size={14} color={colors.muted} />
            </View>
          </MenuView>
        </View>
        {rows.length > 0 ? (
          <Group>
            {rows.map((row, index) => (
              <ChatContextRow key={row.chatId} row={row} index={index} visible={visible} sort={sort} toneColor={toneColor} />
            ))}
          </Group>
        ) : (
          <Card>
            <T variant="footnote" color="muted">
              No chats measured in this range.
            </T>
          </Card>
        )}
      </View>
    </View>
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const localToday = () => {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
};
const asReport = (report: UsageReport) => report as unknown as Report;

type Measure = "turns" | "tokens";
const MEASURES: { value: Measure; label: string }[] = [
  { value: "turns", label: "Turns" },
  { value: "tokens", label: "Tokens" },
];

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <Card style={{ flex: 1, gap: 2, paddingVertical: space.lg }}>
      <View accessible accessibilityLabel={label + ", " + value + (note ? ", " + note : "")}>
        <T variant="footnote" color="muted" numberOfLines={1}>
          {label}
        </T>
        <T variant="title3" numberOfLines={1} adjustsFontSizeToFit>
          {value}
        </T>
        {!!note && (
          <T variant="caption" color="muted" numberOfLines={1}>
            {note}
          </T>
        )}
      </View>
    </Card>
  );
}

/** Turns or tokens per day. Tokens show input with output stacked on top, as on the computer. */
function Chart({ report, days, measure }: { report: UsageReport; days: number; measure: Measure }) {
  const { colors } = useTheme();
  // A custom range comes in its own buckets, by hour or by day, as the computer made them.
  const custom = !!report.range;
  const series: (UsageDay & { label?: string })[] = custom
    ? report.byDay.map((d, i) => ({ time: i, turns: d.turns, input: d.input, output: d.output, label: bucketLabel(d.date) }))
    : usageDays(report, days, localToday());
  const when = (day: UsageDay & { label?: string }) => day.label ?? shortDate.format(day.time);
  days = custom ? series.length : days;
  const amount = (day: UsageDay) => (measure === "turns" ? day.turns : day.input + day.output);
  const max = Math.max(1, ...series.map(amount));
  const busiest = series.reduce((best, day) => (amount(day) > amount(best) ? day : best), series[0]);
  const unit = measure === "turns" ? " turns" : " tokens";
  const summary =
    (measure === "turns" ? "Turns" : "Tokens") + " per day over " + days + " days. " + (amount(busiest) > 0 ? "Busiest: " + when(busiest) + ", " + (measure === "turns" ? busiest.turns : tokens(amount(busiest))) + unit + "." : "Nothing yet.");
  const corner = days > 30 ? 1 : days > 7 ? 3 : 6;
  return (
    <Card style={{ padding: space.lg, gap: space.sm }}>
      <View accessible accessibilityRole="image" accessibilityLabel={summary} style={{ height: 128, flexDirection: "row", alignItems: "flex-end", gap: days > 30 ? 1 : days > 7 ? 3 : 8 }}>
        {series.map((day) => {
          const value = amount(day);
          const height = value > 0 ? Math.max(4, (value / max) * 128) : 3;
          return (
            <View key={day.time} style={{ flex: 1, height, borderRadius: corner, overflow: "hidden", backgroundColor: value > 0 ? colors.accent : colors.line, justifyContent: "flex-start" }}>
              {measure === "tokens" && value > 0 && <View style={{ height: (day.output / value) * height, backgroundColor: colors.ink2 }} />}
            </View>
          );
        })}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <T variant="caption" color="muted">
          {when(series[0])}
        </T>
        {measure === "tokens" && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: colors.accent }} />
            <T variant="caption" color="muted">
              Input
            </T>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: colors.ink2, marginLeft: space.xs }} />
            <T variant="caption" color="muted">
              Output
            </T>
          </View>
        )}
        <T variant="caption" color="muted">
          {custom ? when(series[series.length - 1]) : "Today"}
        </T>
      </View>
    </Card>
  );
}

/** A brand's mark, or a dot in its color. */
function Mark({ mark, color, label, size = 16 }: { mark?: string; color: string; label: string; size?: number }) {
  return mark ? <ProviderIcon provider={mark} name={label} size={size} /> : <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: color }} />;
}

/** One bar per row, in each row's brand color, with its mark and value. */
function Bars({ title, note, bars, empty = "Not recorded for these turns." }: { title: string; note?: string; bars: { key: string; label: string; color: string; mark?: string; share: number; text: string }[]; empty?: string }) {
  const { colors } = useTheme();
  return (
    <Card style={{ padding: space.lg, gap: space.sm }}>
      <T variant="subhead" weight="600">
        {title}
      </T>
      {bars.length ? (
        bars.map((b) => (
          <View key={b.key} accessible accessibilityLabel={b.label + ", " + b.text} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Mark mark={b.mark} color={b.color} label={b.label} />
              <T variant="footnote" style={{ flex: 1 }} numberOfLines={1}>
                {b.label}
              </T>
              <T variant="footnote" weight="600">
                {b.text}
              </T>
            </View>
            <View style={{ height: 8, borderRadius: 4, backgroundColor: colors.line, overflow: "hidden" }}>
              <View style={{ width: `${Math.max(2, b.share * 100)}%`, height: 8, borderRadius: 4, backgroundColor: b.color }} />
            </View>
          </View>
        ))
      ) : (
        <T variant="footnote" color="muted">
          {empty}
        </T>
      )}
      {!!note && (
        <T variant="caption" color="muted">
          {note}
        </T>
      )}
    </Card>
  );
}

function Metrics({ report }: { report: UsageReport }) {
  const items = plainMetrics(asReport(report));
  const pairs = [items.slice(0, 2), items.slice(2, 4), items.slice(4)];
  return (
    <View style={{ gap: space.md }}>
      {pairs.map((pair, i) => (
        <View key={i} style={{ flexDirection: "row", gap: space.md }}>
          {pair.map((m) => (
            <Metric key={m.id} label={m.label} value={m.value} note={m.note || undefined} />
          ))}
        </View>
      ))}
    </View>
  );
}

/** A tab that compares harnesses, models or bots: four bar charts, then a row each with its numbers. */
export function Breakdown({ report, grouping }: { report: UsageReport; grouping: Grouping }) {
  const bots = useBots();
  const rows = compareRows(asReport(report), grouping);
  if (!rows.length) return <EmptyState icon={ChartColumn} title="No turns in this range" />;
  return (
    <>
      {COMPARE_CHARTS.map((chart) => {
        const column = COMPARE_COLUMNS.find((c) => c.id === chart.id)!;
        return <Bars key={chart.id} title={chart.title} note={chart.note} bars={chartBars(rows, column.measure!, column.value)} />;
      })}
      <View>
        <Label>{"Compare " + grouping}</Label>
        <Group>
          {rows.map((row) => (
            <Row
              key={row.key}
              leading={grouping === "bots" ? <BotAvatar bot={bots.find((bot) => bot.id === row.key) ?? { id: row.key }} size={32} badge={false} /> : <Mark mark={row.mark} color={row.color} label={row.label} size={24} />}
              title={row.label}
              subtitle={compareSubtitle(row.totals, grouping)}
              subtitleLines={grouping === "harnesses" ? 4 : 2}
              value={COMPARE_COLUMNS[3].value(row.totals)}
            />
          ))}
        </Group>
      </View>
    </>
  );
}

/** How turns ended, where they came from and when. */
function Activity({ report }: { report: UsageReport }) {
  const { colors } = useTheme();
  const segments = outcomes(asReport(report).totals);
  const all = segments.reduce((sum, s) => sum + s.amount, 0);
  const sources = report.bySource ?? [];
  const peak = Math.max(1, ...sources.map((s) => s.turns));
  const hours = report.byHour ?? [];
  const hourPeak = Math.max(1, ...hours.map((h) => h.turns));
  const busiest = hours.reduce((best, h) => (h.turns > (best?.turns ?? 0) ? h : best), hours[0]);
  return (
    <>
      <Card style={{ padding: space.lg, gap: space.sm }}>
        <T variant="subhead" weight="600">
          How turns ended
        </T>
        {all ? (
          <>
            <View style={{ flexDirection: "row", height: 12, borderRadius: 6, overflow: "hidden" }} accessible accessibilityLabel={segments.map((s) => s.label + " " + s.amount).join(", ")}>
              {segments.map((s) => (
                <View key={s.id} style={{ flex: s.amount, backgroundColor: s.color }} />
              ))}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
              {segments.map((s) => (
                <View key={s.id} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: s.color }} />
                  <T variant="caption" color="muted">
                    {s.label + " " + count(s.amount)}
                  </T>
                </View>
              ))}
            </View>
          </>
        ) : (
          <T variant="footnote" color="muted">
            {report.totals.turns ? "Update the app on your computer to see this." : "No turns in this range."}
          </T>
        )}
      </Card>
      <Bars title="Where turns came from" empty="No turns in this range." bars={sources.map((s) => ({ key: s.source, label: s.label, color: SOURCE_COLORS[s.source] ?? quietColor(s.source), share: s.turns / peak, text: count(s.turns) }))} />
      <Card style={{ padding: space.lg, gap: space.sm }}>
        <T variant="subhead" weight="600">
          Busiest hours
        </T>
        {hours.length ? (
          <>
            <View accessible accessibilityRole="image" accessibilityLabel={busiest?.turns ? "Busiest at " + hourLabel(busiest.hour) + ", " + busiest.turns + " turns" : "No turns yet"} style={{ height: 80, flexDirection: "row", alignItems: "flex-end", gap: 2 }}>
              {hours.map((h) => (
                <View key={h.hour} style={{ flex: 1, height: h.turns ? Math.max(3, (h.turns / hourPeak) * 80) : 2, borderRadius: 2, backgroundColor: h.turns ? "#548376" : colors.line }} />
              ))}
            </View>
            <View style={{ flexDirection: "row", justifyContent: "space-between" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {["12a", "6a", "12p", "6p", "11p"].map((label) => (
                <T key={label} variant="caption" color="muted">
                  {label}
                </T>
              ))}
            </View>
          </>
        ) : (
          <T variant="footnote" color="muted">
            Update the app on your computer to see this.
          </T>
        )}
      </Card>
    </>
  );
}

/** Calm host filter menu for Unified mode: defaults to All computers, or lets you filter to one computer. */
function HostFilterMenu({
  hosts,
  value,
  allowAll,
  onChange,
}: {
  hosts: { id: string; name: string; online: boolean }[];
  value: string;
  allowAll: boolean;
  onChange: (next: string) => void;
}) {
  const { colors } = useTheme();
  const active = value === "all" && allowAll ? "All computers" : (hosts.find((h) => h.id === value)?.name ?? hosts[0]?.name ?? "Computer");
  const actions = [
    ...(allowAll
      ? [
          {
            id: "all",
            title: "All computers",
            subtitle: `${hosts.length} in unified view`,
            state: value === "all" ? ("on" as const) : ("off" as const),
          },
        ]
      : []),
    ...hosts.map((h) => ({
      id: h.id,
      title: h.name,
      subtitle: h.online ? "Connected" : "Offline",
      state: value === h.id ? ("on" as const) : ("off" as const),
    })),
  ];
  return (
    <MenuView
      title="Computer"
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const next = nativeEvent.event;
        if (next === "all" || hosts.some((h) => h.id === next)) onChange(next);
      }}
      shouldOpenOnLongPress={false}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={"Computer: " + active}
        accessibilityHint="Opens a menu to view all computers together or filter to one"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingVertical: space.sm,
          paddingHorizontal: space.md,
          borderRadius: 10,
          backgroundColor: colors.surface,
          borderWidth: 1,
          borderColor: colors.line,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1 }}>
          <Monitor size={15} color={colors.muted} />
          <T variant="footnote" color="muted">
            Computer
          </T>
          <T variant="footnote" weight="600" style={{ flex: 1 }}>
            {active}
          </T>
        </View>
        <ChevronDown size={15} color={colors.muted} />
      </View>
    </MenuView>
  );
}

/** Saved views: open one, save what is open now, or delete one (with a yes). Synced to every device. */
function ViewsMenu({ views, onOpen, onSave, onDelete }: { views: UsageView[]; onOpen: (view: UsageView) => void; onSave: () => void; onDelete: (view: UsageView) => void }) {
  const { colors } = useTheme();
  return (
    <MenuView
      title="Saved views"
      actions={[
        ...views.map((v) => ({ id: "open:" + v.id, title: v.name, subtitle: [tabLabel(v.tab), viewRangeLabel(v.range), v.harness ?? "All harnesses"].join(" · ") })),
        { id: "save", title: "Save this view…", image: "plus" },
        ...(views.length ? [{ id: "delete", title: "Delete a view", image: "trash", attributes: { destructive: true }, subactions: views.map((v) => ({ id: "delete:" + v.id, title: v.name, attributes: { destructive: true } })) }] : []),
      ]}
      onPressAction={({ nativeEvent }) => {
        const id = nativeEvent.event;
        if (id === "save") return onSave();
        const view = views.find((v) => id === "open:" + v.id || id === "delete:" + v.id);
        if (!view) return;
        if (id.startsWith("delete:")) onDelete(view);
        else onOpen(view);
      }}
      shouldOpenOnLongPress={false}
    >
      <View accessible accessibilityRole="button" accessibilityLabel={"Saved views" + (views.length ? ", " + views.length : "")}>
        <Card style={{ paddingVertical: space.md, paddingHorizontal: space.md, alignItems: "center", justifyContent: "center" }}>
          <Bookmark size={19} color={colors.ink} strokeWidth={2.2} />
        </Card>
      </View>
    </MenuView>
  );
}

/** The tab menu: a button with the tab's name that opens the native menu of tabs. */
function TabMenu({ tab, onChange }: { tab: UsageTab; onChange: (tab: UsageTab) => void }) {
  const { colors } = useTheme();
  return (
    <MenuView
      title="Usage"
      actions={USAGE_TABS.map((t) => ({ id: t.id, title: t.label, state: t.id === tab ? ("on" as const) : ("off" as const) }))}
      onPressAction={({ nativeEvent }) => USAGE_TABS.some((t) => t.id === nativeEvent.event) && onChange(nativeEvent.event as UsageTab)}
      shouldOpenOnLongPress={false}
    >
      {/* A plain view, as the app's other menus have: a pressable here would take the touch from the menu. */}
      <View accessible accessibilityRole="button" accessibilityLabel={"Section, " + tabLabel(tab)} accessibilityHint="Opens the list of sections">
        <Card style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: space.md, paddingHorizontal: space.lg }}>
          <T variant="headline" style={{ flexShrink: 1 }}>{tabLabel(tab)}</T>
          <ChevronDown size={18} color={colors.muted} strokeWidth={2.4} />
        </Card>
      </View>
    </MenuView>
  );
}

function PeriodPicker({ options, value, onChange }: {
  options: { value: Range | "custom"; label: string }[];
  value: Range | "custom";
  onChange: (value: Range | "custom") => void;
}) {
  const { width, fontScale } = useWindowDimensions();
  const { type } = useTheme();
  // Segments have equal widths and single-line labels. Leave room for "30 days" in each one.
  if (width - 2 * space.lg >= options.length * 4.5 * type.subhead.fontSize * fontScale) {
    return <Segmented options={options} value={value} onChange={onChange} />;
  }
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {options.map((option) => (
        <Chip key={option.value} label={option.label} selected={value === option.value} onPress={() => onChange(option.value)} />
      ))}
    </View>
  );
}

/** One of input and output: its tokens, and a meter of its share of the period's tokens. */
function SummaryMeterRow({ meter, first }: { meter: SummaryMeter; first: boolean }) {
  const { colors } = useTheme();
  const tabular = { fontVariant: ["tabular-nums"] as "tabular-nums"[] };
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={meter.label}
      accessibilityValue={{ min: 0, max: 100, now: meter.percent, text: meter.valueText }}
      style={[{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: 6 }, !first && { borderTopWidth: 1, borderTopColor: colors.line }]}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", columnGap: space.sm }}>
        <T variant="callout" weight="600">
          {meter.label}
        </T>
        <T variant="callout" weight="600" style={tabular}>
          {meter.value}
        </T>
      </View>
      <View style={{ height: 6, borderRadius: 3, overflow: "hidden", backgroundColor: colors.sunken }}>
        <View style={{ width: `${meter.percent}%`, height: "100%", borderRadius: 3, backgroundColor: meter.id === "input" ? colors.accent : colors.ink2 }} />
      </View>
      <T variant="caption" color="muted">
        {meter.note + " · " + meter.percent + "% of tokens"}
      </T>
    </View>
  );
}

/**
 * Settings › Usage: the compact summary. Today, 7 days and 30 days; input and output with meters;
 * the context window and the warmest cache where the computer measures them; then Plans & limits on
 * its own page and the full report (`/settings/usage-report`) with its filters, views and export.
 */
export default function Usage({ dock = false }: { dock?: boolean } = {}) {
  const { tab } = useLocalSearchParams<{ tab?: string }>();
  const host = useApp((s) => s.unified ? s.settingsHostId ?? s.pairing?.serverId : null);
  const primary = useApp((s) => s.pairing?.serverId);
  const member = useHostMember(host);
  if (member) return <Page destination tab={dock} title="Usage"><EmptyState title="Only the owner can see usage" /></Page>;
  return !dock && tab === "limits" ? <PlansPage /> : <UsageSummary key={host ?? primary} host={host} dock={dock} />;
}

function UsageSummary({ host, dock }: { host?: string | null; dock: boolean }) {
  const online = useOnline();
  const costReports = useHostCapability("usage-cost-v2", host);
  const { set: setCustom } = useUsageRange();
  const periods = summaryPeriods(costReports);
  const [picked, setPicked] = useState<Range>(pickedRange);
  const period = periods.some((p) => String(p.days) === picked) ? picked : "7";
  const days = Number(period);
  const [tries, setTries] = useState(0);
  const [loaded, setLoaded] = useState<{ period: Range; tries: number; report: UsageReport; at: number }>();
  const [failed, setFailed] = useState(false);
  const [pulling, setPulling] = useState(false);
  const visible = useCacheVisible();
  const limits = useProviderUsage(host, visible);
  useEffect(() => {
    if (!online || !visible) return;
    let live = true;
    setFailed(false);
    void loadUnifiedUsage(days, undefined, host ?? undefined).then(
      (answer) => {
        if (!live) return;
        if (answer.report) setLoaded({ period, tries, report: answer.report, at: Date.now() });
        else setFailed(true);
      },
      () => { if (live) setFailed(true); },
    ).finally(() => { if (live) setPulling(false); });
    return () => {
      live = false;
    };
  }, [online, visible, period, days, host, tries]);
  const shown = loaded?.period === period ? loaded : undefined;
  const report = shown?.report;
  const stale = !!shown && (!online || failed || shown.tries !== tries);
  const first = useMemo(() => report ? usageSummary(asReport(report)) : undefined, [report]);
  const now = useCacheClock(first?.cache?.state, visible && !!first?.cache?.live);
  const summary = report && first?.cache?.live ? usageSummary(asReport(report), now) : first;
  const pick = (next: Range) => {
    pickedRange = next;
    setPicked(next);
    // The full report opens on the same period.
    setCustom(null);
  };
  const openReport = (tab?: UsageTab) => {
    if (tab) pickedTab = tab;
    else if (pickedTab === "limits") pickedTab = "overview";
    router.push("/settings/usage-report");
  };
  const pull = async () => {
    setPulling(true);
    setTries((n) => n + 1);
    if (limits.supported) await limits.refresh();
  };
  const plan = limits.items?.find((item) => limitLine(item));
  const plansLine = limits.supported === false ? "Update the app on your computer" : limits.error ? "Couldn't refresh limits" : plan ? `${plan.name || plan.provider} · ${limitLine(plan)}` : undefined;
  return (
    <Page destination tab={dock} title="Usage" viewKey={period} onRefresh={online ? pull : undefined} refreshing={pulling} pinned={
      <Segmented options={periods.map((p) => ({ value: String(p.days) as Range, label: p.label }))} value={period} onChange={pick} />
    }>
      {!summary ? (
        !online ? (
          <EmptyState icon={ChartColumn} title="Can't reach your computer" text="Usage is read from your computer." />
        ) : failed ? (
          <EmptyState icon={ChartColumn} title="Couldn't load usage" action="Try again" onAction={() => setTries((n) => n + 1)} />
        ) : (
          <Loading />
        )
      ) : (
        <>
          <View>
            <Label>Tokens</Label>
            {stale && (
              <T variant="footnote" color="muted" style={{ marginBottom: space.sm, paddingHorizontal: space.xs }} accessibilityLiveRegion="polite">
                {online && !failed ? "Updating…" : (online ? "Couldn't update" : "Offline") + " · last read " + new Date(shown.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              </T>
            )}
            <Group>
              {summary.meters.length ? (
                summary.meters.map((meter, index) => <SummaryMeterRow key={meter.id} meter={meter} first={index === 0} />)
              ) : (
                <View style={{ padding: space.lg }}>
                  <T variant="subhead" color="muted">
                    {summary.message}
                  </T>
                </View>
              )}
            </Group>
          </View>
          {(summary.context || summary.cache) && (
            <View>
              <Label>Context and cache</Label>
              <Group>
                {summary.context && (
                  <Row leading={<IconTile icon={Gauge} />} title="Context window" titleLines={0} subtitle={summary.context.value + " per turn · " + summary.context.note} subtitleLines={0} chevron onPress={() => openReport("context")} />
                )}
                {summary.cache && (
                  <Row leading={<IconTile icon={Clock3} />} title="Cache" titleLines={0} subtitle={summary.cache.value + " · " + summary.cache.note} subtitleLines={0} chevron onPress={() => openReport("context")} />
                )}
              </Group>
            </View>
          )}
        </>
      )}
      <View>
        <Label>Plans</Label>
        <Group>
          <Row leading={<IconTile icon={CreditCard} />} title="Plans & limits" titleLines={0} subtitle={plansLine} subtitleLines={0} chevron onPress={() => router.push("/settings/limits")} />
        </Group>
      </View>
      <Group>
        <Row leading={<IconTile icon={FileChartColumn} />} title="Full report" titleLines={0} subtitle="Cost, harnesses, models, bots, activity and export" subtitleLines={0} chevron onPress={() => openReport()} />
      </Group>
    </Page>
  );
}

/**
 * The full report (`/settings/usage-report`), in sections picked from a menu (the computer shows them
 * as tabs): Overview, harnesses, models and bots compared, Activity, and plans and limits. The range
 * and harness narrow every one.
 */
export function FullReport() {
  const member = useHostMember();
  return member ? <Page title="Usage report"><EmptyState title="Only the owner can see usage" /></Page> : <ReportPage />;
}

function ReportPage() {
  const online = useOnline();
  const unified = useApp((s) => s.unified);
  const storeUnifiedHosts = useApp((s) => s.unifiedHosts);
  const settingsHost = useApp((s) => s.settingsHostId);
  const currentPairing = useApp((s) => s.pairing);
  const unifiedHosts = unified
    ? storeUnifiedHosts
        .filter((h) => h.included)
        .map((h) => {
          const { pairing, parts } = hostView(h.id);
          const member = !!h.member || !!pairing?.member || parts.meta?.you?.kind === "member";
          return { id: h.id, name: h.name || "Computer", online: h.state === "online", member, capabilities: parts.meta?.capabilities };
        })
    : [];
  const multiHost = unifiedHosts.length > 1;
  const [hostFilter, setHostFilterState] = useState(pickedHost);
  const pickHost = (next: string) => {
    pickedHost = next;
    setHostFilterState(next);
  };
  // Keep hostFilter valid if computers are paired/removed/excluded while open.
  const selected = multiHost ? unifiedHosts.find((h) => h.id === hostFilter) : undefined;
  const effectiveHostFilter = selected?.id ?? "all";
  // The aggregate can only offer periods all participating computers understand.
  const owners = unifiedHosts.filter((h) => !h.member);
  const aggregate = multiHost && !selected;
  const limitsHost = selected?.id ?? (unified ? settingsHost ?? currentPairing?.serverId : undefined);
  const hostCost = useHostCapability("usage-cost-v2", limitsHost);
  const hostRange = useHostCapability("usage-range-v1", limitsHost);
  const costReports = aggregate ? owners.length > 0 && owners.every((h) => h.capabilities?.includes("usage-cost-v2")) : hostCost;
  const canRange = aggregate ? owners.length > 0 && owners.every((h) => h.capabilities?.includes("usage-range-v1")) : hostRange;
  const scope = JSON.stringify([currentPairing?.serverId, effectiveHostFilter, owners.map((h) => h.id)]);
  const [requestedRange, setRangeState] = useState<Range>(pickedRange);
  const range = requestedRange === "1" && !costReports ? "7" : requestedRange;
  const setRange = (next: Range) => {
    pickedRange = next;
    setRangeState(next);
  };
  const [group, setGroup] = useState<UsageGroup>("day");
  const { value: models } = useModelsFor(selected?.id);
  // Usage counts a model by its concrete id; an alias's catalog entry ("opus") names it too.
  const modelName = (id: string, provider?: string) => (models?.find((m) => m.id === id && (!provider || m.provider === provider)) ?? models?.find((m) => m.resolvedModel === id && (!provider || m.provider === provider)))?.name ?? id;
  const [measure, setMeasure] = useState<Measure>("turns");
  const [filters, setFilters] = useState(pickedFilters);
  const harness = filters.scope === scope ? filters.harness : "";
  const activeBot = costReports && filters.scope === scope ? filters.botId : "";
  const [tab, setTabState] = useState<UsageTab>(pickedTab);
  const pickFilters = (harness: string, botId: string) => {
    pickedFilters = { scope, harness, botId };
    setFilters(pickedFilters);
  };
  const pick = (id: string) => pickFilters(id, activeBot);
  const pickBot = (id: string) => pickFilters(harness, id);
  const setTab = (next: UsageTab) => {
    pickedTab = next;
    setTabState(next);
  };
  // A custom range (picked on the range sheet) takes the place of the days.
  const { range: requestedCustom, last: span, set: setCustom } = useUsageRange();
  const custom = canRange ? requestedCustom : null;
  const grouped = costReports && group !== "day";
  const filter =
    harness || activeBot || custom || grouped
      ? { ...(harness && { harness }), ...(activeBot && { botId: activeBot }), ...(custom && { range: custom }), ...(grouped && { group }) }
      : undefined;
  const settings = useSettings();
  const views: UsageView[] = (settings?.usageViews as UsageView[] | undefined) ?? [];
  const prompt = useTextPrompt();
  const currentView: Omit<UsageView, "id" | "name"> = { tab, ...(harness && { harness }), range: custom ? (span ? { last: span } : custom) : ({ days: Number(range) } as ViewRange) };
  const saveViews = (next: UsageView[]) => void attempt(api.setPreferences({ usageViews: next } as never));
  const openView = (view: UsageView) => {
    setTab(view.tab);
    pick(view.harness ?? "");
    const r = viewRange(view.range);
    if (r && canRange) setCustom(r, "last" in view.range ? view.range.last : null);
    else {
      setCustom(null);
      setRange("days" in view.range ? String(view.range.days) as Range : "7");
    }
  };
  const [tries, setTries] = useState(0);
  const [result, setResult] = useState<{ key: string; scope: string; report?: UsageReport; failedHosts?: string[] }>();
  const days = Number(range);
  const ranges = costReports ? RANGES : RANGES.filter((r) => r.value !== "1");
  const key = JSON.stringify([scope, owners.map((h) => h.online), costReports, canRange, days, filter, tries]);
  // Keep chips during a same-computer refresh, never across a computer or pool change.
  const filterReport = result?.scope === scope ? result.report : undefined;
  const hostMember = useHostMember(limitsHost);
  const member = hostMember || !!selected?.member;
  const limits = useProviderUsage(limitsHost, !member);
  const [pulling, setPulling] = useState(false);
  // The export menu ("usage-export-v1"); an older computer only hands over the CSV of every turn.
  const exportHostId = limitsHost;
  const canExport = useHostCapability("files-v1", exportHostId);
  const canExportMore = useHostCapability("usage-export-v1", exportHostId);
  const [exporting, setExporting] = useState(false);
  const exportHostName = exportHostId ? unifiedHosts.find((h) => h.id === exportHostId)?.name : undefined;
  const exportFile = async () => {
    if (canExportMore) {
      const label = harness ? (filterReport?.harnesses?.find((h) => h.id === harness)?.label ?? harness) : "";
      const rawExportBot = filterReport?.bots
        ? exportBotIdForHost(activeBot, { exportHostId, primaryId: currentPairing?.serverId })
        : "";
      const exportBotLabel = rawExportBot
        ? (filterReport?.bots?.find((b) => b.id === activeBot)?.name ?? filterReport?.byBot.find((b) => b.botId === activeBot)?.name ?? rawExportBot)
        : "";
      router.push({
        pathname: "/settings/usage-export",
        params: {
          days: String(days),
          tab,
          ...(harness && { harness, harnessLabel: label }),
          ...(rawExportBot && { botId: rawExportBot, botLabel: exportBotLabel }),
          ...(custom && { from: String(custom.from), to: String(custom.to) }),
          ...(exportHostId && { hostId: exportHostId, ...(exportHostName && { hostName: exportHostName }) }),
        },
      });
      return;
    }
    setExporting(true);
    const exportDays = custom && days === 1 ? 7 : days;
    const legacyFilter = harness || custom ? { ...(harness && { harness }), ...(custom && { range: custom }) } : undefined;
    const req = exportHostId
      ? callHost<import("@/link/types").SharedFile>(exportHostId, "exportUsageText", ...(legacyFilter ? [exportDays, legacyFilter] : [exportDays]))
      : legacyFilter
        ? api.exportUsageText(exportDays, legacyFilter)
        : api.exportUsageText(exportDays);
    await shareFrom(req, "Exported.");
    setExporting(false);
  };
  // Pulling down reads both again: the providers' limits and the report.
  const pull = async () => {
    setPulling(true);
    setTries((n) => n + 1);
    if (!member && limits.supported) await limits.refresh();
    setPulling(false);
  };

  useEffect(() => {
    if (!online || member) return;
    let live = true;
    // In Unified mode with multiple computers, merge all connected hosts by default (or query the filtered host directly).
    void attempt(loadUnifiedUsage(days, filter, effectiveHostFilter)).then((loadedUsage) => {
      if (!live) return;
      const report = loadedUsage?.report;
      // A computer from before the harness filter answers for every harness: the choice goes.
      if (report && ((harness && !report.harnesses) || (activeBot && !report.bots && !report.botId))) {
        pickFilters(report.harnesses ? harness : "", report.bots || report.botId ? activeBot : "");
      }
      // One from before custom ranges answers for the days: the range goes.
      if (custom && report && !report.range) setCustom(null);
      setResult({ key, scope, report, failedHosts: loadedUsage?.failedHosts });
    });
    return () => {
      live = false;
    };
  }, [online, member, days, key]);

  const loaded = result?.key === key ? result : undefined;
  const report = loaded?.report;
  const failedHosts = loaded?.failedHosts ?? [];
  const totals = report?.totals;
  const chips = harnessChips(filterReport, harness);
  const botFilterChips = costReports ? botChips(filterReport, activeBot) : [];
  const exportButton = (
    <View style={{ gap: space.sm }}>
      <Button title={canExportMore ? "Export…" : "Export CSV"} icon={Download} variant="secondary" loading={exporting} disabled={!canExport || !online || (tab !== "limits" && !totals?.turns)} onPress={() => void exportFile()} />
      {!canExport && (
        <T variant="footnote" color="muted" center>
          Update the app on your computer
        </T>
      )}
    </View>
  );

  return (
    <Page viewKey={tab} onRefresh={online ? pull : undefined} refreshing={pulling} pinned={
      <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
        <View style={{ flex: 1 }}>
          <TabMenu tab={tab} onChange={setTab} />
        </View>
        <ViewsMenu
          views={views}
          onOpen={openView}
          onSave={() =>
            prompt.ask({
              title: "Save this view",
              message: [tabLabel(tab), viewRangeLabel(currentView.range), harness || "All harnesses"].join(" · "),
              confirm: "Save",
              onSubmit: (name) => saveViews([...views, { id: newViewId(), name: name.slice(0, 60), ...currentView }]),
            })
          }
          onDelete={(view) =>
            Alert.alert("Delete \u201c" + view.name + "\u201d?", "This removes the saved view from all your devices.", [
              { text: "Cancel", style: "cancel" },
              { text: "Delete", style: "destructive", onPress: () => saveViews(views.filter((v) => v.id !== view.id)) },
            ])
          }
        />
      </View>
    }>
      <Stack.Screen options={{ title: "Usage report", headerTitle: "Usage report" }} />
      {prompt.node}
      {multiHost && (
        <HostFilterMenu
          hosts={unifiedHosts}
          value={tab === "limits" ? (limitsHost ?? unifiedHosts[0]?.id ?? "all") : effectiveHostFilter}
          allowAll={tab !== "limits"}
          onChange={pickHost}
        />
      )}
      {multiHost && tab !== "limits" && failedHosts.length > 0 && (
        <T variant="footnote" color="muted">
          Offline and omitted: {failedHosts.join(", ")}
        </T>
      )}
      {member ? (
        <EmptyState title={tab === "limits" ? "Only the owner can see plans and limits" : "Only the owner can see usage"} />
      ) : tab === "limits" ? (
        <>
          <Limits view={limits} />
          {limits.supported && canExportMore && exportButton}
        </>
      ) : (
        <>
          <View style={{ gap: space.sm }}>
            <PeriodPicker
              options={canRange ? [...ranges, { value: "custom", label: "Custom" }] : ranges}
              value={custom ? "custom" : range}
              onChange={(next) => {
                if (next === "custom") return router.push("/settings/usage-range");
                setCustom(null);
                setRange(next);
              }}
            />
            {!!custom && (
              <Row
                leading={<CalendarRange size={18} />}
                title={span ? "Last " + (QUICK_SPANS.find((q) => q.ms === span)?.label.replace(/^Last /, "") ?? rangeLabel(custom)) : rangeLabel(custom)}
                subtitle="Custom range · tap to change"
                chevron
                onPress={() => router.push("/settings/usage-range")}
              />
            )}
          </View>
          {costReports && tab === "overview" && <Segmented options={GROUPS.map((g) => ({ value: g.id, label: g.label }))} value={group} onChange={setGroup} />}
          {chips.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel="Harness" contentContainerStyle={{ gap: space.sm }}>
              {chips.map((chip) => (
                <Chip key={chip.id || "all"} label={chip.label} selected={chip.id === harness} onPress={() => pick(chip.id)} />
              ))}
            </ScrollView>
          )}
          {botFilterChips.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel="Bot" contentContainerStyle={{ gap: space.sm }}>
              {botFilterChips.map((chip) => (
                <Chip key={chip.id || "all"} label={chip.label} selected={chip.id === activeBot} onPress={() => pickBot(chip.id)} />
              ))}
            </ScrollView>
          )}
          {!loaded ? (
            <Loading />
          ) : !report || !totals ? (
            <EmptyState icon={ChartColumn} title="Couldn't load usage" action="Try again" onAction={() => setTries((n) => n + 1)} />
          ) : (
            <>
              {tab === "overview" && (
                <>
                  {hasCost(asReport(report)) && <BillingFigures report={report} />}
                  <Metrics report={report} />
                  <DecisionFigures report={report} />
                  {hasCost(asReport(report)) && <PriceChart report={report} />}
                  {hasCost(asReport(report)) && <CostBreakdown report={report} modelName={modelName} />}
                  <View style={{ gap: space.md }}>
                    <Segmented options={MEASURES} value={measure} onChange={setMeasure} />
                    <Chart report={report} days={days} measure={measure} />
                  </View>
                  {(() => {
                    const rows = compareRows(asReport(report), "harnesses");
                    const column = COMPARE_COLUMNS.find((c) => c.id === "cache")!;
                    return rows.length > 0 ? <Bars title="Cache hit rate by harness" bars={chartBars(rows, column.measure!, column.value)} /> : null;
                  })()}
                </>
              )}
              {tab === "context" && <ContextTab report={report} days={days} />}
              {(tab === "harnesses" || tab === "models" || tab === "bots") && <Breakdown report={report} grouping={tab} />}
              {tab === "activity" && <Activity report={report} />}
              {exportButton}
            </>
          )}
        </>
      )}
    </Page>
  );
}

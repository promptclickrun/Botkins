import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Bookmark, CalendarRange, ChartColumn, ChevronDown, Download, Monitor } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import type { UsageReport } from "@/link/types";
import { shareFrom } from "@/state/files";
import { useBots, useCapability, useModels, useOnline, useSettings } from "@/state/hooks";
import { BillingFigures, CostBreakdown, DecisionFigures, PriceChart } from "@/features/usage/Cost";
import { api, attempt, callHost, loadUnifiedUsage } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, Button, Chip, EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, Segmented, space, T, useTextPrompt, useTheme } from "@/ui";
import { Alert } from "react-native";
import { useUsageRange } from "@/features/usage/rangeStore";
import { useProviderUsage } from "@/state/providerUsage";
import {
  chartBars,
  COMPARE_CHARTS,
  COMPARE_COLUMNS,
  compareSubtitle,
  compareRows,
  count,
  GROUPS,
  hasCost,
  type UsageGroup,
  type Grouping,
  hourLabel,
  outcomes,
  plainMetrics,
  quietColor,
  type Report,
  SOURCE_COLORS,
  tabLabel,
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
import { Limits } from "./Limits";
import { harnessChips, tokens, type UsageDay, usageDays } from "./computer";
import { Card } from "./shared";

type Range = "1" | "7" | "30" | "90";
const RANGES: { value: Range; label: string }[] = [
  { value: "1", label: "Today" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
];

/** The harness, tab and host filter picked on Usage, kept while the app is open. */
let pickedHarness = "";
let pickedTab: UsageTab = "overview";
let pickedHost: string = "all";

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
          <T variant="footnote" weight="600" numberOfLines={1} style={{ flex: 1 }}>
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
          <T variant="headline">{tabLabel(tab)}</T>
          <ChevronDown size={18} color={colors.muted} strokeWidth={2.4} />
        </Card>
      </View>
    </MenuView>
  );
}

/**
 * Usage in sections, picked from a menu (the computer shows them as tabs): Overview, harnesses,
 * models and bots compared, Activity, and plans and limits. The range and harness narrow every one.
 */
export default function Usage() {
  const online = useOnline();
  const unified = useApp((s) => s.unified);
  const storeUnifiedHosts = useApp((s) => s.unifiedHosts);
  const settingsHostPref = usePrefs((s) => s.settingsHost);
  const currentPairing = useApp((s) => s.pairing);
  const unifiedHosts = unified
    ? storeUnifiedHosts
        .filter((h) => h.included)
        .map((h) => ({ id: h.id, name: h.name || "Computer", online: h.state === "online" }))
    : [];
  const multiHost = unifiedHosts.length > 1;
  const [hostFilter, setHostFilterState] = useState<string>(() => (pickedHost === "all" || unifiedHosts.some((h) => h.id === pickedHost) ? pickedHost : "all"));
  const pickHost = (next: string) => {
    pickedHost = next;
    setHostFilterState(next);
  };
  // Keep hostFilter valid if computers are paired/removed/excluded while open.
  const effectiveHostFilter = !multiHost ? "all" : hostFilter === "all" || unifiedHosts.some((h) => h.id === hostFilter) ? hostFilter : "all";
  // Plans & limits are per-computer accounts; when "All computers" is active, target settingsHost or primary host.
  const limitsHost = multiHost
    ? effectiveHostFilter !== "all"
      ? effectiveHostFilter
      : unifiedHosts.some((h) => h.id === settingsHostPref)
        ? settingsHostPref!
        : (currentPairing?.serverId ?? unifiedHosts[0]?.id ?? null)
    : undefined;
  const [range, setRange] = useState<Range>("7");
  const [group, setGroup] = useState<UsageGroup>("day");
  // The cost reports ("usage-cost-v2"): Today, groups and the FinOps sections. An older computer has none of them.
  const costReports = useCapability("usage-cost-v2");
  const models = useModels();
  // Usage counts a model by its concrete id; an alias's catalog entry ("opus") names it too.
  const modelName = (id: string, provider?: string) => (models?.find((m) => m.id === id && (!provider || m.provider === provider)) ?? models?.find((m) => m.resolvedModel === id && (!provider || m.provider === provider)))?.name ?? id;
  const [measure, setMeasure] = useState<Measure>("turns");
  const [harness, setHarness] = useState(pickedHarness);
  const [tab, setTabState] = useState<UsageTab>(pickedTab);
  const pick = (id: string) => {
    pickedHarness = id;
    setHarness(id);
  };
  const setTab = (next: UsageTab) => {
    pickedTab = next;
    setTabState(next);
  };
  // A custom range (picked on the range sheet) takes the place of the days.
  const { range: custom, last: span, set: setCustom } = useUsageRange();
  const canRange = useCapability("usage-range-v1");
  const grouped = costReports && group !== "day";
  const filter = harness || custom || grouped ? { ...(harness && { harness }), ...(custom && { range: custom }), ...(grouped && { group }) } : undefined;
  const settings = useSettings();
  const views: UsageView[] = (settings?.usageViews as UsageView[] | undefined) ?? [];
  const prompt = useTextPrompt();
  const currentView: Omit<UsageView, "id" | "name"> = { tab, ...(harness && { harness }), range: custom ? (span ? { last: span } : custom) : ({ days: Number(range) } as ViewRange) };
  const saveViews = (next: UsageView[]) => void attempt(api.setPreferences({ usageViews: next } as never));
  const openView = (view: UsageView) => {
    setTab(view.tab);
    pick(view.harness ?? "");
    const r = viewRange(view.range);
    if (r) setCustom(r, "last" in view.range ? view.range.last : null);
    else {
      setCustom(null);
      setRange(String((view.range as { days: number }).days) as Range);
    }
  };
  const [tries, setTries] = useState(0);
  const [result, setResult] = useState<{ key: string; report?: UsageReport; failedHosts?: string[] }>();
  const [last, setLast] = useState<UsageReport>();
  const days = Number(range);
  const ranges = costReports ? RANGES : RANGES.filter((r) => r.value !== "1");
  const poolSig = multiHost ? unifiedHosts.map((h) => h.id + ":" + (h.online ? "1" : "0")).join(",") : (currentPairing?.serverId ?? "");
  const key = (custom ? custom.from + "-" + custom.to : range) + ":" + harness + ":" + group + ":" + effectiveHostFilter + ":" + poolSig + ":" + tries;
  const limits = useProviderUsage(limitsHost);
  const [pulling, setPulling] = useState(false);
  // The export menu ("usage-export-v1"); an older computer only hands over the CSV of every turn.
  const canExport = useCapability("files-v1");
  const canExportMore = useCapability("usage-export-v1");
  const [exporting, setExporting] = useState(false);
  const exportHostId = multiHost
    ? effectiveHostFilter !== "all"
      ? effectiveHostFilter
      : unifiedHosts.some((h) => h.id === settingsHostPref)
        ? settingsHostPref!
        : (currentPairing?.serverId ?? unifiedHosts[0]?.id)
    : undefined;
  const exportHostName = exportHostId ? unifiedHosts.find((h) => h.id === exportHostId)?.name : undefined;
  const exportFile = async () => {
    if (canExportMore) {
      const label = harness ? (last?.harnesses?.find((h) => h.id === harness)?.label ?? harness) : "";
      router.push({
        pathname: "/settings/usage-export",
        params: {
          days: String(days),
          tab,
          ...(harness && { harness, harnessLabel: label }),
          ...(custom && { from: String(custom.from), to: String(custom.to) }),
          ...(exportHostId && { hostId: exportHostId, ...(exportHostName && { hostName: exportHostName }) }),
        },
      });
      return;
    }
    setExporting(true);
    const req = exportHostId
      ? callHost<import("@/link/types").SharedFile>(exportHostId, "exportUsageText", ...(filter ? [days, filter] : [days]))
      : filter
        ? api.exportUsageText(days, filter)
        : api.exportUsageText(days);
    await shareFrom(req, "Exported.");
    setExporting(false);
  };
  // Pulling down reads both again: the providers' limits and the report.
  const pull = async () => {
    setPulling(true);
    setTries((n) => n + 1);
    if (limits.supported) await limits.refresh();
    setPulling(false);
  };

  useEffect(() => {
    if (!online) return;
    let live = true;
    // In Unified mode with multiple computers, merge all connected hosts by default (or query the filtered host directly).
    void attempt(loadUnifiedUsage(days, filter, effectiveHostFilter)).then((loadedUsage) => {
      if (!live) return;
      const report = loadedUsage?.report;
      // A computer from before the harness filter answers for every harness: the choice goes.
      if (harness && report && !report.harnesses) pick("");
      // One from before custom ranges answers for the days: the range goes.
      if (custom && report && !report.range) setCustom(null);
      setResult({ key, report, failedHosts: loadedUsage?.failedHosts });
      if (report) setLast(report);
    });
    return () => {
      live = false;
    };
  }, [online, days, key]);

  const loaded = result?.key === key ? result : undefined;
  const report = loaded?.report;
  const failedHosts = loaded?.failedHosts ?? [];
  const totals = report?.totals;
  // The last report's harnesses stay while the next one loads, so the chips don't jump.
  const chips = harnessChips(report ?? last, harness);
  const exportButton = (
    <View style={{ gap: space.sm }}>
      <Button title={canExportMore ? "Export…" : "Export CSV"} icon={Download} variant="secondary" loading={exporting} disabled={!canExport || !online || days === 1 || (tab !== "limits" && !totals?.turns)} onPress={() => void exportFile()} />
      {!canExport && (
        <T variant="footnote" color="muted" center>
          Update the app on your computer
        </T>
      )}
    </View>
  );

  return (
    <Page title="Usage" onRefresh={online ? pull : undefined} refreshing={pulling}>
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
      {tab === "limits" ? (
        <>
          <Limits view={limits} />
          {canExportMore && exportButton}
        </>
      ) : (
        <>
          <View style={{ gap: space.sm }}>
            <Segmented
              options={canRange ? [...ranges, { value: "custom" as Range, label: "Custom" }] : ranges}
              value={custom ? ("custom" as Range) : range}
              onChange={(next) => {
                if (next === ("custom" as Range)) return router.push("/settings/usage-range");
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

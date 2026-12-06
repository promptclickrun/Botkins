import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { ChartColumn, ChevronDown, Download } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import type { UsageReport } from "@/link/types";
import { shareFrom } from "@/state/files";
import { useBots, useCapability, useModels, useOnline } from "@/state/hooks";
import { BillingFigures, CostBreakdown, PriceChart } from "@/features/usage/Cost";
import { api, attempt } from "@/state/link";
import { BotAvatar, Button, Chip, EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, Segmented, space, T, useTheme } from "@/ui";
import { useProviderUsage } from "@/state/providerUsage";
import {
  chartBars,
  COMPARE_CHARTS,
  COMPARE_COLUMNS,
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

/** The harness and tab picked on Usage, kept while the app is open. */
let pickedHarness = "";
let pickedTab: UsageTab = "overview";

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
  const series = usageDays(report, days, localToday());
  const amount = (day: UsageDay) => (measure === "turns" ? day.turns : day.input + day.output);
  const max = Math.max(1, ...series.map(amount));
  const busiest = series.reduce((best, day) => (amount(day) > amount(best) ? day : best), series[0]);
  const unit = measure === "turns" ? " turns" : " tokens";
  const summary =
    (measure === "turns" ? "Turns" : "Tokens") + " per day over " + days + " days. " + (amount(busiest) > 0 ? "Busiest: " + shortDate.format(busiest.time) + ", " + (measure === "turns" ? busiest.turns : tokens(amount(busiest))) + unit + "." : "Nothing yet.");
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
          {shortDate.format(series[0].time)}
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
          Today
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
function Breakdown({ report, grouping }: { report: UsageReport; grouping: Grouping }) {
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
              subtitle={[COMPARE_COLUMNS[0], COMPARE_COLUMNS[1], COMPARE_COLUMNS[2], COMPARE_COLUMNS[5]].map((c) => c.value(row.totals) + " " + c.label.toLowerCase()).join(" · ")}
              subtitleLines={2}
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
  const [range, setRange] = useState<Range>("7");
  const [group, setGroup] = useState<UsageGroup>("day");
  // The cost reports ("usage-cost-v2"): Today, groups and the FinOps sections. An older computer has none of them.
  const costReports = useCapability("usage-cost-v2");
  const models = useModels();
  const modelName = (id: string, provider?: string) => models?.find((m) => m.id === id && (!provider || m.provider === provider))?.name ?? id;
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
  const grouped = costReports && group !== "day";
  const filter = harness || grouped ? { ...(harness && { harness }), ...(grouped && { group }) } : undefined;
  const [tries, setTries] = useState(0);
  const [result, setResult] = useState<{ key: string; report?: UsageReport }>();
  const [last, setLast] = useState<UsageReport>();
  const days = Number(range);
  const key = range + ":" + harness + ":" + group + ":" + tries;
  const limits = useProviderUsage();
  const [pulling, setPulling] = useState(false);
  // The export menu ("usage-export-v1"); an older computer only hands over the CSV of every turn.
  const canExport = useCapability("files-v1");
  const canExportMore = useCapability("usage-export-v1");
  const [exporting, setExporting] = useState(false);
  const exportFile = async () => {
    if (canExportMore) {
      const label = harness ? (last?.harnesses?.find((h) => h.id === harness)?.label ?? harness) : "";
      router.push({ pathname: "/settings/usage-export", params: { days: String(days), tab, ...(harness && { harness, harnessLabel: label }) } });
      return;
    }
    setExporting(true);
    await shareFrom(filter ? api.exportUsageText(days, filter) : api.exportUsageText(days), "Exported.");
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
    // An older computer takes only the days, so the filter is sent only when one is picked.
    void attempt(filter ? api.usage(days, filter) : api.usage(days)).then((report) => {
      if (!live) return;
      // A computer from before the harness filter answers for every harness: the choice goes.
      if (harness && report && !report.harnesses) pick("");
      setResult({ key, report });
      if (report) setLast(report);
    });
    return () => {
      live = false;
    };
  }, [online, days, key]);

  const loaded = result?.key === key ? result : undefined;
  const report = loaded?.report;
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
      <TabMenu tab={tab} onChange={setTab} />
      {tab === "limits" ? (
        <>
          <Limits view={limits} />
          {canExportMore && exportButton}
        </>
      ) : (
        <>
          <Segmented options={costReports ? RANGES : RANGES.filter((r) => r.value !== "1")} value={range} onChange={setRange} />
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

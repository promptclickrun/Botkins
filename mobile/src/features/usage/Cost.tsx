// The FinOps part of Usage › Overview on the phone ("usage-cost-v2"), drawn from the same shared
// logic as the computer's src/Usage.tsx (desktop/src/shared/usageView.ts): the five billing figures,
// API price by day, week or month, bots and models with their API price, the most expensive chats,
// "Where to save", and the row into Prices.
import { router } from "expo-router";
import { Lightbulb, Tag } from "lucide-react-native";
import { View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import type { UsageReport } from "@/link/types";
import { Badge, Group, Label, Row, space, T, useTheme } from "@/ui";
import { Card } from "../settings/shared";
import { apiPrice, billingMetrics, botCostRows, decisionMetrics, count, groupBars, groupTitle, modelCostRows, type Report, TIP_TITLES } from "./view";

const asReport = (report: UsageReport) => report as unknown as Report;
const KIND_TONE = { Plan: "info", API: "warning", Credits: "success" } as const;

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <Card style={{ flexBasis: "47%", flexGrow: 1, gap: 2, paddingVertical: space.md }}>
      <View accessible accessibilityLabel={label + ", " + value + (note ? ", " + note : "")}>
        <T variant="footnote" color="muted" numberOfLines={1}>
          {label}
        </T>
        <T variant="title3" numberOfLines={1} adjustsFontSizeToFit>
          {value}
        </T>
        {!!note && (
          <T variant="caption" weight="400" color="muted" numberOfLines={1}>
            {note}
          </T>
        )}
      </View>
    </Card>
  );
}

/** The five billing figures, each kind apart. */
export function BillingFigures({ report }: { report: UsageReport }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {billingMetrics(asReport(report)).map((m) => (
        <Figure key={m.id} label={m.label} value={m.value} note={m.note} />
      ))}
    </View>
  );
}

/** Decision routing ("decision-savings-v1"): estimated savings, its calls, and the Coordinator and Workflows apart. Nothing without calls. */
export function DecisionFigures({ report }: { report: UsageReport }) {
  const items = decisionMetrics(asReport(report));
  if (!items.length) return null;
  return (
    <View style={{ gap: space.sm }}>
      <T variant="footnote" color="muted">
        Decision routing · estimated savings
      </T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {items.map((m) => (
          <Figure key={m.id} label={m.label} value={m.value} note={m.note} />
        ))}
      </View>
    </View>
  );
}

/** API price by day, week or month: input and cache under output. */
export function PriceChart({ report }: { report: UsageReport }) {
  const { colors } = useTheme();
  const bars = groupBars(asReport(report));
  const any = bars.some((b) => b.share > 0);
  const group = report.group ?? "day";
  return (
    <View style={{ gap: space.sm }}>
      <Label>{"API price by " + group}</Label>
      <Card style={{ padding: space.lg, gap: space.sm }}>
        {any ? (
          <View accessible accessibilityRole="image" accessibilityLabel={bars.map(groupTitle).join(". ")} style={{ height: 120, flexDirection: "row", alignItems: "flex-end", gap: bars.length > 30 ? 1 : 3 }}>
            {bars.map((b) => {
              const height = b.share > 0 ? Math.max(4, b.share * 120) : 3;
              return (
                <View key={b.key} style={{ flex: 1, height, borderRadius: 2, overflow: "hidden", backgroundColor: b.share > 0 ? colors.info : colors.line, justifyContent: "flex-start" }}>
                  {b.share > 0 && <View style={{ height: b.outShare * height, backgroundColor: colors.ink }} />}
                </View>
              );
            })}
          </View>
        ) : (
          <T variant="subhead" color="muted">
            {report.totals.turns ? "No turn in this range has a known price." : "No turns in this range."}
          </T>
        )}
        {any && (
          <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
            <T variant="caption" weight="400" color="muted">
              {bars[0].label}
            </T>
            <T variant="caption" weight="400" color="muted">
              {bars.at(-1)!.label}
            </T>
          </View>
        )}
      </Card>
    </View>
  );
}

/** Bots and models with their API price, the most expensive chats, the tips, and Prices one level down. */
export function CostBreakdown({ report, modelName }: { report: UsageReport; modelName: (id: string, provider?: string) => string }) {
  const { colors } = useTheme();
  const bots = botCostRows(asReport(report));
  const models = modelCostRows(asReport(report), modelName);
  const chats = report.topChats ?? [];
  const tips = report.tips ?? [];
  return (
    <>
      {bots.length > 0 && (
        <View>
          <Label>By bot</Label>
          <Group>
            {bots.map((row) => (
              <Row key={row.key} title={row.label} subtitle={row.turns + " turns · " + row.perTurn + " a turn"} value={row.api} />
            ))}
          </Group>
        </View>
      )}
      {(models.rows.length > 0 || models.unpriced > 0) && (
        <View>
          <Label>By model</Label>
          <Group>
            {models.rows.map((row) => (
              <Row
                key={row.key}
                title={row.label}
                subtitle={"Fast " + row.fast + " · cache " + row.cache}
                subtitleLines={2}
                trailing={
                  <View style={{ alignItems: "flex-end", gap: 2 }}>
                    <T variant="subhead">{row.api}</T>
                    {!!row.billing && <Badge label={row.billing} tone={KIND_TONE[row.billing as keyof typeof KIND_TONE] ?? "neutral"} />}
                  </View>
                }
              />
            ))}
            {models.unpriced > 0 && <Row title={models.unpriced === 1 ? "1 unpriced model" : models.unpriced + " unpriced models"} value="–" />}
          </Group>
        </View>
      )}
      <View>
        <Label>Most expensive chats</Label>
        <Group>
          {chats.length ? (
            chats.map((row) => <Row key={row.chatId} title={row.title} subtitle={row.botName + " · " + count(row.turns) + " turns"} value={apiPrice(row)} chevron onPress={() => openChat(row.chatId)} />)
          ) : (
            <Row title="No priced turns in this range" />
          )}
        </Group>
      </View>
      <View style={{ gap: space.sm }}>
        <Label>Where to save</Label>
        {tips.length ? (
          tips.map((tip, i) => (
            <Card key={tip.kind + i} style={{ flexDirection: "row", gap: space.sm, padding: space.md }}>
              <Lightbulb size={16} strokeWidth={2.2} color={colors.warning} />
              <T variant="subhead" style={{ flex: 1 }}>
                <T variant="subhead" weight="600">
                  {TIP_TITLES[tip.kind] + " "}
                </T>
                {tip.text}
              </T>
            </Card>
          ))
        ) : (
          <T variant="subhead" color="muted">
            Nothing stands out in this range.
          </T>
        )}
      </View>
      <Group>
        <Row title="Prices" subtitle="Where prices come from, and your overrides" leading={<Tag size={18} strokeWidth={2.2} color={colors.muted} />} chevron onPress={() => router.push("/settings/usage-prices")} />
      </Group>
      <T variant="footnote" color="muted">
        API price uses each provider's public list price, with its fast-mode and long-context rates. Plans are billed by subscription, so for them this is what the work would cost on the API, not what you paid. A model with no known price shows –, never $0.
      </T>
    </>
  );
}

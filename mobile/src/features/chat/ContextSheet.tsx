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
import { api, attempt } from "@/state/link";
import { effectiveModel, findModel, modelName } from "@/state/models";
import { chatContext, useApp } from "@/state/store";
import { ago } from "@/state/time";
import { Badge, Button, EmptyState, Group, Label, Loading, ProviderIcon, radius, Row, Sheet, space, T, useTheme } from "@/ui";
import { BILLING_LABELS, BILLING_TONES, billingNote, chatCost, type CostRun, deltaText, kindRow, percentText, pointText, tokensShort, usd } from "./costMeter";
import { defaultProviderOf } from "../models/shared";
import { chatRuns, contextParts, contextPercent, contextTone, type ContextPart, tokens } from "./contextMath";

type Tone = "info" | "warning" | "accent" | "faint";
const PART_TONE: Record<ContextPart["key"], Tone> = { system: "info", tools: "warning", conversation: "accent", other: "faint" };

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
  const [compacting, setCompacting] = useState(false);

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
  const colorOf = (tone: Tone) => (tone === "faint" ? colors.lineStrong : colors[tone]);

  const mine = !chat || myPlace(chat, myself(meta)) === "manages";
  const compact = async () => {
    setCompacting(true);
    const done = await attempt(api.compact(chatId).then(() => true), "Compacting");
    setCompacting(false);
    if (done) router.back();
  };

  const percent = context ? contextPercent(context) : 0;
  const { parts, free, known } = context ? contextParts(context) : { parts: [], free: 0, known: false };
  const tone = contextTone(percent);
  const choices = loaded.catalog?.choices ?? [];
  const count = (kind: "Tool" | "Skill" | "Command") => choices.filter((choice) => choice.kind === kind).length;

  return (
    <Sheet title="Context">
      {context ? (
        <View style={{ gap: space.md }}>
          <View style={{ gap: 2 }}>
            <T variant="display" color={tone === "success" ? "ink" : tone} accessibilityLabel={"Context " + percent + "% used"}>
              {percent + "%"}
            </T>
            <T variant="subhead" color="muted">
              {tokens(context.current) + " of " + tokens(context.limit) + " tokens" + (context.updatedAt ? " · measured " + (ago(context.updatedAt) === "now" ? "just now" : ago(context.updatedAt)) : "")}
            </T>
          </View>
          {/* The window as one bar: each known part, then what's free. */}
          <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ height: 12, borderRadius: radius.pill, backgroundColor: colors.sunken, overflow: "hidden", flexDirection: "row" }}>
            {known ? (
              parts.map((part) => <View key={part.key} style={{ width: (Math.min(part.value, context.limit) / context.limit) * 100 + "%", backgroundColor: colorOf(PART_TONE[part.key]) }} />)
            ) : (
              <View style={{ width: percent + "%", backgroundColor: colors[tone] }} />
            )}
          </View>
          <Group>
            {known ? (
              parts.map((part) => <Row key={part.key} title={part.label} value={tokens(part.value)} leading={<Swatch color={colorOf(PART_TONE[part.key])} />} />)
            ) : (
              <Row title="In use" value={tokens(context.current)} leading={<Swatch color={colors[tone]} />} />
            )}
            <Row title="Free" value={tokens(free)} leading={<Swatch color={colors.sunken} outline={colors.lineStrong} />} />
            {context.messages !== undefined && <Row title="Messages in context" value={String(context.messages)} />}
          </Group>
        </View>
      ) : (
        <T variant="subhead" color="muted">
          Not measured yet. It's measured after the next reply.
        </T>
      )}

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
          <Button title={working ? "Compact after this turn" : "Compact"} onPress={() => void compact()} loading={compacting} disabled={working || compacting} wide />
        </View>
      )}
    </Sheet>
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

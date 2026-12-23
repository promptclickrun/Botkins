import { type Href, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { Check } from "lucide-react-native";
import type { BotToolFamilySummary, BotToolSetting, BotToolsSummary } from "@/link/types";
import { useBot, useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { EmptyState, Field, Group, Label, LoadingGrid, Page, Row, Segmented, space, T, Tap, useTheme } from "@/ui";
import { EDIT_TITLES } from "./botSpace";

export const TOOL_POLICY_CAPABILITY = "tool-policy-v1";

const CHOICES: { value: BotToolSetting; label: string }[] = [
  { value: "always", label: "Always" },
  { value: "deferred", label: "On demand" },
  { value: "off", label: "Off" },
];

function ToolChoices({ value, onChange }: { value: BotToolSetting; onChange: (setting: BotToolSetting) => void }) {
  const { colors, type } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const available = width - 2 * (space.xl + space.md);
  if (available / CHOICES.length >= type.subhead.fontSize * fontScale * 6) {
    return <Segmented options={CHOICES} value={value} onChange={onChange} />;
  }
  return <View>{CHOICES.map(choice => (
    <Tap key={choice.value} accessibilityRole="radio" accessibilityState={{ checked: value === choice.value }}
      onPress={() => onChange(choice.value)} hitSlop={0}
      style={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <T variant="subhead" style={{ flex: 1 }}>{choice.label}</T>
      {choice.value === value && <Check size={20} color={colors.ink} />}
    </Tap>
  ))}</View>;
}

// Shared per-bot cache so pushing into a family or popping back renders instantaneously with no flicker.
const summaryCache = new Map<string, BotToolsSummary>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

/** The one setting all of a group's tools share, or undefined when they differ. */
function sharedSetting({ counts, setting }: BotToolFamilySummary): BotToolSetting | undefined {
  if (!counts.total) return setting ?? undefined;
  return CHOICES.find(({ value }) => counts[value] === counts.total)?.value;
}
const stateWord = (family: BotToolFamilySummary) => CHOICES.find((choice) => choice.value === sharedSetting(family))?.label ?? (family.counts.total ? "Mixed" : "No tools");

function applyOptimistic(
  summary: BotToolsSummary,
  scope: "family" | "tool",
  target: string,
  setting: BotToolSetting,
): BotToolsSummary {
  const families = summary.families.map((fam) => {
    if (scope === "family" && fam.id !== target) return fam;
    const tools = fam.tools.map((tool) => {
      if (scope === "tool") {
        if (tool.name !== target) return tool;
        return { ...tool, setting, source: "tool" as const };
      }
      if (tool.name === "active_work" || tool.name === "work_interject") return setting === "off" ? { ...tool, setting } : tool;
      if (tool.source === "tool") return tool;
      return { ...tool, setting, source: "family" as const };
    });
    const counts = tools.reduce(
      (acc, t) => ({
        total: acc.total + 1,
        always: acc.always + (t.setting === "always" ? 1 : 0),
        deferred: acc.deferred + (t.setting === "deferred" ? 1 : 0),
        off: acc.off + (t.setting === "off" ? 1 : 0),
      }),
      { total: 0, always: 0, deferred: 0, off: 0 },
    );
    return {
      ...fam,
      setting: scope === "family" ? setting : fam.setting,
      autoEnabledByLink: scope === "family" ? false : fam.autoEnabledByLink,
      counts,
      tools,
    };
  });
  const counts = families.reduce(
    (acc, f) => ({
      total: acc.total + f.counts.total,
      always: acc.always + f.counts.always,
      deferred: acc.deferred + f.counts.deferred,
      off: acc.off + f.counts.off,
    }),
    { total: 0, always: 0, deferred: 0, off: 0 },
  );
  return { ...summary, families, counts };
}

function useBotToolsSummary(botId: string | undefined, supported: boolean) {
  const [summary, setSummary] = useState<BotToolsSummary | null>(() => (botId ? summaryCache.get(botId) ?? null : null));
  const [loading, setLoading] = useState<boolean>(() => !summary);

  useEffect(() => {
    const sync = () => {
      if (!botId) return;
      const cached = summaryCache.get(botId) ?? null;
      setSummary(cached);
      if (cached) setLoading(false);
    };
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, [botId]);

  const refresh = useCallback(async () => {
    if (!botId || !supported) {
      setLoading(false);
      return;
    }
    if (!summaryCache.has(botId)) setLoading(true);
    const data = await attempt(api.botTools(botId));
    if (data) {
      summaryCache.set(botId, data);
      notify();
    }
    setLoading(false);
  }, [botId, supported]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const setPolicy = useCallback(
    (scope: "family" | "tool", target: string, setting: BotToolSetting) => {
      if (!botId) return;
      const previous = summaryCache.get(botId);
      if (previous) {
        summaryCache.set(botId, applyOptimistic(previous, scope, target, setting));
        notify();
      }
      void attempt(api.setBotToolPolicy(botId, target, setting, { scope })).then((fresh) => {
        if (fresh) {
          summaryCache.set(botId, fresh);
          notify();
        } else if (previous) {
          summaryCache.set(botId, previous);
          notify();
        }
      });
    },
    [botId],
  );

  return { summary, loading, setPolicy };
}

/** Edit bot › Tool loading: each group of tools with its state, opening on Always, On demand or Off for each tool. */
export default function BotToolsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const supported = useCapability(TOOL_POLICY_CAPABILITY);
  const { summary, loading } = useBotToolsSummary(bot?.id, supported);
  const [query, setQuery] = useState("");

  if (!bot) {
    return (
      <Page title={EDIT_TITLES.loading}>
        <EmptyState title="This bot is gone" />
      </Page>
    );
  }

  if (!supported) {
    return (
      <Page title={EDIT_TITLES.loading} caption={bot.name}>
        <EmptyState title="Update the app on your computer to change this" />
      </Page>
    );
  }

  const q = query.trim().toLowerCase();
  const all = summary?.families ?? [];
  const families = q ? all.filter((family) => [family.label, ...family.tools.map((tool) => tool.name)].some((name) => name.toLowerCase().includes(q))) : all;
  return (
    <Page title={EDIT_TITLES.loading} caption={bot.name}>
      {loading && !summary ? (
        <LoadingGrid label="Loading tools" />
      ) : all.length === 0 ? (
        <EmptyState title="No tools found" />
      ) : (
        <View style={{ gap: space.md }}>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>Always loads every turn. On demand loads when needed. Off hides it from this bot.</T>
          {all.length > 8 && <Field placeholder="Filter" value={query} onChangeText={setQuery} accessibilityLabel="Filter tools" autoCapitalize="none" autoCorrect={false} clearButtonMode="while-editing" />}
          {!families.length && <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>Nothing matches.</T>}
          <Group>
            {families.map((family) => (
              <Row
                key={family.id}
                title={family.label}
                titleLines={0}
                subtitleLines={0}
                subtitle={family.autoEnabledByLink ? "Turned on by connecting Link" : undefined}
                value={stateWord(family)}
                chevron
                onPress={() =>
                  router.push(
                    (`/bot/${encodeURIComponent(bot.id)}/tools/${encodeURIComponent(family.id)}`) as Href,
                  )
                }
              />
            ))}
          </Group>
        </View>
      )}
    </Page>
  );
}

/** Family detail screen: lists every tool in a family with an immediate Always / On demand / Off control. */
export function BotToolsFamilyScreen() {
  const { id, family: familyId } = useLocalSearchParams<{ id: string; family: string }>();
  const bot = useBot(id);
  const supported = useCapability(TOOL_POLICY_CAPABILITY);
  const { colors } = useTheme();
  const { summary, loading, setPolicy } = useBotToolsSummary(bot?.id, supported);

  if (!bot) {
    return (
      <Page title={EDIT_TITLES.loading}>
        <EmptyState title="This bot is gone" />
      </Page>
    );
  }

  if (loading && !summary) {
    return (
      <Page title={EDIT_TITLES.loading} caption={bot.name}>
        <LoadingGrid label="Loading tools" />
      </Page>
    );
  }

  const family = summary?.families.find((entry) => entry.id === familyId);
  if (!family) {
    return (
      <Page title={EDIT_TITLES.loading} caption={bot.name}>
          <EmptyState title="These tools aren't here any more" />
      </Page>
    );
  }

  const familyUniform: BotToolSetting = sharedSetting(family) ?? family.setting ?? "deferred";

  return (
    <Page title={family.label} caption={bot.name}>
      {family.tools.length !== 1 && (
          <Group>
            <View style={{ padding: space.md, gap: space.sm }}>
              <T variant="callout" weight="600">{"All of " + family.label}</T>
              <T variant="footnote" color="muted">
                {family.id === "teamwork" && family.tools.some(tool => tool.name === "active_work")
                  ? "Turn on active_work and work_interject individually. Off blocks both."
                  : family.autoEnabledByLink
                  ? "Set to On demand when you connected Link. Changing it here applies to this bot only."
                  : "Tools you set yourself keep their own choice."}
              </T>
              <ToolChoices
                value={familyUniform}
                onChange={(setting) => setPolicy("family", family.id, setting)}
              />
            </View>
          </Group>
      )}

      {family.tools.length > 0 && (
        <View>
          {family.tools.length !== 1 && <Label>Each tool</Label>}
          <Group>
            {family.tools.map((tool, index) => (
              <View
                key={tool.name}
                style={{
                  padding: space.md,
                  gap: space.sm,
                  borderTopWidth: index === 0 ? 0 : 1,
                  borderTopColor: colors.line,
                }}
              >
                <View style={{ gap: 2 }}>
                  <T variant="callout" weight="600">
                    {tool.name}
                  </T>
                  {!!tool.shortDescription && (
                    <T variant="footnote" color="muted">
                      {tool.shortDescription}
                    </T>
                  )}
                </View>
                <ToolChoices
                  value={tool.setting}
                  onChange={(setting) => setPolicy("tool", tool.name, setting)}
                />
              </View>
            ))}
          </Group>
        </View>
      )}
    </Page>
  );
}

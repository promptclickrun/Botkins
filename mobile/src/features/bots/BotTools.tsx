import { type Href, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { Check } from "lucide-react-native";
import type { BotToolFamilySummary, BotToolSetting, BotToolsSummary } from "@/link/types";
import { useBot, useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { EmptyState, Group, Label, LoadingGrid, Page, Row, Segmented, space, T, Tap, useTheme } from "@/ui";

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

function familySubtitle(family: BotToolFamilySummary): string {
  const { total, always, deferred, off } = family.counts;
  if (total === 0) {
    if (family.setting === "always") return "Always";
    if (family.setting === "deferred") {
      return family.autoEnabledByLink ? "On demand · Turned on by connecting Link" : "On demand";
    }
    if (family.setting === "off") return "Off";
    return "No tools";
  }
  if (always === total) return "Always";
  if (deferred === total) {
    return family.autoEnabledByLink ? "On demand · Turned on by connecting Link" : "On demand";
  }
  if (off === total) return "Off";
  const parts: string[] = [];
  if (always) parts.push(`${always} always`);
  if (deferred) parts.push(`${deferred} on demand`);
  if (off) parts.push(`${off} off`);
  return parts.join(" · ");
}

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

/** Per-bot Tools screen: one short grouped list of tool families with counts and chevrons. */
export default function BotToolsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const supported = useCapability(TOOL_POLICY_CAPABILITY);
  const { summary, loading } = useBotToolsSummary(bot?.id, supported);

  if (!bot) {
    return (
      <Page title="Tools">
        <EmptyState title="This bot is gone" />
      </Page>
    );
  }

  if (!supported) {
    return (
      <Page title="Tools" caption={bot.name}>
        <EmptyState title="Update your computer" text="Update Botkins on your computer to manage per-bot tool policy." />
      </Page>
    );
  }

  return (
    <Page title="Tools" caption={summary?.families.length ? undefined : bot.name}>
      {loading && !summary ? (
        <LoadingGrid label="Loading tools" />
      ) : !summary || summary.families.length === 0 ? (
        <EmptyState title="No tools found" text="No tools are registered in this workspace catalog yet." />
      ) : (
        <View>
          <Label>{bot.name + " · Tool families"}</Label>
          <Group>
            {summary.families.map((family) => (
              <Row
                key={family.id}
                title={family.label}
                titleLines={0}
                subtitleLines={0}
                subtitle={familySubtitle(family)}
                value={String(family.counts.total)}
                chevron
                onPress={() =>
                  router.push(
                    (`/bot/${encodeURIComponent(bot.id)}/tools/${encodeURIComponent(family.id)}`) as Href,
                  )
                }
              />
            ))}
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.xs }}>
            Choose which tool families {bot.name} loads always, on demand, or leaves off.
          </T>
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
      <Page title="Tools">
        <EmptyState title="This bot is gone" />
      </Page>
    );
  }

  if (loading && !summary) {
    return (
      <Page title="Tools" caption={bot.name}>
        <LoadingGrid label="Loading tools" />
      </Page>
    );
  }

  const family = summary?.families.find((entry) => entry.id === familyId);
  if (!family) {
    return (
      <Page title="Tools" caption={bot.name}>
          <EmptyState title="Family not found" />
      </Page>
    );
  }

  const familyUniform: BotToolSetting =
    family.counts.total === 0
      ? family.setting ?? "deferred"
      : family.counts.always === family.counts.total
        ? "always"
        : family.counts.off === family.counts.total
          ? "off"
          : family.setting ?? "deferred";

  return (
    <Page
      title={family.label}
      caption={
        family.counts.total === 0
          ? `${bot.name} · Family policy`
          : `${bot.name} · ${family.counts.total} ${family.counts.total === 1 ? "tool" : "tools"}`
      }
    >
      {family.tools.length !== 1 && (
        <View>
          <Label>Family default</Label>
          <Group>
            <View style={{ padding: space.md, gap: space.sm }}>
              <T variant="footnote" color="muted">
                {family.id === "teamwork" && family.tools.some(tool => tool.name === "active_work")
                  ? "Turn on active_work and work_interject individually. Off blocks both."
                  : family.autoEnabledByLink
                  ? "Set to On demand when you connected Link. Changing it here applies to this bot only."
                  : `Applies to tools in ${family.label} without a per-tool override.`}
              </T>
              <ToolChoices
                value={familyUniform}
                onChange={(setting) => setPolicy("family", family.id, setting)}
              />
            </View>
          </Group>
        </View>
      )}

      {family.tools.length > 0 && (
        <View>
          <Label>Tools</Label>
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

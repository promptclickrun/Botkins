import { DecisionModelRows } from "@/features/projects/DecisionRouting";
import { RouterEntryRow } from "./Router";
import { type Href, router } from "expo-router";
import { RefreshCw } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { MODELS_REFRESH_CAPABILITY, refresh, refreshModels, useCan, useHostCapability, useHostMember, useListHostMeta, useModelsFor, useOnline, usePart, useProvidersFor, useProvidersHostId, useSettings } from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { ChoiceMenu } from "@/features/settings/Chat";
import { Badge, EmptyState, Group, IconTile, Label, Loading, Page, ProviderIcon, Row, space, T, useTheme } from "@/ui";
import { defaultProviderOf, describeChoice } from "./shared";
import { providerBadge, providerLine } from "./status";

// Tracks one-time CLI update notices per provider@version so the toast never nags repeatedly.
const seenCliUpdateNotices = new Set<string>();
const modelCountLabel = (n: number) => (n === 1 ? "1 model" : `${n} models`);

const COMPACT_RESUME_CHOICES = [0, 30, 60, 120, 240];
const compactResumeOption = (minutes: number) => ({
  value: String(minutes),
  label: !minutes ? "Off" : minutes === 60 ? "60 minutes (default)" : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`,
});
const AUTO_COMPACT_CHOICES = [30, 40, 50, 60, 70, 80, 90];
const autoCompactOption = (pct: number) => ({
  value: String(pct),
  label: pct === 50 ? "50% (default)" : `${pct}%`,
});
const COMPACT_KEEP_CHOICES = [10, 15, 20, 25, 30, 40];
const compactKeepOption = (pct: number) => ({
  value: String(pct),
  label: pct === 20 ? "20% (default)" : `${pct}%`,
});

/** The computer's default model and the providers models come from. */
export default function Providers() {
  const { colors } = useTheme();
  const settings = useSettings();
  const modelsState = useModelsFor(undefined);
  const providersState = useProvidersFor(undefined);
  const hostMeta = useListHostMeta(null);
  const models = modelsState.value;
  const providers = providersState.value;
  const providersHostId = useProvidersHostId();
  const member = useHostMember(providersHostId);
  const online = useOnline();
  const canManage = useCan("agents", "manage");
  const canManageSettings = useCan("settings", "manage");
  const canRefreshModels = useHostCapability(MODELS_REFRESH_CAPABILITY, providersHostId) && !member;
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const connectedCount = providers?.filter((p) => p.enabled && p.connected).length ?? 0;

  // One-time non-nagging toast when an enabled provider CLI has an update available.
  useEffect(() => {
    if (member || !providers) return;
    const hostKey = providersHostId ?? "primary";
    const outdated = providers.filter(
      (p) => p.enabled && p.cliUpdate?.updateAvailable && p.cliUpdate.latestVersion,
    );
    const fresh = outdated.filter((p) => !seenCliUpdateNotices.has(`${hostKey}:${p.id}@${p.cliUpdate!.latestVersion}`));
    if (!fresh.length) return;
    for (const p of fresh) seenCliUpdateNotices.add(`${hostKey}:${p.id}@${p.cliUpdate!.latestVersion}`);
    const first = fresh[0];
    const message =
      fresh.length === 1
        ? `${first.name} update available: ${first.cliUpdate!.installedVersion ?? ""} -> ${first.cliUpdate!.latestVersion}`.replace("  ->", " ->")
        : `${fresh.length} provider CLI updates available`;
    showToast(message, "info");
  }, [member, providers, providersHostId]);
  const fallback = describeChoice(settings?.model, models, defaultProviderOf(providers));
  // The Default routines model, on a computer that has one ("routine-models-v1"). Without it routines use the default model.
  const routineModels = !!usePart("meta")?.capabilities?.includes("routine-models-v1");
  const routines = describeChoice(settings?.routineModel ?? settings?.model, models, defaultProviderOf(providers));
  // The Default subagents model, on a computer that has one ("subagent-models-v1"). Without it subagents use their parent chat's model.
  const subagentModels = !!usePart("meta")?.capabilities?.includes("subagent-models-v1");
  const subagents = describeChoice(settings?.subagentModel, models, defaultProviderOf(providers));
  // The Default compaction model & compact-on-resume window ("compaction-models-v1").
  const compactionModels = !!usePart("meta")?.capabilities?.includes("compaction-models-v1");
  const compaction = describeChoice(settings?.compactionModel, models, defaultProviderOf(providers));
  // The Default upkeep model ("upkeep-v1").
  const upkeepModels = !!usePart("meta")?.capabilities?.includes("upkeep-v1");
  const upkeep = describeChoice(settings?.upkeepModel, models, defaultProviderOf(providers));
  const compactMinutes = settings?.compactOnResumeMinutes ?? 60;
  const compactOptions = (COMPACT_RESUME_CHOICES.includes(compactMinutes)
    ? COMPACT_RESUME_CHOICES
    : [...COMPACT_RESUME_CHOICES, compactMinutes].sort((a, b) => a - b)
  ).map(compactResumeOption);
  const autoCompactPct = settings?.autoCompactPercent ?? 50;
  const autoCompactOptions = (AUTO_COMPACT_CHOICES.includes(autoCompactPct)
    ? AUTO_COMPACT_CHOICES
    : [...AUTO_COMPACT_CHOICES, autoCompactPct].sort((a, b) => a - b)
  ).map(autoCompactOption);
  const compactKeepPct = settings?.compactKeepPercent ?? 20;
  const maxKeep = Math.min(50, autoCompactPct - 10);
  const keepBase = COMPACT_KEEP_CHOICES.filter((p) => p <= maxKeep);
  const compactKeepOptions = (keepBase.includes(compactKeepPct)
    ? keepBase
    : [...keepBase, compactKeepPct].sort((a, b) => a - b)
  ).map(compactKeepOption);
  // The Backup model and what is on hold, on a computer that has them ("model-failover-v1").
  const failover = !!usePart("meta")?.capabilities?.includes("model-failover-v1");
  const backup = describeChoice(settings?.backupModel, models, defaultProviderOf(providers));

  const reload = async () => {
    setRefreshing(true);
    try {
      // Asks the computer to check each provider again, refreshes model lists if supported, then reads the fresh lists.
      await api.providers(true).catch(() => undefined);
      if (canRefreshModels) {
        await refreshModels({ hostId: providersHostId }).catch(() => undefined);
      }
      await refresh("providers");
    } finally {
      setRefreshing(false);
    }
  };

  const handleRefreshModels = async () => {
    if (refreshingModels || !canRefreshModels) return;
    setRefreshingModels(true);
    try {
      const list = await attempt(refreshModels({ hostId: providersHostId }));
      if (list) {
        const count = list.filter((m) => m.provider !== "botkins-router").length;
        showToast(`Refreshed · ${modelCountLabel(count)}`, "success");
      }
    } finally {
      setRefreshingModels(false);
    }
  };

  // Every provider uses 2-line titles/subtitles on its settings rows when model names are long.
  return (
    <Page title="Models" onRefresh={reload} refreshing={refreshing}>
      <Group>
        <Row
          leading={<ProviderIcon provider={fallback.provider} name={fallback.providerLabel} size={36} tile />}
          title="Default model"
          subtitle={models ? fallback.label : undefined}
          subtitleLines={2}
          chevron={canManage}
          onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "global" } }) : undefined}
        />
        {routineModels && (
          <Row
            leading={<ProviderIcon provider={routines.provider} name={routines.providerLabel} size={36} tile />}
            title="Default routines model"
            subtitle={models ? (settings?.routineModel ? routines.label : "Not set") : undefined}
            subtitleLines={2}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "routines" } }) : undefined}
          />
        )}
        {subagentModels && (
          <Row
            leading={<ProviderIcon provider={subagents.provider} name={subagents.providerLabel} size={36} tile />}
            title="Default subagents model"
            subtitle={models ? (settings?.subagentModel ? subagents.label : "Not set") : undefined}
            subtitleLines={2}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "subagents" } }) : undefined}
          />
        )}
        {compactionModels && (
          <Row
            leading={<ProviderIcon provider={compaction.provider} name={compaction.providerLabel} size={36} tile />}
            title="Default compaction model"
            subtitle={models ? (settings?.compactionModel ? compaction.label : "Not set") : undefined}
            subtitleLines={2}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "compaction" } }) : undefined}
          />
        )}
        {upkeepModels && !member && (
          <Row
            leading={<ProviderIcon provider={upkeep.provider} name={upkeep.providerLabel} size={36} tile />}
            title="Default upkeep model"
            subtitle={models ? (settings?.upkeepModel ? upkeep.label : "Not set") : undefined}
            subtitleLines={2}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "upkeep" } }) : undefined}
          />
        )}
        <DecisionModelRows canManage={canManage} />
        {canManageSettings && <RouterEntryRow onPress={() => router.push("/models/router" as Href)} />}
        {settings?.autoCompactPercent !== undefined && (
          canManageSettings && online ? (
            <ChoiceMenu
              title="Auto-compact at"
              subtitle="Context share that triggers compaction"
              value={String(autoCompactPct)}
              options={autoCompactOptions}
              onChange={(pct) => void attempt(api.setPreferences({ autoCompactPercent: Number(pct) }))}
            />
          ) : (
            <Row
              title="Auto-compact at"
              subtitle={canManageSettings ? "Change it when your computer is back" : "The computer's owner changes it"}
              value={autoCompactOption(autoCompactPct).label}
            />
          )
        )}
        {settings?.compactKeepPercent !== undefined && (
          canManageSettings && online ? (
            <ChoiceMenu
              title="Compaction retention floor"
              subtitle="Newest context kept verbatim"
              value={String(compactKeepPct)}
              options={compactKeepOptions}
              onChange={(pct) => void attempt(api.setPreferences({ compactKeepPercent: Number(pct) }))}
            />
          ) : (
            <Row
              title="Compaction retention floor"
              subtitle={canManageSettings ? "Change it when your computer is back" : "The computer's owner changes it"}
              value={compactKeepOption(compactKeepPct).label}
            />
          )
        )}
        {compactionModels && settings?.compactOnResumeMinutes !== undefined && (
          canManageSettings && online ? (
            <ChoiceMenu
              title="Compact on resume"
              subtitle="Idle window before compacting large chats"
              value={String(compactMinutes)}
              options={compactOptions}
              onChange={(minutes) => void attempt(api.setPreferences({ compactOnResumeMinutes: Number(minutes) }))}
            />
          ) : (
            <Row
              title="Compact on resume"
              subtitle={canManageSettings ? "Change it when your computer is back" : "The computer's owner changes it"}
              value={compactResumeOption(compactMinutes).label}
            />
          )
        )}
        {failover && (
          <Row
            leading={<ProviderIcon provider={backup.provider} name={backup.providerLabel} size={36} tile />}
            title="Backup model"
            subtitle={models ? (settings?.backupModel ? backup.label : "Not set") : undefined}
            subtitleLines={2}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "backup" } }) : undefined}
          />
        )}
        {failover && <Row title="On hold" chevron onPress={() => router.push("/models/holds" as Href)} />}
      </Group>
      {(routineModels || subagentModels || compactionModels || upkeepModels || failover) && (
        <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
          {[
            routineModels && "Routines use their own default unless they choose a model. With none set, they use the bot's model, then the default model.",
            subagentModels && "Subagents use their default unless the bot that starts one names a model. With none set, they use their parent chat's model.",
            compactionModels && "Compact on resume summarizes large idle chats on the compaction model before your next turn. With none set, it uses the chat's model.",
            upkeepModels && !member && "Background upkeep passes use their default model, or each bot's cheap model when none is set.",
            failover && "When a model reaches its usage limit or its provider signs out, the turn goes on with the Backup model, if it can do what the turn needs.",
          ].filter(Boolean).join(" ")}
        </T>
      )}

      {!member && <View>
        <Label>Providers</Label>
        {!providers ? (
          providersState.error && !providersState.loading ? (
            <EmptyState
              {...hostListErrorMessage(providersState.error, hostMeta.name, hostMeta.disconnected, "providers")}
              action="Retry"
              onAction={() => {
                void providersState.reload();
                void modelsState.reload();
              }}
            />
          ) : (
            <Loading />
          )
        ) : (
          <Group>
            {canRefreshModels && connectedCount > 0 && (
              <Row
                leading={<IconTile icon={RefreshCw} color={colors.accent} />}
                title={refreshingModels ? "Refreshing models…" : "Refresh models"}
                subtitle={models ? `${models.filter((m) => m.provider !== "botkins-router").length} available` : undefined}
                trailing={refreshingModels ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                disabled={!online || refreshingModels}
                onPress={() => void handleRefreshModels()}
              />
            )}
            {providers.map((provider) => {
              const badge = providerBadge(provider);
              return (
                <Row
                  key={provider.id}
                  leading={<ProviderIcon provider={provider.id} name={provider.name} size={36} tile />}
                  title={provider.name}
                  subtitle={providerLine(provider)}
                  subtitleLines={2}
                  trailing={<Badge label={badge.label} tone={badge.tone} />}
                  chevron
                  onPress={() => router.push({ pathname: "/models/[id]", params: { id: provider.id } })}
                />
              );
            })}
          </Group>
        )}
      </View>}
    </Page>
  );
}

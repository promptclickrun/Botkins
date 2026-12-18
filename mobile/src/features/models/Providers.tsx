import { DecisionEntryRow, RouterEntryRow } from "./Router";
import { router } from "expo-router";
import { RefreshCw } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import {
  MODELS_REFRESH_CAPABILITY,
  PROVIDER_CLI_UPDATE_CAPABILITY,
  refresh,
  refreshModels,
  useCan,
  useHostCapability,
  useHostMember,
  useListHostMeta,
  useModelsFor,
  useOnline,
  useProvidersFor,
  useProvidersHostId,
  useSettings,
} from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { ChoiceMenu } from "@/features/settings/Chat";
import { EmptyState, Group, IconTile, Label, Loading, Page, ProviderIcon, Row, space, T, useTheme } from "@/ui";
import { defaultProviderOf, describeChoice } from "./shared";
import { COMPUTER_USE_MODEL_CAP, MODEL_INHERIT, MODEL_TITLE } from "../../../../desktop/src/shared/computerUseMode";
import { providerBadge } from "./status";
import { availableModels, cliStatus, hasProviderUpdate, modelCountLabel, pendingUpdates } from "./providerSummary";

// Tracks one-time update notices per provider@version so the toast never nags repeatedly.
const seenCliUpdateNotices = new Set<string>();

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
  const synced = useApp((s) => s.synced);
  const live = online && synced && !hostMeta.disconnected;
  const canManageSettings = useCan("settings", "manage") && !member;
  const canRefreshModels = useHostCapability(MODELS_REFRESH_CAPABILITY, providersHostId) && !member;
  const canCheck = useHostCapability(PROVIDER_CLI_UPDATE_CAPABILITY, providersHostId) && !member;
  const lastCheck = Math.max(0, ...(providers ?? []).map((p) => p.cliUpdate?.checkedAt ?? 0));
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const connectedCount = providers?.filter((p) => p.enabled && p.connected).length ?? 0;

  useEffect(() => {
    if (!canCheck || !live || !providers) return;
    const hostKey = providersHostId ?? "primary";
    const outdated = providers.filter(p => p.enabled && hasProviderUpdate(p.cliUpdate) && (p.cliUpdate?.latestVersion || p.cliUpdate?.runtime?.latestVersion));
    const key = (p: (typeof outdated)[number]) => `${hostKey}:${p.id}@${p.cliUpdate?.runtime ? pendingUpdates(p.cliUpdate) : p.cliUpdate?.latestVersion}`;
    const fresh = outdated.filter(p => !seenCliUpdateNotices.has(key(p)));
    if (!fresh.length) return;
    for (const p of fresh) seenCliUpdateNotices.add(key(p));
    const first = fresh[0];
    const name = first.id === "copilot" && !first.cliUpdate?.runtime ? `${first.name} SDK` : first.name;
    const changes = first.cliUpdate?.runtime ? pendingUpdates(first.cliUpdate) : `${first.cliUpdate!.installedVersion ?? ""} -> ${first.cliUpdate!.latestVersion}`.trim();
    const message =
      fresh.length === 1
        ? `${name} update available: ${changes}`
        : `${fresh.length} provider updates available`;
    showToast(message, "info");
  }, [canCheck, live, providers, providersHostId]);
  const reload = async (includeModels: boolean) => {
    if (!live || member || refreshing || refreshingModels) return;
    setRefreshing(true);
    try {
      if (canCheck) await api.providers(true);
      if (includeModels && canRefreshModels) await refreshModels({ hostId: providersHostId });
    } catch {
      showToast("Couldn't refresh all providers. Check the connection and try again.", "error");
    } finally {
      await refresh("providers", providersHostId);
      setRefreshing(false);
    }
  };
  const handleRefreshModels = async () => {
    if (refreshingModels || !canRefreshModels || !live) return;
    setRefreshingModels(true);
    try {
      const list = await refreshModels({ hostId: providersHostId });
      showToast(`Refreshed · ${modelCountLabel(availableModels(list))}`, "success");
    } catch {
      showToast("Couldn't refresh models. Check the connection and try again.", "error");
    } finally {
      setRefreshingModels(false);
    }
  };
  const groups = [true, false].map((enabled) => ({ enabled, items: providers?.filter((p) => p.enabled === enabled) ?? [] }));
  return (
    <Page title="Model providers" onRefresh={!member && live ? () => reload(true) : undefined} refreshing={refreshing}>
      {!member && (
        <>
          {!online || hostMeta.disconnected ? (
            <T variant="footnote" color="warning">
              Your computer is offline.{providers ? " Showing the last known status." : ""}
            </T>
          ) : providersState.error && !providersState.loading ? (
            <EmptyState
              title={hostListErrorMessage(providersState.error, hostMeta.name, false, "providers").title}
              text={providers ? "Showing the last known status." : undefined}
              action="Retry"
              onAction={() => void refresh("providers", providersHostId)}
            />
          ) : !providers ? (
            <Loading />
          ) : (
            !providers.length && <EmptyState title="No providers available" />
          )}
          {groups.map(
            ({ enabled, items }) =>
              items.length > 0 && (
                <View key={String(enabled)}>
                  <Label>{enabled ? "Your providers" : "Add a provider"}</Label>
                  <Group>
                    {items.map((p) => {
                      const count =
                        !p.connected || p.starting
                          ? ""
                          : modelsState.error
                            ? "Models unavailable"
                            : models
                              ? modelCountLabel(availableModels(models, p.id))
                              : "Loading models…";
                      return (
                        <Row
                          key={p.id}
                          leading={<ProviderIcon provider={p.id} name={p.name} size={30} tile />}
                          title={p.name}
                          titleLines={0}
                          subtitleLines={0}
                          subtitle={
                            enabled
                              ? [p.error ? "Unavailable" : providerBadge(p).label, p.connected && p.plan, count, canCheck && (p.cliUpdate?.updateAvailable || p.cliUpdate?.error) && cliStatus(p.cliUpdate, p.id)]
                                  .filter(Boolean)
                                  .join(" · ")
                              : "Off"
                          }
                          chevron
                          onPress={() => router.push({ pathname: "/models/[id]", params: { id: p.id } })}
                        />
                      );
                    })}
                  </Group>
                </View>
              ),
          )}
          <Group>
            <Row title="Plans & limits" titleLines={0} chevron onPress={() => router.push("/settings/limits")} />
            <Row
              title={refreshing ? "Checking…" : "Check for updates"}
              titleLines={0}
              subtitleLines={0}
              subtitle={!canCheck ? "Update Botkins on your computer to check provider versions" : lastCheck ? `Checked ${new Date(lastCheck).toLocaleString()}` : undefined}
              disabled={!live || refreshing || refreshingModels || !canCheck}
              onPress={() => void reload(false)}
            />
            {connectedCount > 0 && (
              <Row
                leading={<IconTile icon={RefreshCw} color={colors.accent} />}
                title={refreshingModels ? "Refreshing models…" : "Refresh models"}
                titleLines={0}
                subtitleLines={0}
                subtitle={!canRefreshModels ? "Update Botkins on your computer to refresh models" : undefined}
                trailing={refreshingModels ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                disabled={!live || refreshingModels || refreshing || !canRefreshModels}
                onPress={() => void handleRefreshModels()}
              />
            )}
          </Group>
        </>
      )}
      <Group>
        <Row
          title="Model defaults"
          subtitle={settings && models ? describeChoice(settings.model, models, defaultProviderOf(providers)).label : undefined}
          titleLines={0}
          subtitleLines={0}
          chevron
          onPress={() => router.push("/models/defaults")}
        />
        {!member && canManageSettings && <RouterEntryRow onPress={() => router.push("/models/router")} />}
        {!member && <DecisionEntryRow />}
      </Group>
    </Page>
  );
}

export function ModelDefaults() {
  const settings = useSettings();
  const models = useModelsFor(undefined).value;
  const providers = useProvidersFor(undefined).value;
  const member = useHostMember();
  const connected = useOnline();
  const synced = useApp((s) => s.synced);
  const meta = useListHostMeta(null);
  const online = connected && synced && !meta.disconnected;
  const canManage = useCan("agents", "manage") && online;
  const canManageSettings = useCan("settings", "manage") && !member;
  const fallback = describeChoice(settings?.model, models, defaultProviderOf(providers));
  // The Default routines model, on a computer that has one ("routine-models-v1"). Without it routines use the default model.
  const routineModels = useHostCapability("routine-models-v1");
  const routines = describeChoice(settings?.routineModel ?? settings?.model, models, defaultProviderOf(providers));
  // The Default subagents model, on a computer that has one ("subagent-models-v1"). Without it subagents use their parent chat's model.
  const subagentModels = useHostCapability("subagent-models-v1");
  const subagents = describeChoice(settings?.subagentModel, models, defaultProviderOf(providers));
  // The Default computer-use model ("computer-use-model-v1"), the owner's. Without it computer use runs on the current chat's model.
  const computerUseModels = useHostCapability(COMPUTER_USE_MODEL_CAP) && !member;
  const computerUse = describeChoice(settings?.computerUseModel, models, defaultProviderOf(providers));
  // The owner's Avatar generation model ("avatar-generation-v2", with Bot Studio's "generated-avatars-v1"). Unset is Automatic.
  const avatarSetting = useHostCapability("avatar-generation-v2");
  const generatedAvatars = useHostCapability("generated-avatars-v1");
  const avatarModels = avatarSetting && generatedAvatars && !member;
  const avatar = describeChoice(settings?.avatarModel, models, defaultProviderOf(providers));
  // The Default compaction model & compact-on-resume window ("compaction-models-v1").
  const compactionModels = useHostCapability("compaction-models-v1");
  const compaction = describeChoice(settings?.compactionModel, models, defaultProviderOf(providers));
  // The Default upkeep model ("upkeep-v1").
  const upkeepModels = useHostCapability("upkeep-v1");
  const upkeep = describeChoice(settings?.upkeepModel, models, defaultProviderOf(providers));
  const compactMinutes = settings?.compactOnResumeMinutes ?? 60;
  const compactOptions = (
    COMPACT_RESUME_CHOICES.includes(compactMinutes) ? COMPACT_RESUME_CHOICES : [...COMPACT_RESUME_CHOICES, compactMinutes].sort((a, b) => a - b)
  ).map(compactResumeOption);
  const autoCompactPct = settings?.autoCompactPercent ?? 50;
  const autoCompactOptions = (AUTO_COMPACT_CHOICES.includes(autoCompactPct) ? AUTO_COMPACT_CHOICES : [...AUTO_COMPACT_CHOICES, autoCompactPct].sort((a, b) => a - b)).map(
    autoCompactOption,
  );
  const compactKeepPct = settings?.compactKeepPercent ?? 20;
  const maxKeep = Math.min(50, autoCompactPct - 10);
  const keepBase = COMPACT_KEEP_CHOICES.filter((p) => p <= maxKeep);
  const compactKeepOptions = (keepBase.includes(compactKeepPct) ? keepBase : [...keepBase, compactKeepPct].sort((a, b) => a - b)).map(compactKeepOption);
  // The Backup model and what is on hold, on a computer that has them ("model-failover-v1").
  const failover = useHostCapability("model-failover-v1");
  const backup = describeChoice(settings?.backupModel, models, defaultProviderOf(providers));
  // The owner's rules for delegated work ("orchestration-rules-v1"), on their own page.
  const orchestration = useHostCapability("orchestration-rules-v1") && !member && canManageSettings;
  const orchestrationCount = settings?.orchestrationRules?.length ?? 0;

  return (
    <Page title="Model defaults">
      <Group>
        <Row
          leading={<ProviderIcon provider={fallback.provider} name={fallback.providerLabel} size={36} tile />}
          title="Default model"
          subtitle={models ? fallback.label : undefined}
          titleLines={0}
          subtitleLines={0}
          chevron={canManage}
          onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "global" } }) : undefined}
        />
        {routineModels && (
          <Row
            leading={<ProviderIcon provider={routines.provider} name={routines.providerLabel} size={36} tile />}
            title="Default routines model"
            subtitle={models ? (settings?.routineModel ? routines.label : "Not set") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "routines" } }) : undefined}
          />
        )}
        {subagentModels && (
          <Row
            leading={<ProviderIcon provider={subagents.provider} name={subagents.providerLabel} size={36} tile />}
            title="Default subagents model"
            subtitle={models ? (settings?.subagentModel ? subagents.label : "Not set") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "subagents" } }) : undefined}
          />
        )}
        {computerUseModels && (
          <Row
            leading={<ProviderIcon provider={computerUse.provider} name={computerUse.providerLabel} size={36} tile />}
            title={MODEL_TITLE}
            subtitle={models ? (settings?.computerUseModel ? computerUse.label : MODEL_INHERIT) : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "computerUse" } }) : undefined}
          />
        )}
        {avatarModels && (
          <Row
            leading={<ProviderIcon provider={avatar.provider} name={avatar.providerLabel} size={36} tile />}
            title="Avatar generation"
            subtitle={models ? (settings?.avatarModel ? avatar.label : "Automatic") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "avatar" } }) : undefined}
          />
        )}
        {compactionModels && (
          <Row
            leading={<ProviderIcon provider={compaction.provider} name={compaction.providerLabel} size={36} tile />}
            title="Default compaction model"
            subtitle={models ? (settings?.compactionModel ? compaction.label : "Not set") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "compaction" } }) : undefined}
          />
        )}
        {upkeepModels && !member && (
          <Row
            leading={<ProviderIcon provider={upkeep.provider} name={upkeep.providerLabel} size={36} tile />}
            title="Default upkeep model"
            subtitle={models ? (settings?.upkeepModel ? upkeep.label : "Not set") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "upkeep" } }) : undefined}
          />
        )}
        {settings?.autoCompactPercent !== undefined &&
          (canManageSettings && online ? (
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
          ))}
        {settings?.compactKeepPercent !== undefined &&
          (canManageSettings && online ? (
            <ChoiceMenu
              title="Compaction retention floor"
              subtitle="Newest context kept verbatim"
              value={String(compactKeepPct)}
              options={compactKeepOptions}
              onChange={(pct) => void attempt(api.setPreferences({ compactKeepPercent: Number(pct) }))}
            />
          ) : (
            <Row
              title="Compaction retention floor" titleLines={0} subtitleLines={0}
              subtitle={compactKeepOption(compactKeepPct).label + " · " + (canManageSettings ? "Change it when your computer is back" : "The computer's owner changes it")}
            />
          ))}
        {compactionModels &&
          settings?.compactOnResumeMinutes !== undefined &&
          (canManageSettings && online ? (
            <ChoiceMenu
              title="Compact on resume"
              subtitle="Idle window before compacting large chats"
              value={String(compactMinutes)}
              options={compactOptions}
              onChange={(minutes) => void attempt(api.setPreferences({ compactOnResumeMinutes: Number(minutes) }))}
            />
          ) : (
            <Row
              title="Compact on resume" titleLines={0} subtitleLines={0}
              subtitle={compactResumeOption(compactMinutes).label + " · " + (canManageSettings ? "Change it when your computer is back" : "The computer's owner changes it")}
            />
          ))}
        {failover && (
          <Row
            leading={<ProviderIcon provider={backup.provider} name={backup.providerLabel} size={36} tile />}
            title="Backup model"
            subtitle={models ? (settings?.backupModel ? backup.label : "Not set") : undefined}
            titleLines={0}
            subtitleLines={0}
            chevron={canManage}
            onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "backup" } }) : undefined}
          />
        )}
        {failover && <Row title="On hold" chevron onPress={() => router.push("/models/holds")} />}
        {orchestration && (
          <Row title="Orchestration rules" subtitle={orchestrationCount ? orchestrationCount + (orchestrationCount === 1 ? " rule" : " rules") : "None"} chevron onPress={() => router.push("/models/orchestration")} />
        )}
      </Group>
      {(routineModels || subagentModels || computerUseModels || avatarModels || compactionModels || upkeepModels || failover) && (
        <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
          {[
            routineModels && "Routines use their own default unless they choose a model. With none set, they use the bot's model, then the default model.",
            subagentModels && "Subagents use their default unless the bot that starts one names a model. With none set, they use their parent chat's model.",
            computerUseModels && "Standard and real-time computer use run on the computer-use model. With none set, they use the current chat's model.",
            avatarModels && "Bot Studio draws avatars with the avatar generation model. Automatic uses a faster model with Low thinking on your default model's plan when it can.",
            compactionModels && "Compact on resume summarizes large idle chats on the compaction model before your next turn. With none set, it uses the chat's model.",
            upkeepModels && !member && "Upkeep and proactive alerts use the bot's low-cost model if you leave this unset.",
            failover && "When a model reaches its usage limit or its provider signs out, the turn goes on with the Backup model, if it can do what the turn needs.",
          ]
            .filter(Boolean)
            .join(" ")}
        </T>
      )}
    </Page>
  );
}

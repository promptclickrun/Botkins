import { router } from "expo-router";
import { RefreshCw } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import {
  MODELS_REFRESH_CAPABILITY,
  PROVIDER_CLI_UPDATE_CAPABILITY,
  refresh,
  refreshModels,
  useHostCapability,
  useHostMember,
  useListHostMeta,
  useModelsFor,
  useOnline,
  useProvidersFor,
  useProvidersHostId,
} from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { EmptyState, Group, IconButton, Label, Loading, Page, ProviderIcon, Row, T, useTheme } from "@/ui";
import { providerBadge } from "./status";
import { availableModels, cliStatus, hasProviderUpdate, modelCountLabel, pendingUpdates } from "./providerSummary";

// Tracks one-time update notices per provider@version so the toast never nags repeatedly.
const seenCliUpdateNotices = new Set<string>();

/** The providers models come from: the ones that are on, then the ones to add. One button checks them all. */
export default function Providers() {
  const { colors } = useTheme();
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
  const canRefreshModels = useHostCapability(MODELS_REFRESH_CAPABILITY, providersHostId) && !member;
  const canCheck = useHostCapability(PROVIDER_CLI_UPDATE_CAPABILITY, providersHostId) && !member;
  const [refreshing, setRefreshing] = useState(false);
  const connected = !!providers?.some((p) => p.enabled && p.connected);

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
  /** Checks each provider's version and reads its models again. */
  const reload = async () => {
    if (!live || member || refreshing) return;
    setRefreshing(true);
    try {
      if (canCheck) await api.providers(true);
      const list = connected && canRefreshModels ? await refreshModels({ hostId: providersHostId }) : undefined;
      showToast(list ? `Refreshed · ${modelCountLabel(availableModels(list))}` : "Refreshed", "success");
    } catch {
      showToast("Couldn't refresh all providers. Check the connection and try again.", "error");
    } finally {
      await refresh("providers", providersHostId);
      setRefreshing(false);
    }
  };
  const groups = [true, false].map((enabled) => ({ enabled, items: providers?.filter((p) => p.enabled === enabled) ?? [] }));
  return (
    <Page title="Model providers" onRefresh={!member && live ? reload : undefined} refreshing={refreshing}>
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
                  {enabled ? (
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <Label style={{ flex: 1 }}>Your providers</Label>
                      {(canCheck || canRefreshModels) &&
                        (refreshing ? (
                          <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                            <ActivityIndicator size="small" color={colors.muted} accessibilityLabel="Refreshing providers" />
                          </View>
                        ) : (
                          <IconButton icon={RefreshCw} label="Refresh providers" size={44} color={colors.muted} disabled={!live} onPress={() => void reload()} />
                        ))}
                    </View>
                  ) : (
                    <Label>Add a provider</Label>
                  )}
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
          {!!providers?.length && (!canCheck || !canRefreshModels) && (
            <T variant="footnote" color="muted">
              {"Update Botkins on your computer to " + (canCheck ? "refresh models" : canRefreshModels ? "check provider versions" : "check provider versions and refresh models") + "."}
            </T>
          )}
        </>
      )}
      {member && <EmptyState title="Only the owner can manage providers" />}
    </Page>
  );
}

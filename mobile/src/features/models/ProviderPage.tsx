import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Copy, Download, ExternalLink, KeyRound } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import type { ProviderStatus } from "@/link/types";
import {
  MODELS_REFRESH_CAPABILITY,
  PROVIDER_CLI_UPDATE_CAPABILITY,
  refresh,
  refreshModels,
  updateProviderCli,
  useHostCapability,
  useHostMember,
  useListHostMeta,
  useModelsFor,
  useOnline,
  useProvidersFor,
  useProvidersHostId,
} from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, callHost } from "@/state/link";
import { useProviderUsage } from "@/state/providerUsage";
import { showToast, useApp } from "@/state/store";
import { Button, EmptyState, Group, IconButton, Label, Loading, More, Page, ProviderIcon, radius, Row, space, T, useTheme } from "@/ui";
import { KEYED_CAPABILITY, keyedParts } from "./keyed";
import { ProviderCommand, useProviderCli } from "./ProviderCommand";
import { offersInstall } from "./providerCli";
import { KeyedKey, KeyedSettings } from "./KeyedSettings";
import { Limits } from "../settings/Limits";
import { availableModels, cliStatus, hasProviderUpdate, modelCountLabel, pendingUpdates, providerCopyLabel, runtimeChannel, runtimeSourceLabel, type RuntimeChannel } from "./providerSummary";
import { Services } from "./Services";
import { providerAction, SIGNIN_CAPABILITY } from "./signin";
import { providerBadge } from "./status";

/** Models shown before "Show all". */
const FEW_MODELS = 8;

export default function ProviderPage() {
  const { id, hostId: wanted } = useLocalSearchParams<{ id: string; hostId?: string }>();
  const providersState = useProvidersFor(undefined);
  const hostMeta = useListHostMeta(null);
  const providers = providersState.value;
  const providersHostId = useProvidersHostId();
  const member = useHostMember(providersHostId);
  const online = useOnline();
  const synced = useApp((s) => s.synced);
  // Opened for a named computer (guided setup's bot target): a different Settings computer never gets changed.
  if (wanted && wanted !== providersHostId)
    return (
      <Page>
        <EmptyState title="This provider is set up on another computer" text="Go back and choose the provider again." />
      </Page>
    );
  const provider = providers?.find((entry) => entry.id === id);
  if (member)
    return (
      <Page>
        <EmptyState title="Only the owner can manage providers" />
      </Page>
    );
  if (!online || hostMeta.disconnected)
    return (
      <Page title={provider?.name}>
        <EmptyState title="Your computer is offline" />
      </Page>
    );
  if (!synced)
    return (
      <Page>
        <Loading />
      </Page>
    );
  if (!providers)
    return (
      <Page>
        {providersState.error && !providersState.loading ? (
          <EmptyState
            title={hostListErrorMessage(providersState.error, hostMeta.name, hostMeta.disconnected, "providers").title}
            action="Retry"
            onAction={() => void providersState.reload()}
          />
        ) : (
          <Loading />
        )}
      </Page>
    );
  if (!provider)
    return (
      <Page>
        <EmptyState title="This provider is gone" />
      </Page>
    );
  return <Detail key={`${providersHostId}:${id}`} provider={provider} sourceHostId={providersHostId} stale={!!providersState.error} />;
}

function Detail({ provider, sourceHostId, stale }: { provider: ProviderStatus; sourceHostId: string | null; stale: boolean }) {
  const { colors } = useTheme();
  const online = useOnline();
  const catalog = useModelsFor(sourceHostId);
  const models = catalog.value?.filter((model) => model.provider === provider.id);
  const usageView = useProviderUsage(sourceHostId);
  const badge = providerBadge(provider);
  // "provider-signin-v1": the computer runs the sign-in or the install, and the phone finishes it.
  const signInCapable = useHostCapability(SIGNIN_CAPABILITY, sourceHostId);
  const action = providerAction(provider, signInCapable);
  // "provider-cli-setup-v1": the computer looks for the command before Install shows, and Install shows only when it is missing.
  const settingsHost = useApp((s) => (s.unified ? (s.settingsHostId ?? s.pairing?.serverId) : s.pairing?.serverId));
  const computer = useListHostMeta(sourceHostId).name ?? "Your computer";
  const command = useProviderCli(sourceHostId ?? settingsHost, provider.id);
  const missing = !command.busy && !command.problem && offersInstall(command.scan, provider.installed);
  // A command that is missing or doesn't work is the page's next step, so it leaves the fold, and stays out once fixed.
  const wrongCommand = !!command.problem || (!!command.scan && command.scan.state !== "ready");
  const [commandFirst, setCommandFirst] = useState(false);
  useEffect(() => {
    if (wrongCommand) setCommandFirst(true);
  }, [wrongCommand]);
  const [allModels, setAllModels] = useState(false);
  useEffect(() => {
    if (command.scan && (command.scan.state === "ready") !== provider.installed) void refresh("providers", sourceHostId);
  }, [command.scan, provider.installed, sourceHostId]);
  // "keyed-providers-v1": the computer takes a keyed provider's endpoint and models from here.
  const configurable = useHostCapability(KEYED_CAPABILITY, sourceHostId);
  const member = useHostMember(sourceHostId);
  const canRefreshModels = useHostCapability(MODELS_REFRESH_CAPABILITY, sourceHostId) && !member;
  const canUpdateCli = useHostCapability(PROVIDER_CLI_UPDATE_CAPABILITY, sourceHostId) && !member;
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [startingUpdate, setStartingUpdate] = useState(false);
  const keyed = provider.signIn === "key" ? provider.keyed : undefined;
  const cli = provider.cliUpdate;
  const sdk = provider.id === "copilot";
  // A computer with runtime updates reports the Copilot runtime beside the SDK; an older one never does.
  const runtime = sdk ? cli?.runtime : undefined;
  const canInstall = !!cli && hasProviderUpdate(cli) && (cli.canUpdate || !!runtime?.updateAvailable);
  const cliBusy = cli?.state === "waiting-for-idle" || cli?.state === "updating" || cli?.state === "restarting";
  const openSheet = (mode: "signin" | "install" | "token") => router.push({ pathname: "/models/signin", params: { id: provider.id, mode, hostId: sourceHostId ?? settingsHost } });

  const setOn = (on: boolean) => {
    const change = async () => {
      try {
        if (sourceHostId) await callHost(sourceHostId, "setProviderEnabled", provider.id, on);
        else await api.setProviderEnabled(provider.id, on);
      } catch (error) {
        const last = "Keep at least one model provider on.";
        showToast(error instanceof Error && error.message === last ? last : "Couldn't change this provider. Check the connection and try again.", "error");
      }
      await refresh("providers", sourceHostId);
    };
    if (on) return void change();
    Alert.alert(`Remove ${provider.name} from Botkins?`, "Its models leave the pickers until you turn it back on.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void change() },
    ]);
  };
  const signIn = async () => {
    try {
      if (sourceHostId) await callHost(sourceHostId, "signIn", provider.id);
      else await api.signIn(provider.id);
      showToast("Finish signing in on your computer", "info");
    } catch {
      showToast("Couldn't start sign-in. Check the connection and try again.", "error");
    }
  };
  const signOut = () =>
    Alert.alert("Sign out of " + provider.name + "?", undefined, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: async () => {
          try {
            if (sourceHostId) await callHost(sourceHostId, "signOut", provider.id);
            else await api.signOut(provider.id);
          } catch {
            showToast("Couldn't sign out. Check the connection and try again.", "error");
          }
          await refresh("providers", sourceHostId);
        },
      },
    ]);
  const copy = async (text: string) => {
    await Clipboard.setStringAsync(text);
    showToast("Copied", "success");
  };
  const handleRefreshModels = async () => {
    if (refreshingModels || !canRefreshModels) return;
    setRefreshingModels(true);
    try {
      const list = await refreshModels({ provider: provider.id, hostId: sourceHostId });
      showToast(`Refreshed · ${modelCountLabel(availableModels(list, provider.id))}`, "success");
    } catch {
      showToast("Couldn't refresh models. Check the connection and try again.", "error");
    } finally {
      setRefreshingModels(false);
    }
  };
  const handleUpdateCli = async (channel?: RuntimeChannel) => {
    if (startingUpdate || cliBusy || !canUpdateCli) return;
    setStartingUpdate(true);
    try {
      const res = await updateProviderCli(provider.id, sourceHostId, channel && runtime ? { channel } : undefined);
      if (res.state === "error") {
        showToast(res.message || "Couldn't install the update. Check again.", "error");
      } else if (res.state === "waiting-for-idle") {
        showToast("Updating when idle…", "info");
      } else if (res.state === "idle" && res.runtime?.installedVersion) {
        showToast(`Copilot runtime ${res.runtime.installedVersion} is running`, "success");
      } else {
        showToast(`Updating ${provider.name}${sdk && !runtime ? " SDK" : ""}…`, "info");
      }
    } catch {
      showToast("Couldn't start the update. Check again.", "error");
    } finally {
      setStartingUpdate(false);
    }
  };

  const setPrerelease = (on: boolean) => {
    if (!on) return void handleUpdateCli("stable");
    Alert.alert("Use prerelease Copilot runtimes?", "Botkins installs preview runtimes when Copilot is idle. They can reach new models sooner and can be less stable.", [
      { text: "Cancel", style: "cancel" },
      { text: "Use prereleases", onPress: () => void handleUpdateCli("prerelease") },
    ]);
  };

  const versionValue = cli?.installedVersion ?? provider.version;
  const copyValue = providerCopyLabel(provider.id, cli);
  type Fact = { title: string; value: string };
  const said = (list: { title: string; value?: string | false }[]) => list.filter((fact): fact is Fact => !!fact.value);
  const account = said([
    { title: "Account", value: provider.account },
    { title: "Plan", value: provider.plan },
  ]);
  const versions = said([
    { title: sdk ? "SDK version" : "Version", value: versionValue },
    { title: "Copy in use", value: copyValue },
    { title: "Runtime version", value: runtime && (runtime.installedVersion ?? "Unknown") },
    { title: "Runtime source", value: runtime && runtimeSourceLabel(runtime.source) },
    { title: "Runtime channel", value: runtime && (runtime.channel === "prerelease" ? "Prerelease" : "Stable") },
  ]);
  // An update, one in progress or one that failed is worth a place on the page; "up to date" waits in More.
  const updateNews = !!cli && (hasProviderUpdate(cli) || !!cli.updateAvailable || cliBusy || startingUpdate || cli.state === "error" || !!cli.error || !!runtime?.fallbackReason);
  const checked = cli?.checkedAt && `Checked ${new Date(cli.checkedAt).toLocaleString()}`;
  const commandPart = <ProviderCommand cli={command} computer={computer} onChanged={() => refresh("providers", sourceHostId)} />;
  const commandFolded = !missing && !commandFirst && !wrongCommand;
  const canRefresh = provider.enabled && provider.connected;
  const shownModels = allModels || (models?.length ?? 0) <= FEW_MODELS + 2 ? models : models?.slice(0, FEW_MODELS);

  return (
    <Page>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg }}>
        <ProviderIcon provider={provider.id} name={provider.name} size={40} tile />
        <View style={{ flex: 1, gap: space.xs }}>
          <T variant="title1" accessibilityRole="header">
            {provider.name}
          </T>
          <T variant="footnote" color="muted">
            {[badge.label, !catalog.error && provider.connected && models && modelCountLabel(availableModels(models))].filter(Boolean).join(" · ")}
          </T>
        </View>
      </View>
      {stale && (
        <T variant="footnote" color="warning">
          Couldn't refresh. Showing the last known status.
        </T>
      )}

      <Group>
        <Row title="On" toggled={provider.enabled} onToggle={setOn} />
      </Group>

      {!!keyed?.needs && (
        <View style={{ padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <T variant="subhead" weight="600">
            {keyed.needs}
          </T>
        </View>
      )}

      {!!provider.error && provider.installed && (
        <View style={{ padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.dangerSoft }}>
          <T variant="subhead" color="danger">
            Couldn't reach {provider.name}. Check the connection and try again.
          </T>
        </View>
      )}

      {missing ? (
        <View
          style={{
            gap: space.md,
            padding: space.lg,
            borderRadius: radius.lg,
            backgroundColor: colors.surface,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.line,
          }}
        >
          <T variant="callout" weight="600">
            Install it on your computer first.
          </T>
          {signInCapable && !!provider.install?.command && <Button title="Install on your computer" icon={Download} size="lg" wide onPress={() => openSheet("install")} />}
          {!!provider.install?.command && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, borderRadius: radius.sm, backgroundColor: colors.sunken }}>
              <T variant="mono" selectable style={{ flex: 1, paddingVertical: space.md }}>
                {provider.install.command}
              </T>
              <IconButton icon={Copy} label="Copy install command" size={44} color={colors.ink2} onPress={() => void copy(provider.install!.command!)} />
            </View>
          )}
          {!!provider.install?.url && (
            <Button title="Install guide" icon={ExternalLink} variant="secondary" size="sm" onPress={() => void WebBrowser.openBrowserAsync(provider.install!.url)} />
          )}
        </View>
      ) : (
        provider.installed && (
          <>
          {action.kind === "signin" && <Button title="Sign in" size="lg" wide onPress={() => openSheet("signin")} />}
          {action.kind === "signin" && action.token && <Button title="Use a token instead" icon={KeyRound} variant="ghost" wide onPress={() => openSheet("token")} />}
          {action.kind === "token" && <Button title="Sign in with a token" icon={KeyRound} size="lg" wide onPress={() => openSheet("token")} />}
          {action.kind === "computer" && <Button title="Sign in on your computer" size="lg" wide onPress={signIn} />}
          {keyed && configurable && <KeyedKey provider={provider} keyed={keyed} sourceHostId={sourceHostId} />}
          {keyed &&
            keyedParts(keyed).any &&
            (configurable ? (
              // Key by source host + saved config so switching hosts or reloading always rebinds the form to the exact host that supplied it.
              <KeyedSettings key={(sourceHostId ?? "") + ":" + JSON.stringify(keyed.config)} provider={provider} keyed={keyed} sourceHostId={sourceHostId} />
            ) : (
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.lg }}>
                Set up its endpoint and models in Settings › Model providers on your computer.
              </T>
            ))}
          {(account.length > 0 || (provider.connected && provider.signOut && !keyed)) && (
            <View>
              <Group>
                {account.map((fact) => (
                  <Row key={fact.title} title={fact.title} subtitle={fact.value} titleLines={0} subtitleLines={0} />
                ))}
                {provider.connected && provider.signOut && !keyed && (
                  <Row title="Sign out" titleLines={0} tone="danger" onPress={signOut} />
                )}
              </Group>
            </View>
          )}
          {provider.connected && <Limits view={usageView} provider={provider} offline={stale} />}
          {provider.signIn === "services" && <Services providerId={provider.id} sourceHostId={sourceHostId} />}
          </>
        )
      )}

      {cli && provider.installed && updateNews && (
        <View>
          <Group>
            <Row
              title={cliStatus(cli, provider.id)}
              titleLines={0}
              subtitle={[
                cliBusy && cli.message,
                runtime ? !cliBusy && pendingUpdates(cli) : cli.updateAvailable && cli.latestVersion,
                !cliBusy && runtime?.fallbackReason,
                runtime?.updateAvailable && !cliBusy && "Newer Copilot models can need a newer runtime",
              ].filter(Boolean).join(" · ") || undefined}
              subtitleLines={0}
              trailing={cliBusy || startingUpdate ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
            />
            {cli.updateAvailable &&
              canUpdateCli &&
              !cliBusy &&
              (canInstall ? (
                <Row title="Install when idle" titleLines={0} tone="accent" disabled={startingUpdate || !online} onPress={() => void handleUpdateCli()} />
              ) : (
                <Row title={cli.binarySource === "bundled" ? "Updates with Botkins" : "Use the tool's installer to update it"} titleLines={0} />
              ))}
          </Group>
          {!canUpdateCli && cli.updateAvailable && (
            <T variant="footnote" color="muted" style={{ marginTop: space.xs, paddingHorizontal: space.lg }}>
              Update Botkins on your computer to install provider updates from here.
            </T>
          )}
        </View>
      )}

      {!commandFolded && commandPart}

      {(!!models?.length || canRefresh) && (
        <View>
          <Label>Models</Label>
          <Group>
            {catalog.error ? <Row title="Models unavailable" /> : !models ? <Loading /> : !models.length && <Row title="No models on this account" titleLines={0} />}
            {(shownModels ?? []).map((model) => (
              <Row
                key={model.id + (model.group ?? "")}
                title={model.name}
                titleLines={0}
                subtitleLines={0}
                subtitle={
                  model.available === false ? "Not on this account" : [model.recommended && "Recommended", model.group ?? model.description].filter(Boolean).join(" · ")
                }
              />
            ))}
            {!!models && !!shownModels && shownModels.length < models.length && (
              <Row title={"Show all " + models.length} tone="accent" onPress={() => setAllModels(true)} />
            )}
          </Group>
        </View>
      )}

      {((provider.installed && !!cli) || versions.length > 0 || canRefresh || (commandFolded && command.available && command.scan !== null)) && (
        <More>
          {(versions.length > 0 || !!cli) && (
            <Group>
              {cli && provider.installed && !updateNews && <Row title={cliStatus(cli, provider.id)} titleLines={0} subtitle={checked || undefined} subtitleLines={0} />}
              {versions.map((fact) => (
                <Row key={fact.title} title={fact.title} subtitle={fact.value} titleLines={0} subtitleLines={0} />
              ))}
              {runtime && canUpdateCli && (
                <Row
                  title="Prerelease runtimes"
                  subtitle="Get new Copilot runtimes before they're stable"
                  titleLines={0}
                  subtitleLines={0}
                  toggled={runtimeChannel(cli) === "prerelease"}
                  onToggle={setPrerelease}
                  disabled={startingUpdate || cliBusy || !online}
                />
              )}
            </Group>
          )}
          {canRefresh && (
            <Group>
              {canRefreshModels ? (
                <Row
                  title={refreshingModels ? "Refreshing models…" : "Refresh models"}
                  titleLines={0}
                  trailing={refreshingModels ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                  disabled={!online || refreshingModels}
                  onPress={() => void handleRefreshModels()}
                />
              ) : (
                <Row title="Update Botkins on your computer to refresh models" titleLines={0} />
              )}
            </Group>
          )}
          {commandFolded && commandPart}
        </More>
      )}
    </Page>
  );
}

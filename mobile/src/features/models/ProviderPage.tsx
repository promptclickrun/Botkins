import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ArrowDownCircle, Copy, Download, ExternalLink, KeyRound, LogOut, Power, RefreshCw } from "lucide-react-native";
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
import { Button, EmptyState, Group, IconButton, IconTile, Label, Loading, Page, ProviderIcon, radius, Row, space, T, useTheme } from "@/ui";
import { KEYED_CAPABILITY, keyedParts } from "./keyed";
import { ProviderCommand, useProviderCli } from "./ProviderCommand";
import { offersInstall } from "./providerCli";
import { KeyedKey, KeyedSettings } from "./KeyedSettings";
import { Limits } from "../settings/Limits";
import { availableModels, cliStatus, modelCountLabel, providerCopyLabel } from "./providerSummary";
import { Services } from "./Services";
import { providerAction, SIGNIN_CAPABILITY } from "./signin";
import { providerBadge } from "./status";

export default function ProviderPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const providersState = useProvidersFor(undefined);
  const hostMeta = useListHostMeta(null);
  const providers = providersState.value;
  const providersHostId = useProvidersHostId();
  const member = useHostMember(providersHostId);
  const online = useOnline();
  const synced = useApp((s) => s.synced);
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
  const handleUpdateCli = async () => {
    if (startingUpdate || cliBusy || !canUpdateCli) return;
    setStartingUpdate(true);
    try {
      const res = await updateProviderCli(provider.id, sourceHostId);
      if (res.state === "error") {
        showToast("Couldn't install the update. Check again.", "error");
      } else if (res.state === "waiting-for-idle") {
        showToast("Updating when idle…", "info");
      } else {
        showToast(`Updating ${provider.name}${sdk ? " SDK" : ""}…`, "info");
      }
    } catch {
      showToast("Couldn't start the update. Check again.", "error");
    } finally {
      setStartingUpdate(false);
    }
  };

  const versionValue = cli?.installedVersion ?? provider.version;
  const copyValue = providerCopyLabel(provider.id, cli);
  const facts = [
    { title: "Account", value: provider.account },
    { title: "Plan", value: provider.plan },
    { title: sdk ? "SDK version" : "Version", value: versionValue },
    { title: "Copy in use", value: copyValue },
  ].filter((fact): fact is { title: string; value: string } => !!fact.value);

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
        <Row leading={<IconTile icon={Power} color={provider.enabled ? colors.success : colors.muted} />} title="On" toggled={provider.enabled} onToggle={setOn} />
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

      {cli && provider.installed && (
        <View>
          <Label>{sdk ? "SDK update" : "CLI update"}</Label>
          <Group>
            <Row
              leading={<IconTile icon={ArrowDownCircle} color={colors.accent} />}
              title={cliStatus(cli, provider.id)}
              titleLines={0}
              subtitle={[cli.updateAvailable && cli.latestVersion, cli.checkedAt && `Checked ${new Date(cli.checkedAt).toLocaleString()}`].filter(Boolean).join(" · ")}
              subtitleLines={0}
              trailing={cliBusy || startingUpdate ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
            />
            {cli.updateAvailable &&
              canUpdateCli &&
              !cliBusy &&
              (cli.canUpdate ? (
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
          {(facts.length > 0 || (provider.connected && provider.signOut && !keyed)) && (
            <View>
              <Label>Account</Label>
              <Group>
                {facts.map((fact) => (
                  <Row key={fact.title} title={fact.title} subtitle={fact.value} titleLines={0} subtitleLines={0} />
                ))}
                {provider.connected && provider.signOut && !keyed && (
                  <Row leading={<IconTile icon={LogOut} color={colors.danger} />} title="Sign out" titleLines={0} tone="danger" onPress={signOut} />
                )}
              </Group>
            </View>
          )}
          {provider.connected && <Limits view={usageView} provider={provider} offline={stale} />}
          {provider.signIn === "services" && <Services providerId={provider.id} sourceHostId={sourceHostId} />}
          </>
        )
      )}

      <ProviderCommand cli={command} computer={computer} onChanged={() => refresh("providers", sourceHostId)} />

      {(!!models?.length || (provider.enabled && provider.connected)) && (
        <View>
          <Label>Models</Label>
          <Group>
            {catalog.error ? <Row title="Models unavailable" /> : !models ? <Loading /> : !models.length && <Row title="No models on this account" titleLines={0} />}
            {provider.enabled && provider.connected && !canRefreshModels && <Row title="Update Botkins on your computer to refresh models" titleLines={0} />}
            {provider.enabled && provider.connected && canRefreshModels && (
              <Row
                leading={<IconTile icon={RefreshCw} color={colors.accent} />}
                title={refreshingModels ? "Refreshing models…" : "Refresh models"}
                titleLines={0}
                trailing={refreshingModels ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                disabled={!online || refreshingModels}
                onPress={() => void handleRefreshModels()}
              />
            )}
            {(models ?? []).map((model) => (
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
          </Group>
        </View>
      )}
    </Page>
  );
}

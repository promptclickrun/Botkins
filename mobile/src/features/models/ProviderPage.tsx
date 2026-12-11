import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ArrowDownCircle, Copy, Download, ExternalLink, KeyRound, LogOut, Power, RefreshCw, RotateCcw } from "lucide-react-native";
import { useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import type { ProviderStatus } from "@/link/types";
import {
  MODELS_REFRESH_CAPABILITY,
  PROVIDER_CLI_UPDATE_CAPABILITY,
  refresh,
  refreshModels,
  updateProviderCli,
  useCapability,
  useHostCapability,
  useHostMember,
  useListHostMeta,
  useModels,
  useOnline,
  useProvidersFor,
  useProvidersHostId,
} from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, attempt } from "@/state/link";
import { useProviderUsage } from "@/state/providerUsage";
import { showToast } from "@/state/store";
import { Badge, Button, EmptyState, Group, IconButton, IconTile, Label, Loading, Page, ProviderIcon, radius, Row, space, T, useTheme } from "@/ui";
import { KEYED_CAPABILITY, keyedParts } from "./keyed";
import { KeyedKey, KeyedSettings } from "./KeyedSettings";
import {
  bankedResetsLabel,
  makeResetCreditIdempotencyKey,
  nextResetCreditExpiry,
  resetCreditConfirmCopy,
  resetCreditExpiryText,
  resetCreditFeedback,
  type ResetCreditFeedback,
} from "./resetCredits";
import { Services } from "./Services";
import { providerAction, SIGNIN_CAPABILITY } from "./signin";
import { cliUpdateLine, providerBadge } from "./status";

export default function ProviderPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const providersState = useProvidersFor(undefined);
  const hostMeta = useListHostMeta(null);
  const providers = providersState.value;
  const providersHostId = useProvidersHostId();
  const member = useHostMember(providersHostId);
  const provider = providers?.find((entry) => entry.id === id);
  if (member) return <Page><EmptyState title="Only the owner can manage providers" /></Page>;
  if (!providers) return (
      <Page>
        {providersState.error && !providersState.loading ? (
          <EmptyState
            {...hostListErrorMessage(providersState.error, hostMeta.name, hostMeta.disconnected, "providers")}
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
  return <Detail provider={provider} sourceHostId={providersHostId} />;
}

function Detail({ provider, sourceHostId }: { provider: ProviderStatus; sourceHostId: string | null }) {
  const { colors } = useTheme();
  const online = useOnline();
  const models = useModels()?.filter((model) => model.provider === provider.id);
  const usageView = useProviderUsage(sourceHostId);
  const [redeeming, setRedeeming] = useState(false);
  const [resetFeedback, setResetFeedback] = useState<ResetCreditFeedback>();
  const [resetError, setResetError] = useState("");
  const badge = providerBadge(provider);
  // "provider-signin-v1": the computer runs the sign-in or the install, and the phone finishes it.
  const action = providerAction(provider, useCapability(SIGNIN_CAPABILITY));
  // "keyed-providers-v1": the computer takes a keyed provider's endpoint and models from here.
  const configurable = useCapability(KEYED_CAPABILITY);
  const member = useHostMember(sourceHostId);
  const canRefreshModels = useHostCapability(MODELS_REFRESH_CAPABILITY, sourceHostId) && !member;
  const canUpdateCli = useHostCapability(PROVIDER_CLI_UPDATE_CAPABILITY, sourceHostId) && !member;
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [startingUpdate, setStartingUpdate] = useState(false);
  const keyed = provider.signIn === "key" ? provider.keyed : undefined;
  const codexUsage = provider.id === "codex" && provider.connected ? usageView.of("codex") : undefined;
  const resetCredits = codexUsage && codexUsage.account !== "api-key" ? codexUsage.resetCredits : undefined;
  const now = Date.now();
  const nextExpiry = nextResetCreditExpiry(resetCredits, now);
  const expiryText = resetCreditExpiryText(nextExpiry, { now });
  const canRedeemResets =
    !!resetCredits &&
    resetCredits.availableCount > 0 &&
    usageView.canRedeemResetCredits === true &&
    typeof usageView.consumeResetCredit === "function";

  const runRedeem = async () => {
    if (!usageView.consumeResetCredit || redeeming) return;
    const idempotencyKey = makeResetCreditIdempotencyKey();
    setRedeeming(true);
    setResetError("");
    setResetFeedback(undefined);
    try {
      const result = await usageView.consumeResetCredit({ provider: "codex", idempotencyKey });
      const next = resetCreditFeedback(result.outcome);
      setResetFeedback(next);
      showToast(next.message, next.tone === "success" ? "success" : "info");
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "Couldn't use banked reset.";
      setResetError(message);
      showToast(message, "error");
    } finally {
      setRedeeming(false);
    }
  };

  const confirmRedeem = () => {
    if (!resetCredits || redeeming) return;
    const copy = resetCreditConfirmCopy(resetCredits.availableCount);
    Alert.alert(copy.title, copy.body, [
      { text: "Cancel", style: "cancel" },
      { text: copy.confirm, onPress: () => void runRedeem() },
    ]);
  };
  const cli = provider.cliUpdate;
  const cliBusy = cli?.state === "waiting-for-idle" || cli?.state === "updating" || cli?.state === "restarting";
  const cliLine = cliUpdateLine(provider);
  const openSheet = (mode: "signin" | "install" | "token") => router.push({ pathname: "/models/signin", params: { id: provider.id, mode } });

  const setOn = async (on: boolean) => {
    await attempt(api.setProviderEnabled(provider.id, on));
    await refresh("providers");
  };
  const signIn = () => void attempt(api.signIn(provider.id), "Finish signing in on your computer");
  const signOut = () =>
    Alert.alert("Sign out of " + provider.name + "?", undefined, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: async () => {
          await attempt(api.signOut(provider.id));
          await refresh("providers");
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
      const list = await attempt(refreshModels({ provider: provider.id, hostId: sourceHostId }));
      if (list) {
        const count = list.filter((m) => m.provider === provider.id && m.provider !== "botkins-router").length;
        showToast(`Refreshed · ${count === 1 ? "1 model" : `${count} models`}`, "success");
      }
    } finally {
      setRefreshingModels(false);
    }
  };
  const handleUpdateCli = async () => {
    if (startingUpdate || cliBusy || !canUpdateCli) return;
    setStartingUpdate(true);
    try {
      const res = await attempt(updateProviderCli(provider.id, sourceHostId));
      if (res?.state === "waiting-for-idle") {
        showToast("Updating when idle…", "info");
      } else if (res) {
        showToast(`Updating ${provider.name}…`, "info");
      }
    } finally {
      setStartingUpdate(false);
    }
  };

  const versionValue = cli?.installedVersion ?? provider.version;
  const copyValue = cli?.binarySource === "bundled" ? "Bundled with Botkins" : cli?.binaryPath;
  const facts = [
    { title: "Account", value: provider.account },
    { title: "Plan", value: provider.plan },
    { title: "Version", value: versionValue },
    { title: "Copy in use", value: copyValue },
  ].filter((fact): fact is { title: string; value: string } => !!fact.value);

  return (
    <Page>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg }}>
        <ProviderIcon provider={provider.id} name={provider.name} size={64} tile />
        <View style={{ flex: 1, gap: space.xs }}>
          <T variant="title1" accessibilityRole="header" numberOfLines={2}>
            {provider.name}
          </T>
          <Badge label={badge.label} tone={badge.tone} />
        </View>
      </View>
      {!!provider.description && (
        <T variant="subhead" color="muted" style={{ marginTop: -space.sm }}>
          {provider.description}
        </T>
      )}

      <Group>
        <Row leading={<IconTile icon={Power} color={provider.enabled ? colors.success : colors.muted} />} title="On" toggled={provider.enabled} onToggle={(on) => void setOn(on)} />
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
            {provider.error}
          </T>
        </View>
      )}

      {cli?.state === "error" && !!cli.error && (
        <View style={{ padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.dangerSoft }}>
          <T variant="subhead" color="danger">
            {cli.error}
          </T>
        </View>
      )}

      {cli && (cli.updateAvailable || cliBusy) && provider.installed && (
        <View>
          <Label>CLI update</Label>
          <Group>
            <Row
              leading={<IconTile icon={ArrowDownCircle} color={colors.accent} />}
              title={cliLine ?? "Update available"}
              subtitle={cli.binaryPath}
              subtitleLines={2}
              trailing={cliBusy || startingUpdate ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
              disabled={!online || cliBusy || startingUpdate || !canUpdateCli || !cli.canUpdate}
              onPress={canUpdateCli && cli.canUpdate && !cliBusy ? () => void handleUpdateCli() : undefined}
            />
          </Group>
          {!canUpdateCli && cli.updateAvailable && (
            <T variant="footnote" color="muted" style={{ marginTop: space.xs, paddingHorizontal: space.lg }}>
              Update Botkins on your computer to install CLI updates from here.
            </T>
          )}
        </View>
      )}

      {!provider.installed ? (
        <View style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <T variant="callout" weight="600">
            {provider.message ?? "Install it on your computer first."}
          </T>
          {action.kind === "install" && <Button title="Install on your computer" icon={Download} size="lg" wide onPress={() => openSheet("install")} />}
          {!!provider.install?.command && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, borderRadius: radius.sm, backgroundColor: colors.sunken }}>
              <T variant="mono" selectable style={{ flex: 1, paddingVertical: space.md }}>
                {provider.install.command}
              </T>
              <IconButton icon={Copy} label="Copy install command" size={44} color={colors.ink2} onPress={() => void copy(provider.install!.command!)} />
            </View>
          )}
          {!!provider.install?.url && <Button title="Install guide" icon={ExternalLink} variant="secondary" size="sm" onPress={() => void WebBrowser.openBrowserAsync(provider.install!.url)} />}
        </View>
      ) : (
        <>
          {action.kind === "signin" && <Button title="Sign in" size="lg" wide onPress={() => openSheet("signin")} />}
          {action.kind === "signin" && action.token && <Button title="Use a token instead" icon={KeyRound} variant="ghost" wide onPress={() => openSheet("token")} />}
          {action.kind === "token" && <Button title="Sign in with a token" icon={KeyRound} size="lg" wide onPress={() => openSheet("token")} />}
          {action.kind === "computer" && <Button title="Sign in on your computer" size="lg" wide onPress={signIn} />}
          {keyed && <KeyedKey provider={provider} keyed={keyed} />}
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
                  <Row key={fact.title} title={fact.title} value={fact.value} />
                ))}
                {provider.connected && provider.signOut && !keyed && <Row leading={<IconTile icon={LogOut} color={colors.danger} />} title="Sign out" tone="danger" onPress={signOut} />}
              </Group>
            </View>
          )}
          {!!(resetCredits || resetFeedback || resetError) && (
            <View>
              <Label>Banked resets</Label>
              {!!resetCredits && (
                <Group>
                  <Row title={bankedResetsLabel(resetCredits.availableCount)} subtitle={expiryText} />
                  {canRedeemResets && (
                    <Row
                      leading={redeeming ? <ActivityIndicator size="small" color={colors.accentText} /> : <IconTile icon={RotateCcw} color={colors.accent} />}
                      title={redeeming ? "Resetting…" : "Use banked reset"}
                      tone="accent"
                      disabled={redeeming}
                      onPress={confirmRedeem}
                    />
                  )}
                </Group>
              )}
              {!!resetFeedback && (
                <T
                  variant="footnote"
                  color={resetFeedback.tone === "success" ? "success" : resetFeedback.tone === "warning" ? "warning" : "muted"}
                  style={{ marginTop: space.xs, paddingHorizontal: space.xs }}
                >
                  {resetFeedback.message}
                </T>
              )}
              {!!resetError && (
                <T variant="footnote" color="danger" accessibilityRole="alert" style={{ marginTop: space.xs, paddingHorizontal: space.xs }}>
                  {resetError}
                </T>
              )}
            </View>
          )}
          {provider.signIn === "services" && <Services providerId={provider.id} />}
        </>
      )}

      {(!!models?.length || (provider.enabled && provider.connected && canRefreshModels)) && (
        <View>
          <Label>Models</Label>
          <Group>
            {provider.enabled && provider.connected && canRefreshModels && (
              <Row
                leading={<IconTile icon={RefreshCw} color={colors.accent} />}
                title={refreshingModels ? "Refreshing models…" : "Refresh models"}
                subtitle={models ? `${models.length === 1 ? "1 model" : `${models.length} models`}` : undefined}
                trailing={refreshingModels ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
                disabled={!online || refreshingModels}
                onPress={() => void handleRefreshModels()}
              />
            )}
            {(models ?? []).map((model) => (
              <Row
                key={model.id + (model.group ?? "")}
                title={model.name}
                subtitle={model.available ? (model.group ?? model.description) : "Not on this account"}
                trailing={model.recommended ? <Badge label="Recommended" tone="accent" /> : undefined}
                disabled={!model.available}
              />
            ))}
          </Group>
        </View>
      )}
    </Page>
  );
}

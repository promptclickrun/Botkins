// The first launch's provider step on the phone, for the computer's owner only (design B). Each
// supported way is actionable here: a switched-off provider turns on in place, sign-in and install
// run in the existing sheet (/models/signin), a key, a local server or free services open the
// provider's own page. Success means the computer lists a chat model for that provider; no test
// message is sent. The bot draft stays in the caller while this runs.
import { type Href, router } from "expo-router";
import { CircleAlert, CircleCheck, RefreshCw } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ProviderStatus } from "@/link/types";
import { refresh, useHostCapability, useHostMember, useModelsFor, useProvidersFor, useProvidersHostId } from "@/state/hooks";
import { api, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { activeSettingsHostId } from "@/state/unified";
import { Button, Group, Loading, Row, ProviderIcon, space, T, useTheme } from "@/ui";
import { chatReadiness, SETUP_PROBLEM_WORDS, setupProblem } from "../../../../desktop/src/shared/guidedSetup";
import { PROVIDER_GROUP_COPY, splitOnboardingProviders } from "../../../../desktop/src/shared/onboardingChoices";
import { providerAction, SIGNIN_CAPABILITY } from "../models/signin";
import { PROVIDER_CLI_CAPABILITY } from "../models/providerCli";

export function ProviderStep({ hostName, hostId: target, draft, back, done, skip }: { hostName: string; hostId: string | null; draft: unknown; back: () => void; done: () => void; skip: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  // The computer the bot is made on: its providers and models, not another paired computer's.
  const providers = useProvidersFor(target);
  const models = useModelsFor(target);
  const settingsHost = useProvidersHostId();
  const hostId = target ?? settingsHost;
  // The sign-in sheet and provider page work on the Settings computer. They open only when it is
  // the bot's computer; otherwise setup stops here with a way to continue on that computer.
  const sameHost = () => {
    if (!target) return true;
    const { unified, settingsHostId, pairing } = useApp.getState();
    return activeSettingsHostId({ unified, settingsHost: settingsHostId, primaryHostId: pairing?.serverId ?? null }) === target;
  };
  const member = useHostMember(hostId);
  const capable = useHostCapability(SIGNIN_CAPABILITY, hostId);
  const canScan = useHostCapability(PROVIDER_CLI_CAPABILITY, hostId);
  const [chosen, setChosen] = useState<string>();
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState<string>();
  // Gated by the provider the owner picked here, until they pick another one.
  const ready = chatReadiness(providers.value, models.value, chosen);
  const any = chatReadiness(providers.value, models.value);

  if (member) return <View style={{ padding: space.xl, paddingTop: insets.top + space.huge }}><T>Only the owner of {hostName} can set up providers.</T></View>;
  if (!providers.value) return providers.error ? (
    <View style={{ padding: space.xl, paddingTop: insets.top + space.huge, gap: space.lg }}>
      <T>Botkins couldn't check the providers on {hostName}.</T>
      <Button title="Try again" icon={RefreshCw} onPress={() => void providers.reload()} />
    </View>
  ) : <Loading label="Checking providers…" />;

  /** Turns a provider on (when needed) and opens its own way in, without Settings. */
  async function start(p: ProviderStatus) {
    setChosen(p.id);
    setProblem(undefined);
    setBusy(p.id);
    try {
      if (!p.enabled) {
        // Always on the bot's computer, never the Settings one.
        if (hostId) await callHost(hostId, "setProviderEnabled", p.id, true);
        else await api.setProviderEnabled(p.id, true);
        await refresh("providers", hostId);
      }
    } catch (error) {
      setProblem(SETUP_PROBLEM_WORDS[setupProblem(error instanceof Error ? error.message : String(error))].text);
      return;
    } finally {
      setBusy("");
    }
    const action = providerAction({ ...p, enabled: true }, capable);
    if (action.kind === "none") return void (await check());
    // Rechecked after the awaits above: the Settings computer may have changed meanwhile.
    if (!sameHost()) return setProblem("Settings is managing another computer. Choose " + hostName + " in Settings, then try again.");
    const at = target ? { hostId: target } : {};
    // The provider page checks for existing commands before it offers an installation.
    if ((action.kind === "install" && !canScan) || action.kind === "signin" || action.kind === "token")
      return router.push({ pathname: "/models/signin", params: { id: p.id, mode: action.kind, ...at } } as unknown as Href);
    // A key, a local server, free services or a guide: the provider's own page has every field.
    router.push({ pathname: "/models/[id]", params: { id: p.id, ...at } } as unknown as Href);
  }

  /** Asks the computer for its providers and chat models again. Never sends a message. */
  async function check() {
    setBusy("check");
    setProblem(undefined);
    try {
      await refresh("providers", hostId);
      await refresh("models", hostId);
    } catch (error) {
      setProblem(SETUP_PROBLEM_WORDS[setupProblem(error instanceof Error ? error.message : String(error))].text);
    } finally {
      setBusy("");
    }
  }

  const { subscription, freeOrLocal, more } = splitOnboardingProviders(providers.value);
  const status = chosen ? ready : any;
  const name = (id?: string) => providers.value?.find((p) => p.id === id)?.name ?? "The provider";
  const row = (p: ProviderStatus) => (
    <Row key={p.id} title={p.name} subtitle={p.enabled && p.connected ? "Connected" : p.enabled && !p.installed ? (canScan ? "Check on " : "Install on ") + hostName : undefined}
      leading={<ProviderIcon provider={p.id} name={p.name} size={32} tile />} chevron
      value={busy === p.id ? "…" : p.enabled && p.connected ? undefined : p.signIn === "browser" ? "Sign in" : p.signIn === "key" ? "Set up" : "Choose"}
      disabled={!!busy} onPress={() => void start(p)} />
  );

  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: space.xl, paddingTop: insets.top + space.lg, paddingBottom: 160, gap: space.lg }}>
        <Button title="Back" variant="ghost" size="sm" onPress={back} style={{ alignSelf: "flex-start" }} accessibilityLabel="Back to starters" />
        <View style={{ gap: space.sm }}>
          <T variant="display" accessibilityRole="header">Connect a model provider</T>
          <T color="muted">Choose one for {hostName}. You only need to do this once.</T>
        </View>
        {status.state === "ready" ? (
          <View accessibilityRole="summary" style={{ flexDirection: "row", gap: space.md, alignItems: "center", backgroundColor: colors.surface, padding: space.lg, borderRadius: 16 }}>
            <CircleCheck size={22} color={colors.success} />
            <View style={{ flex: 1 }}>
              <T variant="headline">{name(status.provider)} connected</T>
              <T variant="footnote" color="muted">Chat model available</T>
            </View>
          </View>
        ) : (
          <>
            <Group>{subscription.map(row)}</Group>
            {freeOrLocal.length > 0 && <T variant="headline" accessibilityRole="header">{PROVIDER_GROUP_COPY.freeOrLocal.title}</T>}
            {freeOrLocal.length > 0 && <Group>{freeOrLocal.map(row)}</Group>}
            {more.length > 0 && <T variant="headline" accessibilityRole="header">More providers</T>}
            {more.length > 0 && <Group>{more.map(row)}</Group>}
          </>
        )}
        {(problem || status.state === "no-models" || status.state === "failed") && (
          <View accessibilityRole="alert" style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
            <CircleAlert size={18} color={colors.danger} />
            <T variant="subhead" color="danger" style={{ flex: 1 }}>
              {problem ?? (status.state === "no-models" ? SETUP_PROBLEM_WORDS["no-models"].text : SETUP_PROBLEM_WORDS[setupProblem(status.state === "failed" ? status.error : "")].text)}
              {draft != null ? " Your bot draft is saved." : ""}
            </T>
          </View>
        )}
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, gap: space.sm, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, backgroundColor: colors.canvas }}>
        {status.state === "ready" ? <Button title="Continue" size="lg" wide onPress={done} />
          : <Button title="Check models" icon={RefreshCw} size="lg" wide loading={busy === "check"} disabled={!!busy} onPress={() => void check()} />}
        <Button title="Not now" variant="ghost" wide onPress={skip} />
      </View>
    </View>
  );
}

// The phone's guided first launch after the first real connection (design B): device access, then
// a fresh look at the bots and rights decides home, waiting, or the first bot. Provider setup shows
// only for the target computer's owner when it lacks a chat model, and the bot draft is kept while
// it runs. src/features/firstRun/logic.ts keeps the stage and the first bot's transitions;
// desktop/src/shared/guidedSetup.ts the readiness and routing decisions.
import { type Href, router } from "expo-router";
import { CircleAlert, QrCode, RefreshCw } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DeviceSource } from "@/link/types";
import { accessReviewed, finishFirstRun, retrySave, useFirstRun } from "@/state/firstRun";
import { useBots, useModelsFor, useProvidersFor } from "@/state/hooks";
import { wake } from "@/state/link";
import { goFaceHome } from "@/features/face/navigation";
import { showToast, useApp } from "@/state/store";
import { BotAvatar, Button, Group, Loading, MascotPair, Row, space, T, useTheme } from "@/ui";
import { STARTERS } from "../../../link-host/starters.mjs";
import { afterAccess, chatReadiness, isChatModel } from "../../../../desktop/src/shared/guidedSetup";
import { useAIAllowed, useEligibleSources } from "../device/grant";
import { useWorkViewers } from "../home/useWorkAccess";
import { type Draft, type FirstBotPhase, firstBotView, memberReadiness, newBotParams, openStage } from "./logic";
import { AccessList } from "./AccessList";
import { endSetupUnanswered, LearningQuestion } from "./LearningQuestion";
import { ProviderStep } from "./ProviderStep";

const EVERYDAY = STARTERS.filter((s) => s.everyday);

/** Leaves setup for the person's home once setup is recorded as over, then (on Try again too) once. */
async function goHome(repair = false, host: string | null = null) {
  // Leaving the first-bot step without answering records "skip" for the computer whose question this step
  // showed (src/features/firstRun/LearningQuestion.tsx). Going straight home, it was never shown.
  if (host) await endSetupUnanswered(host).catch(() => {});
  return finishFirstRun({
    then: () => {
      goFaceHome();
      if (repair) showToast("Your computer needs a model provider. Open Settings › Model providers to fix it.", "info");
    },
  });
}

function SaveProblem() {
  const unsaved = useFirstRun((s) => s.unsaved);
  const [busy, setBusy] = useState(false);
  if (!unsaved) return null;
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xl, paddingVertical: space.sm }}>
      <T variant="footnote" color="danger" style={{ flex: 1 }}>Botkins couldn't save your progress on this phone.</T>
      <Button title="Try again" size="sm" variant="secondary" loading={busy} onPress={async () => { setBusy(true); await retrySave(); setBusy(false); }} />
    </View>
  );
}

export default function FirstRun() {
  const record = useFirstRun();
  // While a write failed, the screen stays where it is with Try again; nothing else replaces the route.
  const host = useApp((s) => s.pairing?.serverId);
  const hostName = useApp((s) => s.pairing?.name ?? "Your computer");
  const stage = openStage(record, host);
  // Another computer, a demo or finished setup: nothing to do here.
  useEffect(() => {
    if (record.loaded && !stage && !record.unsaved && !record.finishedNow) goFaceHome();
  }, [record.loaded, stage, record.unsaved, record.finishedNow]);
  if (!stage) return <Loading />;
  return (
    <View style={{ flex: 1 }}>
      {stage === "access" ? <Access hostName={hostName} /> : <Next hostName={hostName} />}
      <SaveProblem />
    </View>
  );
}

export function Access({ hostName }: { hostName: string }) {
  const { sources, homeV2 } = useEligibleSources();
  const aiAllowed = useAIAllowed();
  const [done, setDone] = useState(false);
  const finish = async () => {
    if (done) return;
    setDone(true);
    // Moves on only once kept; a failed save stays here with Try again.
    if (!(await accessReviewed())) setDone(false);
  };
  // No source applies here: continue without an empty step, once. A failed save waits for Try again.
  // Unknown is never "none".
  const skipped = useRef(false);
  useEffect(() => {
    if (sources && !sources.length && !skipped.current) {
      skipped.current = true;
      void accessReviewed();
    }
  }, [sources]);
  if (!sources || !sources.length) return <Loading label="Checking this phone…" />;
  return <AccessList host={hostName} sources={sources as DeviceSource[]} homeV2={homeV2} aiAllowed={aiAllowed} onDone={() => void finish()} done={done} />;
}

export function Next({ hostName }: { hostName: string }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const bots = useBots();
  const link = useApp((s) => s.link);
  const synced = useApp((s) => s.synced);
  const { botHosts, status } = useWorkViewers();
  const primary = useApp((s) => s.pairing?.serverId ?? null);
  // The computer a new bot is made on, as New bot picks it, and this person's role there.
  const target = botHosts.find((h) => h.id === primary) ?? botHosts[0];
  const owner = target?.personId === "owner";
  const providers = useProvidersFor(target?.id);
  const models = useModelsFor(target?.id);
  const ready = owner ? chatReadiness(providers.value, models.value) : memberReadiness(models.value, isChatModel);
  const visible = bots.filter((b) => !b.hidden).length;
  // Setup has no menu and no way back, so a phone that was removed meanwhile is told, and can pair again.
  const removed = link === "revoked";
  const decision = afterAccess({ status: synced ? status : link === "offline" ? "offline" : "unknown", bots: visible, canCreate: botHosts.length > 0, owner, ready: owner ? chatReadiness(providers.value, models.value) : { state: "loading" } });
  const [phase, setPhase] = useState<FirstBotPhase>({ at: "starters" });
  const view = firstBotView(phase, ready, owner, !!(models.error || providers.error));
  const left = useRef(false);

  // Bots or no rights: straight to the person's home, once. Existing bots on a computer without a
  // working provider tell the owner how to repair it.
  useEffect(() => {
    if (left.current) return;
    if (decision.to === "home" || decision.to === "empty-home") {
      left.current = true;
      // A failed save keeps this screen with Try again, which finishes the same way.
      void goHome(decision.to === "home" && !!decision.repair);
    }
  }, [decision.to]);
  // An owner's pick that needs provider setup stays there until its own Continue or Back.
  useEffect(() => {
    if (phase.at === "pending" && (view === "provider" || view === "owner-help")) setPhase({ at: "provider", draft: phase.draft });
  }, [view, phase, owner]);
  // A picked starter opens New bot once, when the computer lists a chat model: right away, after the
  // owner's Continue, or after a member's Check again finds one on the same computer.
  useEffect(() => {
    if (view !== "open" || left.current) return;
    if (phase.at !== "pending" && !(phase.at === "provider" && !owner && phase.draft)) return;
    left.current = true;
    const draft = phase.draft!;
    router.push({ pathname: "/bot/new", params: newBotParams(draft) } as unknown as Href);
    // Back from New bot returns to the starters with the draft remembered.
    setPhase({ at: "starters", last: draft });
    left.current = false;
  }, [view, phase, owner]);

  if (decision.to === "wait")
    return (
      <ScrollView contentContainerStyle={{ flexGrow: 1, padding: space.xl, paddingTop: insets.top + space.huge, gap: space.lg }}>
        {removed ? (
          <>
            <T variant="title1" accessibilityRole="header">Pair with {hostName} again</T>
            <T color="muted">This phone was removed from it. Your choices are saved.</T>
            <Button title="Pair again" icon={QrCode} size="lg" onPress={() => router.push("/pair/scan")} />
          </>
        ) : decision.offline ? (
          <>
            <T variant="title1" accessibilityRole="header">Reconnect to {hostName}</T>
            <T color="muted">Your choices are saved. Botkins checks for bots when the computer reconnects.</T>
            <Button title="Try again" icon={RefreshCw} size="lg" onPress={() => wake()} />
          </>
        ) : (
          <Loading label={"Checking " + hostName + "…"} />
        )}
      </ScrollView>
    );
  if (decision.to !== "first-bot") return <Loading />;
  const draft = phase.at === "starters" ? phase.last ?? null : phase.draft;
  const toStarters = () => setPhase({ at: "starters", ...(draft && { last: draft }) });
  if (view === "provider")
    return (
      <ProviderStep hostName={target?.name ?? hostName} hostId={target?.id ?? null} draft={draft} back={toStarters}
        done={() => (draft ? setPhase({ at: "pending", draft }) : toStarters())} skip={() => void goHome(false, target?.id ?? null)} />
    );
  if (view === "owner-help")
    return (
      <ScrollView contentContainerStyle={{ flexGrow: 1, padding: space.xl, paddingTop: insets.top + space.huge, gap: space.lg }}>
        <T variant="title1" accessibilityRole="header">Ask the owner to add a model</T>
        <T color="muted">{target?.name ?? hostName} has no AI model you can use yet. Its owner can connect one in Botkins on that computer.</T>
        {!!models.error && <T variant="footnote" color="danger" accessibilityRole="alert">Botkins couldn't check the models. Try again.</T>}
        <Button title="Check again" icon={RefreshCw} variant="secondary" loading={models.loading} onPress={() => void models.reload().catch(() => {})} />
        <Button title="Go to home" size="lg" onPress={() => void goHome(false, target?.id ?? null)} />
        <Button title="Back" variant="ghost" onPress={toStarters} />
      </ScrollView>
    );
  if (view === "checking" || view === "check-failed")
    return (
      <ScrollView contentContainerStyle={{ flexGrow: 1, padding: space.xl, paddingTop: insets.top + space.huge, gap: space.lg }}>
        {view === "checking" ? <Loading label={"Checking models on " + (target?.name ?? hostName) + "…"} /> : (
          <>
            <T variant="title1" accessibilityRole="header">Couldn't check models</T>
            <T color="muted">Botkins couldn't read the AI models on {target?.name ?? hostName}. Your bot draft is saved.</T>
            <Button title="Try again" icon={RefreshCw} size="lg" onPress={() => void Promise.all([providers.reload(), models.reload()])} />
          </>
        )}
        <Button title="Back" variant="ghost" onPress={toStarters} />
      </ScrollView>
    );

  const pick = (starter?: string) => setPhase({ at: "pending", draft: { ...(starter && { starter }) } });
  const needsProvider = owner && decision.provider;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: space.xl, paddingTop: insets.top + space.lg, paddingBottom: 120, gap: space.lg }}>
        <View style={{ alignItems: "center" }}><MascotPair size={72} /></View>
        <View style={{ gap: space.sm }}>
          <T variant="display" accessibilityRole="header">Create your first bot?</T>
          <T color="muted">Pick a starting point. You can change the name and role before you create it.</T>
        </View>
        <Group>
          {EVERYDAY.map((s) => (
            <Row key={s.id} title={s.name} subtitle={s.summary} subtitleLines={2} chevron
              leading={<BotAvatar look={{ ...s.look }} size={40} still />} onPress={() => pick(s.id)} />
          ))}
        </Group>
        <Button title="Make my own" variant="secondary" onPress={() => pick()} />
        <LearningQuestion host={target?.id ?? null} />
        <Button title="Import existing agents" variant="ghost" onPress={() => router.push({ pathname: "/bot/agents", params: { firstRun: "1" } } as unknown as Href)} />
        {needsProvider && (
          <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
            <CircleAlert size={16} color={colors.muted} />
            <T variant="footnote" color="muted" style={{ flex: 1 }}>{target?.name ?? hostName} needs a model provider first. You'll set one up next.</T>
          </View>
        )}
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, backgroundColor: colors.canvas }}>
        <Button title="Not now" variant="ghost" size="lg" wide onPress={() => void goHome(false, target?.id ?? null)} />
      </View>
    </View>
  );
}

export type { Draft };

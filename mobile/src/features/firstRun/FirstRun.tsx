// The phone's guided first launch after the first real connection (design B): device access, then
// a fresh look at the bots and rights decides home, waiting, or the first bot. Provider setup shows
// only for an owner whose computer lacks a chat model, and the bot draft is kept while it runs.
// src/features/firstRun/logic.ts keeps the stage; desktop/src/shared/guidedSetup.ts the decisions.
import { type Href, router } from "expo-router";
import { CircleAlert, RefreshCw } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DeviceSource } from "@/link/types";
import { accessReviewed, finishFirstRun, useFirstRun } from "@/state/firstRun";
import { useBots, useModelsFor, useProvidersFor } from "@/state/hooks";
import { wake } from "@/state/link";
import { startPath, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, Button, Group, Loading, MascotPair, Row, space, T, useTheme } from "@/ui";
import { STARTERS } from "../../../link-host/starters.mjs";
import { afterAccess, chatReadiness } from "../../../../desktop/src/shared/guidedSetup";
import { useEligibleSources } from "../device/grant";
import { useWorkViewers } from "../home/useWorkAccess";
import { openStage } from "./logic";
import { AccessList } from "./AccessList";
import { ProviderStep } from "./ProviderStep";

const EVERYDAY = STARTERS.filter((s) => s.everyday);

/** Leaves setup for the person's home, once, and records it finished. */
function goHome() {
  void finishFirstRun();
  router.replace(startPath(usePrefs.getState()) as Href);
}

export default function FirstRun() {
  const record = useFirstRun();
  const host = useApp((s) => s.pairing?.serverId);
  const hostName = useApp((s) => s.pairing?.name ?? "Your computer");
  const stage = openStage(record, host);
  // Another computer, a demo or finished setup: nothing to do here.
  useEffect(() => {
    if (record.loaded && !stage) router.replace(startPath(usePrefs.getState()) as Href);
  }, [record.loaded, stage]);
  if (!stage) return <Loading />;
  return stage === "access" ? <Access hostName={hostName} /> : <Next hostName={hostName} />;
}

function Access({ hostName }: { hostName: string }) {
  const { sources } = useEligibleSources();
  const [done, setDone] = useState(false);
  const finish = () => {
    if (done) return;
    setDone(true);
    void accessReviewed();
  };
  // No source applies here: continue without an empty step. Unknown is never "none".
  useEffect(() => {
    if (sources && !sources.length) void accessReviewed();
  }, [sources]);
  if (!sources || !sources.length) return <Loading label="Checking this phone…" />;
  return <AccessList host={hostName} sources={sources as DeviceSource[]} onDone={finish} done={done} />;
}

type Draft = { starter?: string } | null;

function Next({ hostName }: { hostName: string }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const bots = useBots();
  const link = useApp((s) => s.link);
  const synced = useApp((s) => s.synced);
  const owner = useApp((s) => s.parts.meta?.you?.kind !== "member" && !!s.parts.meta);
  const { botHosts, status } = useWorkViewers();
  const visible = bots.filter((b) => !b.hidden).length;
  const providers = useProvidersFor(undefined);
  const models = useModelsFor(undefined);
  const ready = chatReadiness(owner ? providers.value : [], owner ? models.value : []);
  const decision = afterAccess({ status: synced ? status : link === "offline" ? "offline" : "unknown", bots: visible, canCreate: botHosts.length > 0, owner, ready });
  const [draft, setDraft] = useState<Draft>(null);
  const [setup, setSetup] = useState(false);
  const left = useRef(false);

  // Bots or no rights: straight to the person's home, once.
  useEffect(() => {
    if (left.current) return;
    if (decision.to === "home" || decision.to === "empty-home") {
      left.current = true;
      goHome();
    }
  }, [decision.to]);

  if (decision.to === "wait")
    return (
      <View style={{ flex: 1, padding: space.xl, paddingTop: insets.top + space.huge, gap: space.lg }}>
        {decision.offline ? (
          <>
            <T variant="title1" accessibilityRole="header">Reconnect to {hostName}</T>
            <T color="muted">Your choices are saved. Botkins checks for bots when the computer reconnects.</T>
            <Button title="Try again" icon={RefreshCw} size="lg" onPress={() => wake()} />
          </>
        ) : (
          <Loading label={"Checking " + hostName + "…"} />
        )}
      </View>
    );
  if (decision.to !== "first-bot") return <Loading />;
  if (setup || (draft && decision.provider))
    return <ProviderStep hostName={hostName} draft={draft} back={() => setSetup(false)}
      done={() => (draft ? router.replace({ pathname: "/bot/new", params: { ...(draft.starter && { starter: draft.starter }), firstRun: "1" } } as unknown as Href) : setSetup(false))} skip={goHome} />;

  const pick = (starter?: string) => {
    const next = { ...(starter && { starter }) };
    setDraft(next);
    if (!decision.provider) router.replace({ pathname: "/bot/new", params: { ...(starter && { starter }), firstRun: "1" } } as unknown as Href);
  };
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
        <Button title="Import existing agents" variant="ghost" onPress={() => router.push("/bot/agents" as Href)} />
        {owner && decision.provider && (
          <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
            <CircleAlert size={16} color={colors.muted} />
            <T variant="footnote" color="muted" style={{ flex: 1 }}>{hostName} needs a model provider first. You'll set one up next.</T>
          </View>
        )}
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: Math.max(insets.bottom, space.md) + space.sm, backgroundColor: colors.canvas }}>
        <Button title="Not now" variant="ghost" size="lg" wide onPress={goHome} />
      </View>
    </View>
  );
}

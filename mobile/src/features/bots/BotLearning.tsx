// A bot's self-improvement, as on the computer (desktop/src/BotLearning.tsx): its switch, one short list of what it
// noted and changed with counts, each a tap away from its detail, and Reset behind a confirm. The owner's alone.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { BotLearning as Learning, LearningChange, LearningPatch, LearningPattern } from "@/link/types";
import { useBot, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { EmptyState, Group, Label, Loading, Page, Row, space, T } from "@/ui";

export const SELF_IMPROVEMENT = "self-improvement-v1";
type Detail = "pending" | "open" | "recent" | "skills";
const TITLES: Record<Detail, string> = { pending: "Waiting to review", open: "Changes being watched", recent: "Recently decided", skills: "Learned skills" };
const FROM = { bot: "This bot's own number", computer: "The computer's default", default: "The default" } as const;
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };

export default function BotLearning() {
  const { id, show } = useLocalSearchParams<{ id: string; show?: Detail }>();
  const bot = useBot(id);
  const supported = useCapability(SELF_IMPROVEMENT);
  const runs = usePart("runs");
  const [view, setView] = useState<Learning | null>();
  // Read again after each turn: a turn adds signals, and a review changes things.
  const turns = (runs ?? []).filter((r) => r.status !== "Working").length;
  useEffect(() => {
    if (!supported) return;
    let live = true;
    void attempt(api.botLearning(id)).then((v) => live && setView(v ?? null));
    return () => {
      live = false;
    };
  }, [id, supported, turns]);
  const set = (patch: LearningPatch) => {
    // The control moves at once; the computer's answer then replaces it.
    if (view)
      setView({
        ...view,
        ...(patch.on !== undefined && { on: patch.on }),
        ...(patch.report !== undefined && { report: patch.report }),
        ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" as const }),
        ...(patch.forgetSkill && { learnedSkills: view.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
      });
    void attempt(api.setBotLearning(id, patch), patch.reset ? "Reset" : patch.forgetSkill ? "Skill removed" : undefined).then((v) => v && setView(v));
  };
  const forget = (name: string) =>
    Alert.alert("Remove the skill " + name + "?", (bot?.name ?? "This bot") + " stops using what it learned here. Its other skills, memory and profile stay as they are.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => set({ forgetSkill: name }) },
    ]);
  const reset = () =>
    Alert.alert("Reset what " + (bot?.name ?? "this bot") + " noted?", "This forgets every correction, failure, change and count it kept for self-improvement. Its memory and profile stay as they are.", [
      { text: "Cancel", style: "cancel" },
      { text: "Reset", style: "destructive", onPress: () => set({ reset: true }) },
    ]);
  const title = show ? TITLES[show] : "Self-improvement";
  if (!bot) return <Page title={title}><EmptyState title="This bot is gone" /></Page>;
  if (!supported)
    return (
      <Page title={title}>
        <Group>
          <Row title="Self-improvement" subtitle="Update the app on your computer" disabled />
        </Group>
      </Page>
    );
  if (view === undefined) return <Page title={title}><Loading /></Page>;
  if (view === null) return <Page title={title}><EmptyState title="Self-improvement didn't load" /></Page>;
  if (show) return <Page title={title}><DetailList view={view} detail={show} forget={forget} /></Page>;
  const rows: [Detail, number][] = [["pending", view.pending.length], ["open", view.open.length], ["recent", view.recent.length], ...(view.learnedSkills ? [["skills", view.learnedSkills.length] as [Detail, number]] : [])];
  const max = view.maxChanges;
  return (
    <Page title="Self-improvement">
      <T color="muted" style={{ paddingHorizontal: space.xs }}>
        {bot.name} notes when you correct it, state a rule, or a tool fails, then quietly improves its own memory and instructions. Each change is measured and taken back if it didn't help.
      </T>
      <Group>
        <Row
          title="Learn from chats"
          subtitle={!view.hostOn ? "Off on this computer: Settings › Chat" : view.running ? "Reviewing now" : view.lastRetro ? "Last review " + new Date(view.lastRetro.at).toLocaleString() : "No review yet"}
          toggled={view.on}
          disabled={!view.hostOn}
          onToggle={(on) => set({ on })}
        />
        <Row title="Tell me in Feed" subtitle="One post when a review changes something" toggled={view.report} disabled={!view.on || !view.hostOn} onToggle={(report) => set({ report })} />
      </Group>
      {max !== undefined && (
        <Group>
          <Row title="Changes per review" subtitle={FROM[view.maxChangesFrom ?? "default"]} value={String(max)} />
          <Row title="Fewer" tone="accent" disabled={max <= 1 || !view.on} onPress={() => set({ maxChanges: max - 1 })} />
          <Row title="More" tone="accent" disabled={max >= 10 || !view.on} onPress={() => set({ maxChanges: max + 1 })} />
        </Group>
      )}
      <Group>
        {rows.map(([key, count]) => (
          <Row key={key} title={TITLES[key]} value={String(count)} chevron={!!count} disabled={!count} onPress={() => router.push({ pathname: "/bot/[id]/learning", params: { id: bot.id, show: key } })} />
        ))}
      </Group>
      <Group>
        <Row title="Reset…" tone="danger" disabled={!rows.some(([, count]) => count)} onPress={reset} />
      </Group>
    </Page>
  );
}

function DetailList({ view, detail, forget }: { view: Learning; detail: Detail; forget: (name: string) => void }) {
  if (detail === "skills")
    return (
      <View style={{ gap: space.md }}>
        {(view.learnedSkills ?? []).map((s) => (
          <View key={s.name}>
            <Label>{s.name + (s.verdict ? " · " + (s.verdict === "watching" ? "Watching" : s.verdict === "kept" ? "Kept" : "Taken back") : "")}</Label>
            <Group>
              <Row title={s.description} titleLines={3} subtitle={s.instructions} subtitleLines={12} />
              <Row title="Remove…" tone="danger" onPress={() => forget(s.name)} />
            </Group>
          </View>
        ))}
      </View>
    );
  if (detail === "pending")
    return (
      <Group>
        {view.pending.map((p) => (
          <Row key={p.key} title={KIND[p.kind] + " · " + p.count + "× in " + p.chats.length + (p.chats.length === 1 ? " chat" : " chats")} subtitle={p.samples[0]} subtitleLines={3} />
        ))}
      </Group>
    );
  const list = detail === "open" ? view.open : view.recent;
  return (
    <View style={{ gap: space.md }}>
      {list.map((c) => (
        <View key={c.id}>
          <Label>{VERDICT[c.verdict] + " · " + c.target}</Label>
          <Group>
            <Row title={c.change} titleLines={3} subtitle={[c.reason ?? c.note, c.undo && "Undo: " + c.undo].filter(Boolean).join("\n")} subtitleLines={4} />
          </Group>
        </View>
      ))}
    </View>
  );
}

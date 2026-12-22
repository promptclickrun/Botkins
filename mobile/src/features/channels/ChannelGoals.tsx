// A channel's goals, its Brief and what they were before. Every line says who wrote it. When someone else changed a
// line while it was being edited, nothing is written over: both texts are shown and the person chooses.
import { Check, Pencil, Plus, Trash2, X } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { Project } from "@/link/types";
import { api } from "@/state/link";
import { ago, past } from "@/state/time";
import { Button, Field, Group, IconButton, Markdown, Skeleton, space, T, Tap, useTheme } from "@/ui";
import { useDraftExit } from "@/ui/useDraftExit";
import { isConflict, type ChannelAuthor, type ChannelChange, type ChannelGoal } from "../../../../desktop/src/shared/channel";
import { Clash, Quiet, Section, useRun, Wrong } from "./bits";

const by = (author?: ChannelAuthor) => (author ? author.name + (author.kind === "guest" ? " (guest)" : "") : "");
const byline = (goal: ChannelGoal) =>
  by(goal.author) + (goal.updatedBy && goal.updatedBy.id !== goal.author.id ? " · edited by " + by(goal.updatedBy) : "") + " · " + ago(goal.updatedAt);

export function ChannelGoals({ channelId, goals, edit }: { channelId: string; goals: ChannelGoal[]; edit: boolean }) {
  const { colors } = useTheme();
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string; base: number }>();
  const [clash, setClash] = useState<{ id: string; text: string; current: ChannelGoal | null }>();
  const { busy, error, setError, run } = useRun();
  useDraftExit(!!text.trim() || !!clash || (!!editing && editing.text !== goals.find((goal) => goal.id === editing.id)?.text));
  const save = (id: string, words: string, base: number) => run(async () => {
    const answer = await api["channelWork.saveGoal"](channelId, { id, text: words, base });
    setEditing(undefined);
    setClash(isConflict<ChannelGoal>(answer) ? { id, text: words, current: answer.conflict.current } : undefined);
  });
  const add = (words: string, done: () => void) => run(async () => {
    await api["channelWork.saveGoal"](channelId, { text: words });
    done();
  });
  const check = (goal: ChannelGoal) => run(async () => {
    const answer = await api["channelWork.saveGoal"](channelId, { id: goal.id, done: !goal.done, base: goal.updatedAt });
    if (isConflict(answer)) setError("Someone just changed this goal. Look at it again, then check it off.");
  });
  const remove = (goal: ChannelGoal) => Alert.alert("Remove this goal?", goal.text, [
    { text: "Cancel", style: "cancel" },
    { text: "Remove", style: "destructive", onPress: () => void run(async () => {
      const answer = await api["channelWork.removeGoal"](channelId, goal.id, goal.updatedAt);
      if (isConflict(answer)) setError("Someone just changed this goal, so it was kept. Look at it again.");
    }) },
  ]);
  const submit = () => { if (editing?.text.trim()) void save(editing.id, editing.text.trim(), editing.base); };
  const addText = () => { if (text.trim()) void add(text.trim(), () => setText("")); };
  return (
    <Section title="Goals">
      {goals.length > 0 && (
        <Group inset={56}>
          {goals.map((goal) => (
            <View key={goal.id} style={{ flexDirection: "row", alignItems: "center", paddingLeft: space.xs, paddingRight: space.xs, minHeight: 60 }}>
              <Tap onPress={() => void check(goal)} disabled={!edit || busy} feel="select" sink={0.9} hitSlop={0} preserveOpacity
                accessibilityRole="checkbox" accessibilityState={{ checked: goal.done, disabled: !edit || busy }}
                accessibilityLabel={(goal.done ? "Reopen " : "Reached: ") + goal.text}
                style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
                <View style={{ width: 24, height: 24, borderRadius: 12, borderWidth: 2, alignItems: "center", justifyContent: "center",
                  borderColor: goal.done ? colors.success : colors.muted, backgroundColor: goal.done ? colors.success : "transparent" }}>
                  {goal.done && <Check size={14} color={colors.surface} strokeWidth={3} />}
                </View>
              </Tap>
              {editing?.id === goal.id ? (
                <>
                  <Field accessibilityLabel="Goal" autoFocus multiline maxLength={500} value={editing.text} onChangeText={(next) => setEditing({ ...editing, text: next })} containerStyle={{ flex: 1, paddingVertical: space.sm }} />
                  <IconButton icon={Check} label="Save goal" size={48} disabled={busy || !editing.text.trim()} onPress={submit} />
                  <IconButton icon={X} label="Cancel" size={48} onPress={() => setEditing(undefined)} />
                </>
              ) : (
                <>
                  <View style={{ flex: 1, minWidth: 0, paddingVertical: space.sm }}>
                    <T variant="callout" color={goal.done ? "muted" : "ink"} style={goal.done && { textDecorationLine: "line-through" }}>{goal.text}</T>
                    <T variant="footnote" color="muted">{byline(goal)}</T>
                  </View>
                  {edit && <IconButton icon={Pencil} label={"Edit " + goal.text} size={48} color={colors.muted} onPress={() => setEditing({ id: goal.id, text: goal.text, base: goal.updatedAt })} />}
                  {edit && <IconButton icon={Trash2} label={"Remove " + goal.text} size={48} color={colors.muted} disabled={busy} onPress={() => remove(goal)} />}
                </>
              )}
            </View>
          ))}
        </Group>
      )}
      {clash && <Clash theirs={clash.current ? clash.current.text : null} mine={clash.text} busy={busy} keep={() => setClash(undefined)}
        use={() => void (clash.current ? save(clash.id, clash.text, clash.current.updatedAt) : add(clash.text, () => setClash(undefined)))} />}
      {!goals.length && <Quiet>{"No goals yet." + (edit ? " Write down what this channel is for." : "")}</Quiet>}
      {edit && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Field accessibilityLabel="New goal" placeholder="Add a goal" maxLength={500} value={text} onChangeText={setText} returnKeyType="done" onSubmitEditing={addText} containerStyle={{ flex: 1 }} />
          <IconButton icon={Plus} label="Add goal" variant="soft" size={48} disabled={busy || !text.trim()} onPress={addText} />
        </View>
      )}
      <Wrong>{error}</Wrong>
    </Section>
  );
}

/** The Brief every bot in the channel reads. `shared` is false on a computer from before channels held shared work. */
export function ChannelBrief({ project, line, shared }: { project: Project; line?: string; shared: boolean }) {
  const brief = project.brief;
  const [editing, setEditing] = useState<{ text: string; base: number | null }>();
  const [clash, setClash] = useState<{ text: string; updatedAt: number } | null>();
  const { busy, error, run } = useRun();
  useDraftExit(!!editing && (editing.text !== (brief?.text ?? "") || clash !== undefined));
  const close = () => { setEditing(undefined); setClash(undefined); };
  const save = (text: string, base: number | null) => run(async () => {
    const answer = shared ? await api["channelWork.saveBrief"](project.id, text, base) : await api.setProjectBrief(project.id, text);
    if (isConflict<{ text: string; updatedAt: number }>(answer)) setClash(answer.conflict.current);
    else close();
  });
  const start = () => setEditing({ text: brief?.text ?? "", base: brief?.updatedAt ?? null });
  return (
    <Section title="Brief" action={!editing && <IconButton icon={Pencil} label="Edit the brief" size={48} onPress={start} />}>
      {editing && clash !== undefined ? (
        <Clash theirs={clash?.text ?? null} mine={editing.text} busy={busy} keep={close} use={() => void save(editing.text, clash?.updatedAt ?? null)} />
      ) : editing ? (
        <>
          <Field area autoFocus accessibilityLabel="Brief" maxLength={20000} value={editing.text} onChangeText={(text) => setEditing({ ...editing, text })} containerStyle={{ minHeight: 220 }} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Button title="Cancel" variant="secondary" disabled={busy} onPress={close} />
            <Button title="Save" loading={busy} onPress={() => void save(editing.text, editing.base)} />
          </View>
        </>
      ) : brief?.text ? (
        <>
          <Markdown text={brief.text} />
          {!!line && <T variant="footnote" color="muted">{line}</T>}
        </>
      ) : <Quiet>What every bot here should know: decisions, conventions, where things are.</Quiet>}
      <Wrong>{error}</Wrong>
    </Section>
  );
}

const WHAT = { details: "the channel’s details", goal: "a goal", brief: "the brief" };
const short = (value: unknown, nameOf: (id: string) => string): string => {
  if (value === null || value === "") return "Nothing";
  if (typeof value === "string") return value.slice(0, 160);
  const v = value as { text?: string; done?: boolean; title?: string; purpose?: string; botIds?: string[]; leadId?: string };
  return [v.text, v.done && "Reached", v.title, v.purpose, v.botIds?.map(nameOf).join(", "), v.leadId && "Lead: " + nameOf(v.leadId)].filter(Boolean).join(" · ").slice(0, 160) || "Nothing";
};
const SHOWN = 8;

/** Earlier versions of the goals, the Brief and the details, each of which can be put back. */
export function ChannelHistory({ channelId, nameOf, stamp }: { channelId: string; nameOf: (id: string) => string; /** Changes when the channel does. */ stamp: string }) {
  const [entries, setEntries] = useState<ChannelChange[]>();
  const [limit, setLimit] = useState(SHOWN);
  const { busy, error, setError, run } = useRun();
  useEffect(() => {
    let live = true;
    api["channelWork.history"](channelId).then((list) => live && setEntries(list), (e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn't read the history."));
    return () => { live = false; };
  }, [channelId, stamp, setError]);
  const restore = (id: string) => run(async () => {
    const answer = await api["channelWork.restore"](channelId, id);
    const list = await api["channelWork.history"](channelId);
    setEntries(list);
    if (isConflict(answer)) setError("That can’t be put back as it was. Look at what is there now.");
  });
  return (
    <Section title="History">
      {entries?.length ? (
        <Group>
          {entries.slice(0, limit).map((entry) => {
            const what = by(entry.author) + " " + (entry.before === null || entry.before === "" ? "added" : entry.after === null ? "removed" : "changed") + " " + WHAT[entry.what];
            return (
              <View key={entry.id} style={{ paddingHorizontal: space.lg, paddingVertical: space.md, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180, gap: 2 }}>
                  <T variant="callout">{what}</T>
                  <T variant="footnote" color="muted">Before: {short(entry.before, nameOf)}</T>
                  <T variant="footnote" color="muted">{past(entry.at)}</T>
                </View>
                <Button title="Restore" variant="secondary" size="sm" accessibilityLabel={"Restore what was there before " + what} disabled={busy} onPress={() => void restore(entry.id)} />
              </View>
            );
          })}
        </Group>
      ) : entries ? <Quiet>Nothing has changed yet.</Quiet> : !error && <Skeleton rows={2} lines={2} />}
      {!!entries && entries.length > limit && <Button title="Show more" variant="ghost" onPress={() => setLimit(limit + 20)} />}
      <Wrong>{error}</Wrong>
    </Section>
  );
}

import { Check, ExternalLink, Link2, Pause, Pencil, Play, Plus, Square, Target, X } from "lucide-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, attempt } from "@/state/link";
import { Button, Field, FrostLayer, FullTextScale, IconButton, radius, space, T, Tap, useTheme } from "@/ui";
import { openLink } from "@/ui/LinkHold";
import { goalLinkLabel, goalLinkUrl, type ChatGoal, type ChatGoalChange, type ChatGoalDraft, type GoalAgent } from "../../../../desktop/src/shared/chatGoal";

const labels = { active: "Active", paused: "Paused", complete: "Completed" };
const blank = { title: "", description: "", links: [] };

export function goalColor(status: ChatGoal["status"], dark: boolean) {
  return status === "paused" ? (dark ? "#ffda32" : "#e1ad00") : status === "complete" ? (dark ? "#56da83" : "#088746") : (dark ? "#54a5ff" : "#0067ef");
}

function Mark({ status }: { status: ChatGoal["status"] }) {
  const { dark, colors } = useTheme();
  const color = goalColor(status, dark);
  const Badge = status === "paused" ? Pause : Check;
  return <View style={{ width: 26, height: 26 }}>
    <Target size={26} color={color} strokeWidth={2.2} />
    {status !== "active" && <View style={{ position: "absolute", bottom: -3, right: -4, borderRadius: 8, backgroundColor: colors.canvas }}>
      <Badge color={status === "paused" ? colors.ink : color} size={14} strokeWidth={3.2} />
    </View>}
  </View>;
}

export function ChatGoalTarget({ goal, onPress }: { goal: ChatGoal; onPress: () => void }) {
  return <Tap accessibilityRole="button" accessibilityLabel={`Goal: ${labels[goal.status]}`} onPress={onPress}
    style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Mark status={goal.status} /></Tap>;
}

type Draft = ChatGoalDraft & { expected?: string; action: "start" | "edit" };
type Props = { id: string; goal?: ChatGoal; agent?: GoalAgent; online: boolean; close: () => void };

export function ChatGoalSheet({ id, goal, online, close, agent }: Props) {
  const { colors } = useTheme();
  const safe = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const { height, width, fontScale } = useWindowDimensions();
  const keyboard = useKeyboardState(s => s.isVisible ? s.height : 0);
  const tight = height - keyboard - safe.top - safe.bottom < 310;
  const narrow = width - safe.left - safe.right < 365 || fontScale > 1.2;
  const [draft, setDraft] = useState<Draft | undefined>(() => goal ? undefined : { ...blank, action: "start" });
  const [link, setLink] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const stale = !!draft && draft.expected !== goal?.revision;
  const url = goalLinkUrl(link);
  const original = draft?.action === "edit" && goal ? goal : blank;
  const dirty = !!draft && (link.trim() || draft.title !== original.title || draft.description !== original.description || draft.links.join("\n") !== original.links.join("\n"));
  const dismiss = () => {
    if (pending.current) return;
    if (!dirty) return close();
    Alert.alert("Discard changes?", "Your edits won’t be saved.", [{ text: "Cancel", style: "cancel" }, { text: "Discard", style: "destructive", onPress: close }]);
  };
  const submit = async (change: ChatGoalChange) => {
    if (pending.current || !mounted.current || !online) return;
    pending.current = true;
    setSaving(true);
    const accepted = await attempt(api.changeChatGoal(id, change).then(() => true));
    pending.current = false;
    if (!mounted.current) return;
    setSaving(false);
    if (accepted) close();
  };
  const disabled = !online || saving;
  const foot = { flex: 1, minHeight: 44, paddingHorizontal: space.sm, alignSelf: "stretch" } as const;
  const active = goal?.status === "active";
  const done = goal?.status === "complete";
  const links = draft?.links ?? goal?.links ?? [];
  const add = url && !links.includes(url) ? url : null;
  const save = () => {
    if (!draft || stale || !draft.title.trim() || (link.trim() && !url)) return;
    void submit({ ...draft, title: draft.title.trim(), description: draft.description.trim(), links: add ? [...links, add] : links, ...(draft.action === "start" && agent && { agent }) });
  };
  const label = draft ? (draft.action === "start" ? "New goal" : "Edit goal") : goal ? labels[goal.status] : "Goal stopped";
  // The keyboard reduces the available height. Only the middle view yields space, never the actions.
  return <Modal visible transparent animationType={reduced ? "none" : "slide"} onRequestClose={dismiss}>
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, alignItems: "center", justifyContent: "flex-end", paddingTop: safe.top, backgroundColor: colors.scrim }}>
      <Tap onPress={dismiss} accessible={false} importantForAccessibility="no" style={StyleSheet.absoluteFill} />
      <View accessibilityViewIsModal onAccessibilityEscape={dismiss} style={{ width: "100%", maxWidth: 560, maxHeight: tight ? "100%" : "94%", flexShrink: 1, overflow: "hidden",
        paddingLeft: safe.left, paddingRight: safe.right, paddingBottom: keyboard ? 0 : Math.max(safe.bottom, space.sm), borderTopLeftRadius: 32, borderTopRightRadius: 32 }}>
        <FrostLayer />
        {!tight && <View style={{ width: 40, height: 5, marginTop: space.sm, alignSelf: "center", borderRadius: radius.pill, backgroundColor: colors.lineStrong }} />}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.xl, paddingRight: space.md, flexShrink: 0 }}>
          {goal && !draft ? <Mark status={goal.status} /> : <Target color={colors.ink} size={24} />}
          <T accessibilityRole="header" variant="headline" weight="700" style={{ flex: 1 }}>{label}</T>
          {goal && !draft && !done && <IconButton size={44} label="Edit goal" icon={Pencil} onPress={() => setDraft({ action: "edit", title: goal.title, description: goal.description, links: goal.links, expected: goal.revision })} />}
          <IconButton size={44} label="Close goal" icon={X} disabled={saving} onPress={dismiss} />
        </View>
        <ScrollView key={draft?.action ?? "goal"} style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets={false}
          contentContainerStyle={{ gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.md }}>
          <FullTextScale.Provider value>
            {draft ? <>
              <Field label="Title" value={draft.title} placeholder="What should the bot achieve?" editable={!saving} onChangeText={title => setDraft({ ...draft, title })} />
              <Field label="Description" area scrollEnabled={false} value={draft.description} placeholder="How will the bot know it’s done?" editable={!saving} onChangeText={description => setDraft({ ...draft, description })} />
              <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
                <Field label="Links" containerStyle={{ flex: 1 }} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder="PR, issue, repo or URL" value={link} onChangeText={setLink} editable={!saving} />
                <IconButton label="Add link" icon={Plus} size={44} variant="soft" disabled={!add || saving} onPress={() => { if (add) { setDraft({ ...draft, links: [...links, add] }); setLink(""); } }} />
              </View>
              {!!link.trim() && !url && <T color="danger" variant="footnote">Enter an http:// or https:// link without sign-in details.</T>}
            </> : goal && <>
              <T variant="title2" weight="700" selectable>{goal.title}</T>
              {!!goal.description && <T color="ink2" selectable>{goal.description}</T>}
            </>}
            {!!links.length && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {links.map(item => <View key={item} style={{ flexDirection: "row", maxWidth: "100%", alignItems: "center", borderRadius: radius.lg, backgroundColor: colors.sunken, paddingHorizontal: space.sm }}>
                <Tap accessibilityLabel={`Open ${item}`} accessibilityRole="link" onPress={() => { const safeLink = goalLinkUrl(item); if (safeLink) openLink(safeLink); }}
                  style={{ flexDirection: "row", minHeight: 44, alignItems: "center", flexShrink: 1, gap: space.xs, paddingHorizontal: space.xs }}>
                  <Link2 size={16} color={colors.ink} /><T variant="subhead" style={{ flexShrink: 1 }}>{goalLinkLabel(item)}</T><ExternalLink size={14} color={colors.ink2} />
                </Tap>
                {draft && <IconButton size={44} disabled={saving} icon={X} label={`Remove ${item}`} onPress={() => Alert.alert("Remove link?", item, [
                  { text: "Cancel", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => setDraft({ ...draft, links: links.filter(url => url !== item) }) },
                ])} />}
              </View>)}
            </View>}
            {!draft && !!goal?.reason && <T variant="callout" color="ink2" selectable>{goal.reason}</T>}
            {stale && <T color="danger">This goal changed. Reopen it to see the latest version.</T>}
            {!online && <T color="muted">Reconnect to change this goal.</T>}
          </FullTextScale.Provider>
        </ScrollView>
        <View style={{ flexShrink: 0, flexDirection: "row", paddingHorizontal: space.lg, paddingVertical: tight ? 0 : space.sm, gap: space.sm, borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth }}>
          {draft ? <Button style={foot} wrapLabel title={draft.action === "start" ? "Start goal" : "Save changes"} loading={saving}
            disabled={disabled || stale || !draft.title.trim() || (!!link.trim() && !url)} onPress={save} /> : <>
              {done || !goal ? <Button style={foot} wrapLabel title="New goal" icon={narrow ? undefined : Plus} disabled={disabled} onPress={() => setDraft({ ...blank, action: "start", expected: goal?.revision })} /> :
              <Button style={foot} wrapLabel icon={narrow ? undefined : active ? Pause : Play} title={active ? (narrow ? "Pause" : "Pause goal") : "Resume"}
                disabled={disabled} onPress={() => void submit({ action: active ? "pause" : "resume", expected: goal.revision })} />}
              {goal && <Button style={{ ...foot, flex: 0.67 }} wrapLabel title={done ? "Clear" : "Stop"} icon={narrow ? undefined : Square} variant="danger" disabled={disabled}
                onPress={() => Alert.alert(done ? "Clear completed goal?" : "Stop this goal?", done ? "This removes the goal from this chat." : "You won’t be able to resume it. Your chat will stay here.", [
                  { text: "Cancel", style: "cancel" }, { text: done ? "Clear goal" : "Stop goal", style: "destructive", onPress: () => void submit({ action: "stop", expected: goal.revision }) },
                ])} />}
            </>}
        </View>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}

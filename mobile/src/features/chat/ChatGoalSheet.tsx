import { BookMarked, Check, ChevronLeft, CircleDot, ExternalLink, GitPullRequest, Link2, Pause, Pencil, Play, Plus, Square, Target, X } from "lucide-react-native";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Alert, Keyboard, KeyboardAvoidingView, Modal, Platform, ScrollView, type ScrollViewInstance, StyleSheet, type TextInputInstance, useWindowDimensions, View } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WindowRegion } from "@/ui/windowRegion";
import { api, attempt } from "@/state/link";
import { Button, Field, FrostLayer, FullTextScale, IconButton, radius, space, T, Tap, useTheme } from "@/ui";
import { openLink } from "@/ui/LinkHold";
import { goalLink, goalLinkUrl, type ChatGoal, type ChatGoalChange, type ChatGoalDraft, type GoalAgent } from "../../../../desktop/src/shared/chatGoal";

const labels = { active: "Active", paused: "Paused", complete: "Completed" };
const blank = { title: "", description: "", links: [] };
const linkIcons = { pr: GitPullRequest, issue: CircleDot, repo: BookMarked, web: Link2 };

export function goalColor(status: ChatGoal["status"], dark: boolean) {
  return status === "paused" ? (dark ? "#ffda32" : "#a17000") : status === "complete" ? (dark ? "#56da83" : "#088746") : (dark ? "#54a5ff" : "#0067ef");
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
  return <Tap accessibilityRole="button" accessibilityLabel={`Goal: ${labels[goal.status]}`} onPress={onPress} hitSlop={0}
    style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Mark status={goal.status} /></Tap>;
}

type Draft = ChatGoalDraft & (
  | { action: "start"; expected?: string }
  | { action: "edit"; expected: string; original: ChatGoalDraft }
);
type Props = { id: string; goal?: ChatGoal; agent?: GoalAgent; online: boolean; close: () => void };

function useSheetKeyboardHeight() {
  const [height, setHeight] = useState(() => KeyboardController.isVisible() ? KeyboardController.state().height : 0);
  useLayoutEffect(() => {
    // After rotation Android can send the new height only in didShow. useKeyboardState misses it.
    const show = ({ height }: { height: number }) => setHeight(height);
    const will = KeyboardEvents.addListener("keyboardWillShow", show);
    const did = KeyboardEvents.addListener("keyboardDidShow", show);
    const hide = KeyboardEvents.addListener("keyboardDidHide", () => setHeight(0));
    return () => { will.remove(); did.remove(); hide.remove(); };
  }, []);
  return height;
}

export function ChatGoalSheet({ id, goal, online, close, agent }: Props) {
  const { colors } = useTheme();
  const regular = useSafeAreaInsets();
  const { viewport: display, ...region } = useContext(WindowRegion);
  const safe = display?.insets ?? regular;
  const reduced = useReducedMotion();
  const window = useWindowDimensions();
  const { fontScale } = window;
  const { height, width: windowWidth } = display ?? window;
  const width = windowWidth - (region.marginRight ?? 0);
  const keyboard = useSheetKeyboardHeight();
  const room = height - safe.top - Math.max(keyboard, region.marginBottom ?? safe.bottom);
  const tight = room < 310;
  const narrow = width - safe.left - safe.right < 365 || fontScale > 1.2;
  const [draft, setDraft] = useState<Draft | undefined>(() => goal ? undefined : { ...blank, action: "start" });
  // A landscape keyboard can leave less room than two 44-point rows and one field.
  const singleBar = !!draft && keyboard > 0 && room < 160;
  const fieldRoom = Math.max(36, Math.min(160, room - (singleBar ? 44 : 88) - StyleSheet.hairlineWidth));
  const fieldStyle = fieldRoom < 64 ? { minHeight: Math.min(44, fieldRoom), paddingVertical: 2 } : undefined;
  const [link, setLink] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const scroll = useRef<ScrollViewInstance>(null);
  const titleInput = useRef<TextInputInstance>(null);
  const descriptionInput = useRef<TextInputInstance>(null);
  const linkInput = useRef<TextInputInstance>(null);
  const viewport = useRef(0);
  const offset = useRef(0);
  const revealFocus = () => {
    const field = [titleInput, descriptionInput, linkInput].find(ref => ref.current?.isFocused())?.current;
    const view = scroll.current;
    const content = view?.getInnerViewRef();
    if (!view || !field || !content || !viewport.current) return;
    field.measureLayout(content, (_x, y, _width, height) => {
      if (view !== scroll.current || !field.isFocused()) return;
      const pad = Math.min(space.sm, Math.max(0, (viewport.current - height) / 2));
      const start = Math.max(0, y - pad);
      const end = y + height + pad - viewport.current;
      const next = Math.min(start, Math.max(offset.current, end));
      if (next !== offset.current) view.scrollTo({ y: next, animated: false });
    });
  };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const stale = !!draft && draft.expected !== goal?.revision;
  const url = goalLinkUrl(link);
  const original = draft?.action === "edit" ? draft.original : blank;
  const dirty = !!draft && (link.trim() || draft.title !== original.title || draft.description !== original.description || draft.links.join("\n") !== original.links.join("\n"));
  const leave = (action: () => void) => {
    if (pending.current) return;
    if (!dirty) return action();
    Alert.alert("Discard changes?", "Your edits won’t be saved.", [{ text: "Cancel", style: "cancel" }, { text: "Discard", style: "destructive", onPress: action }]);
  };
  const dismiss = () => leave(close);
  const back = () => leave(() => { Keyboard.dismiss(); offset.current = 0; setLink(""); setDraft(undefined); });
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
    const { action, expected, title, description } = draft;
    void submit({ action, expected, title: title.trim(), description: description.trim(), links: add ? [...links, add] : links, ...(action === "start" && agent && { agent }) });
  };
  const label = draft ? (draft.action === "start" ? "New goal" : "Edit goal") : goal ? labels[goal.status] : "Goal stopped";
  const canGoBack = !!draft && !!goal;
  const heading = <>
    {canGoBack ? <IconButton size={44} label="Back to goal" icon={ChevronLeft} disabled={saving} onPress={back} /> :
      goal ? <Mark status={goal.status} /> : <Target color={colors.ink} size={24} />}
    {(!singleBar || width - safe.left - safe.right >= 440) && <T accessibilityRole="header" variant="headline" weight="700" style={{ flex: 1 }}>{label}</T>}
  </>;
  const closeButton = <IconButton size={44} label="Close goal" icon={X} disabled={saving} onPress={dismiss} />;
  // Keyboard Controller sets Android modal windows to ADJUST_NOTHING. Reserve the IME once, outside the entire sheet.
  return <Modal visible transparent supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}
    animationType={reduced ? "none" : "slide"} onRequestClose={canGoBack ? back : dismiss}>
    <Tap onPress={dismiss} accessible={false} importantForAccessibility="no" sink={1} hitSlop={0} feel="none"
      style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
    <KeyboardAvoidingView pointerEvents="box-none" behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, ...region, alignItems: "center", justifyContent: "flex-end", paddingTop: safe.top, paddingLeft: safe.left, paddingRight: safe.right, paddingBottom: Platform.OS === "android" ? keyboard : 0 }}>
      <View accessibilityViewIsModal onAccessibilityEscape={dismiss} style={{ width: "100%", maxWidth: 560, maxHeight: tight ? "100%" : "94%", flexShrink: 1, overflow: "hidden",
        paddingBottom: keyboard || region.marginBottom ? 0 : Math.max(safe.bottom, space.sm), borderTopLeftRadius: 32, borderTopRightRadius: 32 }}>
        <FrostLayer />
        {!tight && <View style={{ width: 40, height: 5, marginTop: space.sm, alignSelf: "center", borderRadius: radius.pill, backgroundColor: colors.lineStrong }} />}
        {!singleBar && <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: canGoBack ? space.sm : space.xl, paddingRight: space.md, flexShrink: 0 }}>
          {heading}
          {goal && !draft && !done && <IconButton size={44} label="Edit goal" icon={Pencil} onPress={() => {
            const original = { title: goal.title, description: goal.description, links: goal.links };
            setDraft({ action: "edit", expected: goal.revision, original, ...original });
          }} />}
          {closeButton}
        </View>}
        <ScrollView ref={scroll} key={draft?.action ?? "goal"} style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets={false}
          onLayout={draft ? event => { viewport.current = event.nativeEvent.layout.height; if (keyboard) revealFocus(); } : undefined}
          onScroll={draft ? event => { offset.current = event.nativeEvent.contentOffset.y; } : undefined}
          contentContainerStyle={{ gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.md }}>
          <FullTextScale.Provider value>
            {draft ? <>
              <Field label="Title" disableFullscreenUI style={fieldStyle} inputRef={titleInput} onFocus={revealFocus} value={draft.title} placeholder="What should the bot achieve?" editable={!saving} onChangeText={title => setDraft({ ...draft, title })} />
              <Field label="Description" area disableFullscreenUI inputRef={descriptionInput} onFocus={revealFocus} scrollEnabled={!!keyboard}
                style={keyboard ? { minHeight: Math.min(120, fieldRoom), maxHeight: fieldRoom, ...fieldStyle } : undefined}
                value={draft.description} placeholder="How will the bot know it’s done?" editable={!saving} onChangeText={description => setDraft({ ...draft, description })} />
              <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
                <Field label="Links" disableFullscreenUI style={fieldStyle} inputRef={linkInput} onFocus={revealFocus} containerStyle={{ flex: 1 }} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder="PR, issue, repo or URL" value={link} onChangeText={setLink} editable={!saving} />
                <IconButton label="Add link" icon={Plus} size={44} variant="soft" disabled={!add || saving} onPress={() => { if (add) { setDraft({ ...draft, links: [...links, add] }); setLink(""); } }} />
              </View>
              {!!link.trim() && !url && <T color="danger" variant="footnote">Enter an http:// or https:// link without sign-in details.</T>}
            </> : goal && <>
              <T variant="title2" weight="700" selectable>{goal.title}</T>
              {!!goal.description && <T color="ink2" selectable>{goal.description}</T>}
            </>}
            {!!links.length && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {links.map(item => {
                const { href, kind, label } = goalLink(item);
                const Icon = linkIcons[kind];
                return <View key={item} style={{ flexDirection: "row", maxWidth: "100%", alignItems: "center", borderRadius: radius.lg, backgroundColor: colors.sunken, paddingHorizontal: space.sm }}>
                  <Tap accessibilityLabel={href ? `Open ${item}` : label} accessibilityRole="link" disabled={!href} onPress={() => { if (href) openLink(href); }}
                    style={{ flexDirection: "row", minHeight: 44, alignItems: "center", flexShrink: 1, gap: space.xs, paddingHorizontal: space.xs }}>
                    <Icon size={16} color={colors.ink} /><T variant="subhead" style={{ flexShrink: 1 }}>{label}</T><ExternalLink size={14} color={colors.ink2} />
                  </Tap>
                  {draft && <IconButton size={44} disabled={saving} icon={X} label={`Remove ${item}`} onPress={() => Alert.alert("Remove link?", item, [
                    { text: "Cancel", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => setDraft({ ...draft, links: links.filter(url => url !== item) }) },
                  ])} />}
                </View>;
              })}
            </View>}
            {!draft && !!goal?.reason && <T variant="callout" color="ink2" selectable>{goal.reason}</T>}
            {stale && <T color="danger">This goal changed. Reopen it to see the latest version.</T>}
            {!online && <T color="muted">Reconnect to change this goal.</T>}
          </FullTextScale.Provider>
        </ScrollView>
        <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, paddingVertical: tight ? 0 : space.sm, gap: space.sm, borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth }}>
          {singleBar && heading}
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
          {singleBar && closeButton}
        </View>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}

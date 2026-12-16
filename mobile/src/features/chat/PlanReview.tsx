import { CalendarCheck, CalendarClock, CheckCircle2, ChevronRight, Download, X } from "lucide-react-native";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Modal, ScrollView, type ScrollViewInstance, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { shareFile } from "@/state/files";
import { chatA2uiAction } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Button, IconButton, InlineCard, radius, space, T, Tap, useTheme } from "@/ui";
import { planAction, type AcceptedPlan, type PlanDocument, type PlanReview as Review } from "../../../../desktop/src/shared/chatPlan";
import { pdfFileSlug } from "../../../../desktop/src/shared/messageExport";
import Document, { type DocumentHandle } from "./PlanDocument.dom";
import { goalColor } from "./ChatGoalSheet";

type Target = Pick<AcceptedPlan, "surfaceId" | "revision"> & { section?: number };
type Controls = { open: (target: Target) => void; available: number; online: boolean };
const Reader = createContext<Controls | null>(null);
const status = { active: "Working from this plan", paused: "Work paused", done: "Work completed", revising: "Revising plan", superseded: "Earlier draft", draft: "Draft" };
const explain = (e: unknown) => e instanceof Error ? e.message : "The plan could not be updated.";

export function PlanReaderHost({ children, chatId, scope, owner, online, available }: {
  children: ReactNode; chatId: string; scope: string; owner: boolean; online: boolean; available: number;
}) {
  const [target, setTarget] = useState<Target & { scope: string }>();
  const open = useCallback((value: Target) => setTarget({ ...value, scope }), [scope]);
  const controls = useMemo(() => owner ? { open, online, available } : null, [owner, open, online, available]);
  useLayoutEffect(() => { setTarget(undefined); }, [scope, owner]);
  return <Reader.Provider value={controls}>
    {children}
    {owner && target?.scope === scope && <PlanReader chatId={chatId} target={target} online={online} close={() => setTarget(undefined)} />}
  </Reader.Provider>;
}

export function PlanButton({ plan, top }: { plan: AcceptedPlan; top: number }) {
  const reader = useContext(Reader);
  const { dark } = useTheme();
  if (!reader) return null;
  const color = goalColor(plan.status === "done" ? "complete" : plan.status, dark);
  return <View style={{ position: "absolute", top, right: space.sm, zIndex: 2 }}>
    <IconButton variant="glass" size={44} icon={plan.status === "paused" ? CalendarClock : CalendarCheck} color={color}
      disabled={!reader.online} label={`Read accepted plan. ${status[plan.status]}`} onPress={() => reader.open(plan)} />
  </View>;
}

export function PlanReview({ chatId, surfaceId, plan }: { chatId: string; surfaceId: string; plan: Review }) {
  const { colors, type } = useTheme();
  const reader = useContext(Reader);
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const body = useRef<ScrollViewInstance>(null);
  const pending = useRef(false);
  const alive = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  if (!reader) return null;
  const { revision, sections } = plan;
  const draft = plan.status === "draft";
  const accepted = !["draft", "revising", "superseded"].includes(plan.status);
  const read = (section?: number) => reader.open({ surfaceId, revision, section });
  const decide = async (action: "change" | "accept") => {
    if (!reader.online || !useApp.getState().synced || pending.current || (action === "change" && !feedback.trim())) return;
    pending.current = true;
    setBusy(true);
    try {
      const result = await chatA2uiAction(chatId, planAction(surfaceId, revision, action, feedback.trim()));
      if (!alive.current) return;
      if (result?.route !== "plan") throw new Error("The computer did not confirm the plan decision.");
      setChanging(false);
      setFeedback("");
    } catch (e) {
      if (alive.current) showToast(explain(e), "error");
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const action = (label: string, run: () => void, primary = false, disabled = false) => (
    <Tap onPress={run} accessibilityLabel={label} disabled={busy || disabled} style={{ flex: label === "Read Plan" ? 1.25 : 1, minHeight: 44, paddingVertical: space.sm, paddingHorizontal: space.xs, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: primary ? colors.primary : colors.canvas }}>
      <T variant="subhead" weight="600" center color={primary ? "onPrimary" : "ink"}>{label}</T>
    </Tap>
  );
  return <InlineCard>
    <ScrollView ref={body} nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ maxHeight: Math.max(92, Math.min(340, reader.available - 144)), flexGrow: 0 }}
      onContentSizeChange={() => { if (changing) body.current?.scrollToEnd({ animated: false }); }}
      onLayout={() => { if (changing) body.current?.scrollToEnd({ animated: false }); }} contentContainerStyle={{ gap: space.xs }}>
      <View style={styles.row}>
        {accepted && <CheckCircle2 color={colors.ink} size={20} />}
        <T variant="title3" style={styles.fill}>{accepted ? "Plan accepted" : plan.title}</T>
      </View>
      <T variant="footnote" color="muted">{accepted ? `${plan.title} · ${status[plan.status]}` : `${status[plan.status]} ${revision}`}{draft && !!sections.length && ` · ${sections.length} ${sections.length === 1 ? "section" : "sections"}`}</T>
      {draft && sections.map((name, i) => <Tap key={i} onPress={() => read(i)} disabled={!reader.online} accessibilityLabel={`Read ${name}`} style={[styles.row, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line }]}>
        <T variant="caption" color="muted">{String(i + 1).padStart(2, "0")}</T>
        <T style={styles.fill}>{name}</T><ChevronRight size={16} color={colors.muted} />
      </Tap>)}
      {draft && changing && <View style={{ gap: space.sm, paddingVertical: space.sm }}>
        <T variant="subhead" weight="600">Additional context</T>
        <TextInput accessibilityLabel="Additional context" autoFocus multiline editable={!busy} maxLength={4000} value={feedback} onChangeText={setFeedback}
          placeholder="What should change?" placeholderTextColor={colors.muted} textAlignVertical="top"
          style={[type.body, { color: colors.ink, backgroundColor: colors.canvas, borderRadius: radius.md, padding: space.md, minHeight: 80, maxHeight: 148 }]} />
      </View>}
    </ScrollView>
    <View style={[styles.row, { flexShrink: 0 }]}>
      {action("Read Plan", () => read(), draft && !changing, !reader.online)}
      {draft && (changing ? <>
        {action("Cancel", () => setChanging(false))}
        {action("Submit", () => void decide("change"), true, !reader.online || !feedback.trim())}
      </> : <>
        {action("Accept", () => void decide("accept"), false, !reader.online)}
        {action("Change", () => setChanging(true), false, !reader.online)}
      </>)}
    </View>
  </InlineCard>;
}

function PlanReader({ chatId, target, online, close }: { chatId: string; target: Target; online: boolean; close: () => void }) {
  const { colors, dark, type } = useTheme();
  const safe = useSafeAreaInsets();
  const [doc, setDoc] = useState<PlanDocument>();
  const [error, fail] = useState("");
  const [editing, edit] = useState(false);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const handle = useRef<DocumentHandle>(null);
  const active = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    let current = true;
    void chatA2uiAction(chatId, planAction(target.surfaceId, target.revision, "read")).then(result => {
      if (!current) return;
      if (!result?.planDocument) throw new Error("This computer did not return the plan.");
      setDoc(result.planDocument);
    }).catch(e => { if (current) fail(explain(e)); });
    return () => { active.current = current = false; };
  }, [chatId, target]);
  async function perform(action: string, markdown: string, dirty: boolean) {
    if (!doc || pending.current || !active.current) return;
    if (action === "close") {
      if (!dirty) close();
      else Alert.alert("Discard your changes?", "The saved plan will stay as it is.", [
        { text: "Keep editing", style: "cancel" }, { text: "Discard", style: "destructive", onPress: () => { if (active.current) close(); } },
      ]);
      return;
    }
    try {
      if (action === "download") {
        await shareFile({ name: pdfFileSlug(/^# (.+)$/m.exec(markdown)?.[1] || "plan", "plan") + ".md", text: markdown });
        return;
      }
      if (action !== "save" || !editing) return;
      if (!dirty) { edit(false); return; }
      if (!markdown.trim()) throw new Error("The plan needs some text.");
      if (!online || !useApp.getState().synced) throw new Error("Reconnect to save this plan.");
      pending.current = true;
      setSaving(true);
      fail("");
      const result = await chatA2uiAction(chatId, planAction(target.surfaceId, doc.revision, "save", markdown));
      if (!active.current) return;
      if (!result?.planDocument) throw new Error("The computer did not confirm the save.");
      setDoc(result.planDocument);
      edit(false);
    } catch (e) {
      if (active.current) fail(explain(e));
    } finally {
      if (action === "save") {
        pending.current = false;
        if (active.current) setSaving(false);
      }
    }
  }
  const leave = () => { if (!saving) { if (editing && ready) handle.current?.close(); else close(); } };
  return <Modal visible animationType="none" onRequestClose={leave} presentationStyle="fullScreen">
    <View accessibilityViewIsModal onAccessibilityEscape={leave} style={[styles.fill, { backgroundColor: colors.canvas, paddingTop: safe.top, paddingBottom: safe.bottom, paddingHorizontal: Math.max(safe.left, safe.right) }]}>
      <View style={[styles.row, { paddingHorizontal: space.md, paddingVertical: space.xs }]}>
        <IconButton icon={X} variant="soft" label="Close plan" onPress={leave} disabled={saving} />
        <View style={styles.fill}><T variant="headline">Plan</T>{doc && <T color="muted" variant="caption">{editing ? "Editing" : `${doc.accepted ? "Accepted" : "Draft"} ${doc.revision}`}</T>}</View>
        <IconButton icon={Download} label="Download Markdown" disabled={!ready || saving} onPress={() => handle.current?.download()} />
        <Button title={editing ? (doc?.accepted ? "Save draft" : "Save") : "Edit"} disabled={!ready || saving || (editing && !online)} onPress={() => editing ? handle.current?.save() : edit(true)} />
      </View>
      {!!error && <T accessibilityRole="alert" color="danger" style={{ padding: space.md }}>{error}</T>}
      {!ready && !error && <T color="muted" style={{ padding: space.md }}>Opening plan…</T>}
      {doc && <Document ref={handle} markdown={doc.markdown} editing={editing} saving={saving} section={target.section ?? -1} dark={dark} fontSize={type.body.fontSize}
        onReady={async () => { if (active.current) setReady(true); }} onRequest={perform} onError={async message => { if (active.current) fail(message); }}
        dom={{ useExpoDOMWebView: false, style: { flex: 1, backgroundColor: colors.canvas }, originWhitelist: ["*"], allowFileAccessFromFileURLs: false,
          allowUniversalAccessFromFileURLs: false, setSupportMultipleWindows: false, javaScriptCanOpenWindowsAutomatically: false, dataDetectorTypes: "none",
          onShouldStartLoadWithRequest: request => request.url === "about:blank" || request.url.startsWith("file://") || (__DEV__ && request.url.startsWith("http://")),
          onError: () => fail("Could not open the plan reader.") }} />}
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  fill: { flex: 1, minWidth: 0 },
});

import { CalendarCheck, CalendarClock, CheckCircle2, ChevronRight, Download, X } from "lucide-react-native";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Alert, Modal, ScrollView, type ScrollViewInstance, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { shareFile } from "@/state/files";
import { chatPlanAction } from "@/state/link";
import { planDraft } from "@/state/planDrafts";
import { showToast, useApp } from "@/state/store";
import { Button, IconButton, InlineCard, radius, space, T, Tap, useTheme } from "@/ui";
import { planAction, type AcceptedPlan, type PlanDocument, type PlanReview as Review } from "../../../../desktop/src/shared/chatPlan";
import { pdfFileSlug } from "../../../../desktop/src/shared/messageExport";
import Document, { type DocumentHandle } from "./PlanDocument.dom";
import { goalColor } from "./ChatGoalSheet";

type Target = Pick<AcceptedPlan, "surfaceId" | "revision"> & { section?: number };
type Controls = { open: (target: Target) => void; available: number; online: boolean; scope: string; serverId: string; reveal: (top: number, bottom: number) => void };
const Reader = createContext<Controls | null>(null);
const status = { active: "Working from this plan", paused: "Work paused", done: "Work completed", revising: "Revising plan", superseded: "Earlier draft", draft: "Draft" };
const explain = (e: unknown) => e instanceof Error ? e.message : "The plan could not be updated.";

export function PlanReaderHost({ children, chatId, scope, owner, online, available, serverId, reveal }: {
  children: ReactNode; chatId: string; scope: string; owner: boolean; online: boolean; available: number; serverId?: string; reveal: Controls["reveal"];
}) {
  const [target, setTarget] = useState<Target & { scope: string }>();
  const open = useCallback((value: Target) => setTarget({ ...value, scope }), [scope]);
  const controls = useMemo(() => owner && serverId ? { open, online, available, serverId, scope, reveal } : null, [owner, open, online, available, serverId, scope, reveal]);
  useLayoutEffect(() => { setTarget(undefined); }, [scope, owner]);
  return <Reader.Provider value={controls}>
    {children}
    {controls && target?.scope === scope && <PlanReader chatId={chatId} target={target} reader={controls} close={() => setTarget(undefined)} />}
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

type CardProps = { chatId: string; surfaceId: string; plan: Review };

export function PlanReview(props: CardProps) {
  const reader = useContext(Reader);
  return reader && <PlanBody key={`${reader.scope}:${props.surfaceId}:${props.plan.revision}`} {...props} reader={reader} />;
}

function PlanBody({ chatId, surfaceId, plan, reader }: CardProps & { reader: Controls }) {
  const { colors, type } = useTheme();
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const local = useMemo(() => planDraft(reader.serverId, reader.scope, surfaceId, plan.revision, "feedback"), [reader.serverId, reader.scope, surfaceId, plan.revision]);
  const footer = useRef<ComponentRef<typeof View>>(null);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const [busy, setBusy] = useState(false);
  const body = useRef<ScrollViewInstance>(null);
  const pending = useRef(false);
  const alive = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const { revision, sections } = plan;
  const draft = plan.status === "draft";
  useLayoutEffect(() => {
    if (!changing || !draft || !field.current) return;
    const frame = requestAnimationFrame(() => {
      if (!field.current?.isFocused()) return;
      body.current?.scrollToEnd({ animated: false });
      field.current.measureInWindow((_, top, __, fieldHeight) => {
        if (!fieldHeight) return;
        footer.current?.measureInWindow((_, y, __, height) => {
          if (alive.current && height && field.current?.isFocused()) reader.reveal(top, y + height + space.md);
        });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [changing, draft, reader.available, reader.reveal]);
  function writeFeedback(value: string) {
    try { local.write(value || undefined); } catch (e) { showToast(explain(e), "error"); }
  }
  const unsaved = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!changing || unsaved.current == null) return;
    const timer = setTimeout(() => {
      if (unsaved.current !== undefined) writeFeedback(unsaved.current);
      unsaved.current = undefined;
    }, 300);
    return () => clearTimeout(timer);
  }, [changing, feedback, local]);
  useLayoutEffect(() => () => { if (unsaved.current != null) writeFeedback(unsaved.current); }, [local]);
  const accepted = !["draft", "revising", "superseded"].includes(plan.status);
  const read = (section?: number) => reader.open({ surfaceId, revision, section });
  const decide = async (action: "change" | "accept") => {
    if (!reader.online || !useApp.getState().synced || pending.current || (action === "change" && !feedback.trim())) return;
    pending.current = true;
    setBusy(true);
    try {
      const result = await chatPlanAction(reader.serverId, chatId, planAction(surfaceId, revision, action, feedback.trim()));
      if (result?.route !== "plan") throw new Error("The computer did not confirm the plan decision.");
      unsaved.current = undefined;
      writeFeedback("");
      if (!alive.current) return;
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
        <TextInput ref={field} accessibilityLabel="Additional context" autoFocus multiline editable={!busy} maxLength={4000} value={feedback} onChangeText={text => { unsaved.current = text; setFeedback(text); }}
          placeholder="What should change?" placeholderTextColor={colors.muted} textAlignVertical="top"
          style={[type.body, { color: colors.ink, backgroundColor: colors.canvas, borderRadius: radius.md, padding: space.md, minHeight: 80, maxHeight: 148 }]} />
      </View>}
    </ScrollView>
    <View ref={footer} collapsable={false} style={[styles.row, { flexShrink: 0 }]}>
      {action("Read Plan", () => read(), draft && !changing, !reader.online)}
      {draft && (changing ? <>
        {action("Cancel", () => { writeFeedback(feedback); unsaved.current = undefined; setChanging(false); })}
        {action("Submit", () => void decide("change"), true, !reader.online || !feedback.trim())}
      </> : <>
        {action("Accept", () => void decide("accept"), false, !reader.online)}
        {action("Change", () => {
          try { setFeedback(local.read() ?? feedback); } catch (e) { showToast(explain(e), "error"); }
          setChanging(true);
        }, false, !reader.online)}
      </>)}
    </View>
  </InlineCard>;
}

function PlanReader({ chatId, target, reader, close }: { chatId: string; target: Target; reader: Controls; close: () => void }) {
  const { online, serverId, scope } = reader;
  const { colors, dark, type } = useTheme();
  const safe = useSafeAreaInsets();
  const [doc, setDoc] = useState<PlanDocument & { surfaceId: string; recovery?: string }>();
  const [error, fail] = useState("");
  const [editing, edit] = useState(false);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const handle = useRef<DocumentHandle>(null);
  const active = useRef(false);
  const pending = useRef(false);
  const local = useMemo(() => planDraft(serverId, scope, doc?.surfaceId ?? target.surfaceId, doc?.revision ?? target.revision, "edit"),
    [serverId, scope, doc?.surfaceId, doc?.revision, target]);
  const unsaved = useRef<string | null | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (unsaved.current === undefined) return;
    try { local.write(unsaved.current ?? undefined); unsaved.current = undefined; }
    catch (e) { showToast(explain(e), "error"); }
  }, [local]);
  useLayoutEffect(() => flush, [flush]);
  useLayoutEffect(() => {
    active.current = true;
    let current = true;
    void chatPlanAction(serverId, chatId, planAction(target.surfaceId, target.revision, "read")).then(result => {
      if (!current) return;
      if (!result?.planDocument) throw new Error("This computer did not return the plan.");
      let recovery: string | undefined;
      try { recovery = planDraft(serverId, scope, target.surfaceId, target.revision, "edit").read(); }
      catch (e) { fail(explain(e)); }
      setDoc({ ...result.planDocument, surfaceId: target.surfaceId, recovery });
      edit(recovery !== undefined && result.planDocument.editable !== false);
    }).catch(e => { if (current) fail(explain(e)); });
    return () => { active.current = current = false; };
  }, [chatId, target, serverId, scope]);
  function discard() {
    unsaved.current = null;
    flush();
  }
  async function perform(action: string, markdown: string, dirty: boolean) {
    if (!doc || pending.current || !active.current) return;
    if (action === "close") {
      if (!dirty) close();
      else Alert.alert("Discard your changes?", "The saved plan will stay as it is.", [
        { text: "Keep editing", style: "cancel" }, { text: "Discard", style: "destructive", onPress: () => { if (active.current) { discard(); close(); } } },
      ]);
      return;
    }
    try {
      if (action === "download") {
        await shareFile({ name: pdfFileSlug(/^# (.+)$/m.exec(markdown)?.[1] || "plan", "plan") + ".md", text: markdown });
        return;
      }
      if (action !== "save" || !editing || doc.editable === false) return;
      if (!dirty) { edit(false); return; }
      if (!markdown.trim()) throw new Error("The plan needs some text.");
      if (!online || !useApp.getState().synced) throw new Error("Reconnect to save this plan.");
      pending.current = true;
      setSaving(true);
      fail("");
      const result = await chatPlanAction(serverId, chatId, planAction(doc.surfaceId, doc.revision, "save", markdown));
      if (!result?.planDocument) throw new Error("The computer did not confirm the save.");
      discard();
      if (!active.current) return;
      setDoc({ ...result.planDocument, surfaceId: result.surface.surfaceId });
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
  const leave = () => { if (!pending.current) { if (editing && ready && handle.current) handle.current.close(); else close(); } };
  function readerFailed(message: string) {
    if (!active.current) return;
    setReady(false);
    fail(message);
    flush();
  }
  return <Modal visible animationType="none" onRequestClose={leave} presentationStyle="fullScreen">
    <View accessibilityViewIsModal onAccessibilityEscape={leave} style={[styles.fill, { backgroundColor: colors.canvas, paddingTop: safe.top, paddingBottom: safe.bottom, paddingHorizontal: Math.max(safe.left, safe.right) }]}>
      <View style={[styles.row, { paddingHorizontal: space.md, paddingVertical: space.xs }]}>
        <IconButton icon={X} variant="soft" label="Close plan" onPress={leave} disabled={saving} />
        <View style={styles.fill}><T variant="headline">Plan</T>{doc && <T color="muted" variant="caption">{editing ? "Editing" : `${doc.accepted ? "Accepted" : "Draft"} ${doc.revision}`}</T>}</View>
        <IconButton icon={Download} label="Download Markdown" disabled={!ready || saving} onPress={() => handle.current?.download()} />
        <Button title={editing ? (doc?.accepted ? "Save draft" : "Save") : "Edit"} disabled={!ready || saving || doc?.editable === false || (editing && !online)} onPress={() => editing ? handle.current?.save() : edit(true)} />
      </View>
      {!!error && <T accessibilityRole="alert" color="danger" style={{ padding: space.md }}>{error}</T>}
      {!ready && !error && <T color="muted" style={{ padding: space.md }}>Opening plan…</T>}
      {doc && <Document ref={handle} markdown={doc.markdown} recovery={editing ? doc.recovery : undefined} editing={editing} saving={saving} section={target.section ?? -1} dark={dark} fontSize={type.body.fontSize}
        onDraft={async text => {
          if (!active.current || !editing || pending.current) return;
          unsaved.current = text;
          clearTimeout(timer.current);
          timer.current = setTimeout(flush, 350);
        }} onReady={async () => { if (active.current) setReady(true); }} onRequest={perform} onError={async message => readerFailed(message)}
        dom={{ useExpoDOMWebView: false, style: { flex: 1, backgroundColor: colors.canvas }, originWhitelist: ["*"], allowFileAccessFromFileURLs: false,
          allowUniversalAccessFromFileURLs: false, setSupportMultipleWindows: false, javaScriptCanOpenWindowsAutomatically: false, dataDetectorTypes: "none",
          onShouldStartLoadWithRequest: request => request.url === "about:blank" || request.url.startsWith("file://") || (__DEV__ && request.url.startsWith("http://")),
          onContentProcessDidTerminate: () => readerFailed("Reopen the plan reader."), onRenderProcessGone: () => readerFailed("Reopen the plan reader."),
          onError: () => readerFailed("Could not open the plan reader.") }} />}
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  fill: { flex: 1, minWidth: 0 },
});

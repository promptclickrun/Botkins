import { randomUUID } from "expo-crypto";
import { CheckCircle2, Circle, LockKeyhole, Users, ListChecks } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { settingsOnline, settingsTarget } from "@/features/settings/SettingsGate";
import { useHostView } from "@/features/settings/useFleet";
import type { InboxTodo, InboxTodoRequest, InboxTodoView } from "@/link/types";
import { callHost, hostView, wakeShortcutHost } from "@/state/link";
import { useApp } from "@/state/store";
import { can } from "@/state/team";
import { useAppActive } from "@/state/useAppActive";
import { Button, Field, Segmented, Sheet, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import {
  ACCESS_LINES, LIST_RETRY_MS, TITLE_MAX, UNREACHABLE, accessOf, assignWords, completeRequest, createLatest, draftOf, isUnreachable, previewItems,
  removedSharing, saveRequest, todoError, todoGate, type Access, type Reminder, type TodoDraft, type TodoGate,
} from "./inboxTodoLogic";

function gateFor(target: string, host: ReturnType<typeof hostView>) {
  const { team, meta } = host.parts;
  // Identity and permissions determine the lifetime of a draft. Connectivity
  // determines whether that same computer can read or write right now.
  return todoGate({ target, online: host.link !== null && host.link !== "revoked", meta, memberPairing: !!host.pairing?.member,
    isolated: !!(team && "me" in team && team.me.role.isolated), canView: can(host.parts, "agents", "view") });
}

// Check again before sending and after awaiting, including after a native confirmation.
function currentKey() {
  const state = useApp.getState();
  const id = settingsTarget(state) ?? "";
  const host = hostView(id);
  if (!settingsOnline(state) || host.link !== "online") return;
  const gate = gateFor(id, host);
  return gate.kind === "ready" ? gate.key : undefined;
}

/** Mount even when empty. New → To do increments newItem, starting at zero. */
export function InboxTodos({ newItem = 0, consumed: page }: { newItem?: number; consumed?: { current: number } }) {
  const id = useApp(settingsTarget) ?? "";
  const host = useHostView(id);
  const online = useApp(settingsOnline) && host.link === "online";
  const gate = gateFor(id, host);
  const local = useRef(0);
  const consumed = page ?? local;
  const name = host.parts.meta?.name || host.pairing?.name || "your computer";
  const [waiting, wait] = useState<{ id: string; item: number }>();
  const known = gate.kind === "ready";
  const cancel = () => { consumed.current = newItem; wait(undefined); };
  useEffect(() => {
    if (!newItem || newItem === consumed.current) return;
    // A tap during first sync belongs to that computer only. Do not replay it
    // after navigation, a target change, a cancellation or a failed connection.
    if (waiting?.item === newItem && waiting.id !== id) { cancel(); return; }
    if (known) return;
    if (id && gate.kind === "loading" && (host.link === "connecting" || host.link === "online")) {
      if (waiting?.item !== newItem) wait({ id, item: newItem });
      return;
    }
    consumed.current = newItem;
    wait(undefined);
    Alert.alert("My to-dos", gate.kind === "update" ? `Update the app on ${gate.name} to use My to-dos.`
      : gate.kind === "denied" ? "Your role can’t open My to-dos." : `Reconnect to ${name} to open My to-dos.`);
  }, [gate.kind, newItem, consumed, known, id, host.link, name, waiting]);
  useEffect(() => {
    if (!waiting || known || waiting.id !== id || waiting.item !== newItem) return;
    const timer = setTimeout(() => {
      if (consumed.current === waiting.item) return;
      consumed.current = waiting.item;
      wait(undefined);
      Alert.alert("My to-dos", `Couldn’t reach ${name}. Check the connection and try again.`);
    }, 8_000);
    return () => clearTimeout(timer);
  }, [waiting, id, newItem, known, consumed, name]);
  if (waiting?.item === newItem && waiting.id !== id) return null;
  // Avoid dismissing one native modal and presenting another in the same frame.
  if (!known) return waiting?.item === newItem && consumed.current !== newItem ? <View style={line}>
    <T style={{ flex: 1 }} accessibilityLiveRegion="polite">Connecting to {name}…</T>
    <Button title="Cancel" variant="secondary" onPress={cancel} />
  </View> : null;
  return <List key={JSON.stringify([gate.key, host.pairing?.deviceId])} scope={gate} name={name} online={online} away={host.link === "offline"} newItem={newItem} consumed={consumed} />;
}

type Editor = { item?: InboxTodo; draft: TodoDraft; now: number };
const date = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const line = { flexDirection: "row", alignItems: "center", gap: space.sm } as const;

function List({ scope, name, online, away, newItem, consumed }: {
  scope: Extract<TodoGate, { kind: "ready" }>; name: string; online: boolean; away: boolean; newItem: number; consumed: { current: number };
}) {
  const { colors } = useTheme();
  const { hostId, key } = scope;
  const visible = useAppActive(useOnShow());
  const [view, setView] = useState<InboxTodoView>();
  const [editor, edit] = useState<Editor>();
  const [failure, setError] = useState("");
  // List calls in a row that didn't reach the computer. A short failure isn't shown: the list is read again first.
  const [misses, setMisses] = useState(0);
  const error = failure || (misses > LIST_RETRY_MS.length || (misses && away) ? UNREACHABLE : "");
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<InboxTodo>();
  const [latest] = useState(createLatest);
  const writing = useRef(false);
  const live = useRef(true);
  const call = useCallback(async (request: InboxTodoRequest) => {
    if (!live.current || writing.current || key !== currentKey()) return;
    const apply = latest.start(key);
    const write = request.op !== "list";
    if (write) { writing.current = true; setBusy(true); setMisses(0); }
    try {
      const result = await callHost<InboxTodoView>(hostId, "inboxTodos", request);
      if (!apply(currentKey())) return;
      setView(result);
      setError("");
      setMisses(0);
      if (write) {
        edit(undefined);
        setUndo(request.op === "complete" && request.done ? result.items.find(item => item.id === request.id) : undefined);
      }
    } catch (e) {
      if (!apply(currentKey())) return;
      if (!write && isUnreachable(e)) { setMisses(n => n + 1); return; }
      const problem = todoError(e);
      setMisses(0);
      setError(problem.text);
      if (problem.stale) setUndo(undefined);
    } finally {
      if (write) { writing.current = false; if (live.current) setBusy(false); }
    }
  }, [hostId, key, latest]);
  const refresh = useCallback(() => void call({ op: "list" }), [call]);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; latest.reset(); };
  }, [latest]);
  useEffect(() => { if (visible && online) { setMisses(0); refresh(); } }, [visible, online, refresh]);
  useEffect(() => {
    const wait = LIST_RETRY_MS[misses - 1];
    if (!wait || !visible || !online) return;
    const timer = setTimeout(refresh, wait);
    return () => clearTimeout(timer);
  }, [misses, visible, online, refresh]);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(undefined), 8000);
    return () => clearTimeout(timer);
  }, [undo]);
  const open = useCallback((item?: InboxTodo) => {
    if (!writing.current) edit({ item, draft: draftOf(item, randomUUID), now: Date.now() });
  }, []);
  useEffect(() => {
    if (!newItem || consumed.current === newItem) return;
    consumed.current = newItem;
    open();
  }, [consumed, newItem, open]);
  const close = () => { if (!writing.current) { edit(undefined); if (error) refresh(); } };
  const rows = away ? [] : view?.items ?? [];
  const bots = view?.bots ?? [];
  const toggle = (item: InboxTodo) => void call(completeRequest(item, !item.done));
  const retry = <View style={line}><T accessibilityRole="alert" color="danger" style={{ flex: 1 }}>{error}</T>
    <Button title="Refresh" variant="secondary" onPress={() => { if (away) wakeShortcutHost(hostId); close(); if (!editor) refresh(); }} /></View>;
  if (!rows.length && !error && !editor) return !away && view ? <T color="muted">No to-dos yet.</T> : null;
  const item = editor?.item;
  const draft = editor?.draft;
  const update = (patch: Partial<TodoDraft>) => { if (editor && !busy) edit({ ...editor, draft: { ...editor.draft, ...patch } }); };
  const assign = draft?.access === "assign" && !item?.taskId;
  const assignment = assignWords(view?.assignment ?? "none");
  const stale = online && !!item && !rows.some(row => row.id === item.id && row.revision === item.revision);
  // Save and keyboard submission must agree even when a refresh changed the picker.
  const request = online && editor && view && !stale ? saveRequest(editor.draft, item, editor.now, view) : undefined;
  const save = () => {
    if (!request || "error" in request || writing.current) return;
    const send = () => void call(request);
    const removed = removedSharing(item, request);
    if (!removed.length) return send();
    const count = removed.length === 1 ? "1 bot" : `${removed.length} bots`;
    Alert.alert("Remove read access?", `This removes access for ${count}. Earlier chats won’t change.`, [
      { text: "Cancel", style: "cancel" }, { text: assign ? "Remove and assign" : "Remove access", onPress: send },
    ]);
  };
  const accessOptions: { value: Access; label: string }[] = [{ value: "private", label: "Private" }, { value: "shared", label: "Shared" }];
  if (assignment.allowed && !item?.done) accessOptions.push({ value: "assign", label: "Assign" });
  const reminders: [Reminder, string][] = [["none", "No reminder"], ["hour", "In an hour"], ["morning", "Tomorrow at 9 AM"]];
  if (item?.remindAt) reminders.unshift(["keep", date(item.remindAt)]);
  return <View>
    {previewItems(rows, rows.length).map(row => {
      const access = accessOf(row, bots);
      const Icon = access.kind === "private" ? LockKeyhole : access.kind === "assigned" ? ListChecks : Users;
      const Check = row.done ? CheckCircle2 : Circle;
      const detail = access.label + (row.remindAt && !row.done ? " · " + date(row.remindAt) : "");
      return <View key={row.id} style={[line, { borderBottomColor: colors.line, borderBottomWidth: StyleSheet.hairlineWidth }]}>
        <Tap accessibilityRole="checkbox" accessibilityState={{ checked: row.done }} accessibilityLabel={row.title} hitSlop={0} disabled={busy || !online}
          style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }} onPress={() => toggle(row)}>
          <Check size={24} color={row.done ? colors.accent : colors.muted} />
        </Tap>
        <Tap accessibilityLabel={`Edit ${row.title}. ${detail}`} disabled={busy} hitSlop={0} onPress={() => open(row)} style={{ flex: 1, minHeight: 44, paddingVertical: space.md }}>
          <T weight="600" color={row.done ? "muted" : "ink"} style={row.done ? { textDecorationLine: "line-through" } : undefined}>{row.title}</T>
          <View style={line}><Icon size={14} color={colors.muted} /><T variant="footnote" color="muted" style={{ flex: 1 }}>{detail}</T></View>
        </Tap>
      </View>;
    })}
    {online && !!undo && <View style={line}><T accessibilityLiveRegion="polite" style={{ flex: 1 }}>To-do completed</T>
      <Button title="Undo" onPress={() => toggle(undo)} disabled={busy} variant="secondary" /></View>}
    {!!error && !editor && retry}
    {draft && <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
      <Sheet title={item ? "Edit to-do" : "New to-do"} onClose={close} action={assign ? assignment.button : "Save"} actionLoading={busy}
        actionDisabled={!request || "error" in request} onAction={save}>
        {!!name && <T variant="footnote" color="muted">On {name}</T>}
        <Field accessibilityLabel="To-do" label="To-do" autoFocus={!item?.taskId} value={draft.title} maxLength={TITLE_MAX} editable={!busy && !item?.taskId}
          onChangeText={title => update({ title })} onSubmitEditing={assign ? undefined : save} returnKeyType="done" />
        {stale ? <T accessibilityRole="alert" color="danger">This to-do changed. Close and reopen it.</T> : !!error && retry}
        {!online ? <T color="muted" accessibilityLiveRegion="polite">Waiting for {name} to reconnect. Your draft hasn’t been saved.</T> : !view ? <T color="muted">Opening My to-dos…</T> : item?.taskId ? <T color="muted">Task created. Checking off this to-do won’t change the task.</T> : <>
          <Segmented value={draft.access} options={accessOptions} onChange={access => update({ access })} />
          <T color="muted" variant="subhead">{draft.access === "shared" && draft.title.trim() && request && "error" in request
            ? request.error : assign ? assignment.line : ACCESS_LINES[draft.access]}</T>
          {draft.access !== "private" && <View>
            {!bots.length && <T color="muted">No bots are available on this computer.</T>}
            {bots.map(bot => {
              const checked = assign ? draft.assignee === bot.id : draft.shared.includes(bot.id);
              const Mark = checked ? CheckCircle2 : Circle;
              return <Tap key={bot.id} accessibilityLabel={bot.name} accessibilityRole={assign ? "radio" : "checkbox"} accessibilityState={{ checked }}
                style={[line, { minHeight: 48 }]} disabled={busy} hitSlop={0} onPress={() => update(assign ? { assignee: bot.id }
                  : { shared: checked ? draft.shared.filter(id => id !== bot.id) : [...draft.shared, bot.id] })}>
                <Mark size={21} color={checked ? colors.accent : colors.muted} /><T style={{ flex: 1 }}>{bot.name}</T>
              </Tap>;
            })}
          </View>}
        </>}
        {view?.reminders && !item?.done && <View>
          <T variant="headline">Remind me</T>
          {reminders.map(([choice, label]) => {
            const checked = choice === draft.reminder || (!item?.remindAt && draft.reminder === "keep" && choice === "none");
            const Mark = checked ? CheckCircle2 : Circle;
            return <Tap key={choice} accessibilityRole="radio" accessibilityState={{ checked }} hitSlop={0} style={[line, { minHeight: 46 }]}
              disabled={busy} onPress={() => update({ reminder: choice })}>
              <Mark size={21} color={checked ? colors.accent : colors.muted} /><T style={{ flex: 1 }}>{label}</T>
            </Tap>;
          })}
        </View>}
      </Sheet>
    </Modal>}
  </View>;
}

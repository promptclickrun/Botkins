import { SlidersHorizontal } from "lucide-react-native";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { memo, useId, useState } from "react";
import { Alert, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import { widgetFace } from "../../../../desktop/src/shared/widgetFace";
import { useHostCapability, useHostMember } from "@/state/hooks";
import { api, attempt, boundApi, hostView, pooledEntries } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { pinHomeWidget } from "@/state/widgets";
import { Button, Chip, Field, radius, Row, Segmented, space, T, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import type { WidgetDraft, WidgetOptions, WidgetSave } from "../../../../desktop/src/shared/homeWidgets";
import { editedWidgetOptions, iconLabel, type IconSelection } from "../../../../desktop/src/shared/widgetIconPicker";
import { WidgetIconPicker } from "./WidgetIconPicker";
import {
  notesNotice, refreshNotice, removalNotice, styleChoices, widgetCadences, widgetCapability, widgetIconCapability,
  phoneSizes, tabletSizes, widgetLayoutCapability, widgetNameLimit, widgetOptions, widgetSettings, widgetSizes, widgetStyles,
} from "../../../../desktop/src/shared/widgetPreview";

type Props = { chatId: string; cardId: string; widget: WidgetDraft; rich: boolean };
type Face = { widget: WidgetDraft; options: WidgetOptions };

function Sample({ widget, options }: Face) {
  const { dark, colors } = useTheme();
  // SvgXml shares gradient ids across the screen. Each sample gets its own prefix.
  const id = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const { size, bg, description, svg } = widgetFace(widget, options, dark, Date.now(),
    { idPrefix: `w${id}`, platform: Platform.OS === "android" ? "android" : "ios" });
  return <View accessible accessibilityRole="image" accessibilityLabel={description} style={[styles.sample,
    { backgroundColor: bg, borderColor: colors.line, maxWidth: size.value === "tall" ? 214 : size.width, aspectRatio: size.width / size.height }]}>
    <SvgXml xml={svg} width="100%" height="100%" accessible={false} />
  </View>;
}

const Comparison = memo(function Comparison({ widget }: Pick<Props, "widget">) {
  const options = widgetOptions(widget);
  const [device, switchTo] = useState(widget.tabletSize || (Platform.OS === "ios" && Platform.isPad) ? "tablet" : "phone");
  const tablet = device === "tablet";
  return <>
    <Segmented options={[{ value: "phone", label: "Phone" }, { value: "tablet", label: "iPad" }]} value={device} onChange={switchTo} />
    <ScrollView key={device} horizontal accessibilityLabel="Compare widget sizes" directionalLockEnabled
        contentContainerStyle={styles.comparison} showsHorizontalScrollIndicator>
      {(tablet ? tabletSizes : phoneSizes).map(({ value, label, width }) => <View key={value} style={{ width: width * (tablet ? .59 : .87), gap: space.sm }}>
        <T variant="caption" weight="600" color="muted">{label}</T>
        <Sample widget={widget} options={{ ...options, size: value }} />
      </View>)}
    </ScrollView>
  </>;
});

function Source({ widget, options }: Face) {
  const { cadence } = widgetSettings(widget, options);
  return <>
    {!!widget.source && <T variant="subhead">Source: {widget.source}</T>}
    {!!widget.readTool && <T variant="subhead">Read tool: {widget.readTool}</T>}
    {!!widget.refresh && <T variant="subhead">Refresh instructions: {widget.refresh}</T>}
    {widget.source || widget.refresh ? <T variant="subhead" color="muted">Scheduled refresh: {cadence}</T> : widget.kind === "score" && <T variant="subhead" color="muted">Keep score on your phone.</T>}
    {!!options.everyMinutes && <T variant="subhead">{refreshNotice}</T>}
  </>;
}

export function WidgetPreview(props: Props) {
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const unified = useApp(state => state.unified);
  const host = hostOfId(props.chatId, primary);
  const capable = useHostCapability(widgetCapability, host);
  const icons = useHostCapability(widgetIconCapability, host);
  const layouts = useHostCapability(widgetLayoutCapability, host);
  const member = useHostMember(host);
  const live = useApp(state => state.synced && state.fromDevice[props.chatId] == null && (unified
    ? state.unifiedHosts.some(h => h.id === host && h.included && h.state === "online")
    : host === primary && state.link === "online"));
  const name = (host && hostView(host).pairing?.name) || "your computer";
  const problem = member ? "Only the computer's owner can save widgets." : !live || !host ? "Reconnect to manage this widget."
    : !capable ? `Update ${name} to do this from here.` : "";
  const key = JSON.stringify([primary, unified, host, props.chatId, props.cardId, props.widget.revision, props.widget.source, props.widget.refresh]);
  return <WidgetCard key={key} {...props} host={host} primary={primary} unified={unified} problem={problem} layouts={layouts}
    iconUpdate={icons ? undefined : `Update ${name} to edit widget icons.`} />;
}

function WidgetCard({ chatId, cardId, widget, rich, host, primary, unified, problem, iconUpdate, layouts }: Props & {
  layouts: boolean;
  host: string | null; primary: string | null; unified: boolean; problem: string; iconUpdate?: string;
}) {
  const { colors } = useTheme();
  const [draft, edit] = useState<WidgetOptions>();
  const [choice, choose] = useState<IconSelection>();
  const [picking, pick] = useState(false);
  const preview = choice ? { ...widget, ...choice } : widget;
  const [approved, approve] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pin, setPin] = useState<"prompt" | "manual">();
  const saved = widget.revision > 0;
  const options = widgetOptions(widget);
  const { connected, notes, join, needsConsent, nameError, drawn } = widgetSettings(widget, draft ?? options);
  const invalid = !!nameError || (needsConsent && !approved) || (!!choice && !!iconUpdate);
  const close = () => { edit(undefined); choose(undefined); pick(false); approve(false); setError(""); };
  function ready(change?: WidgetSave) {
    const state = useApp.getState();
    const target = unified ? pooledEntries().find(entry => entry.pairing.serverId === host) : state;
    const meta = target?.parts.meta;
    if (!host || state.pairing?.serverId !== primary || state.unified !== unified || !state.synced || state.fromDevice[chatId] != null ||
        target?.pairing?.serverId !== host || !target.synced || target.link !== "online" || meta?.you?.kind === "member" || !meta?.capabilities.includes(widgetCapability) ||
        (change && "icon" in change && !meta.capabilities.includes(widgetIconCapability)) ||
        (change && "size" in change && tabletSizes.some(s => s.value === change.size) && !meta.capabilities.includes(widgetLayoutCapability))) {
      setError("The computer changed or disconnected. Reopen this thread and try again.");
      return false;
    }
    return true;
  }
  async function save(change: WidgetSave) {
    if (busy || problem || (!("remove" in change) && invalid) || !ready(change)) return;
    setBusy(true);
    setError("");
    try {
      // A native sheet covers the app's toast. Keep the host's reason visible beside the edits.
      const receipt = await attempt(api["chat.saveWidget"](chatId, cardId, change).catch(e => {
        setError(e instanceof Error ? e.message : "Couldn't save this change. Try again.");
        throw e;
      }));
      if (receipt) close();
    } finally {
      setBusy(false);
    }
  }
  function remove() {
    const { isCurrent } = boundApi();
    Alert.alert(`Remove “${widget.title}”?`, removalNotice, [
      { text: "Cancel", style: "cancel" },
      { text: "Remove widget", style: "destructive", onPress: () => {
        if (!isCurrent()) return showToast("The computer changed. Reopen the thread.", "error");
        void save({ remove: true, revision: widget.revision });
      } },
    ]);
  }
  async function place() {
    if (!saved || busy || problem || !ready()) return;
    setBusy(true);
    setError("");
    try {
      const requested = await pinHomeWidget(chatId, cardId);
      setPin(requested ? "prompt" : "manual");
    } catch (e) {
      setPin("manual");
      setError(e instanceof Error ? e.message : "Couldn't open the launcher.");
    } finally {
      setBusy(false);
    }
  }
  const status = (problem || error) && <T variant="subhead" color="danger" accessibilityRole="alert">{problem || error}</T>;
  return (
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.line }]}>
      <View accessibilityLiveRegion="polite"><A2uiSurface rich chatId={chatId} surface={statusSurface({ id: `widget-${cardId}`, title: widget.title,
        caption: rich ? "Swipe to compare sizes" : widgetSizes.find(s => s.value === widget.size)?.label, badge: saved ? { label: "Saved", tone: "positive" } : { label: "Widget preview", tone: "neutral" } })} /></View>
      {rich && <Comparison widget={widget} />}
      <Source widget={widget} options={options} />
      {saved && Platform.OS === "ios" && <T variant="subhead">Hold an empty spot on the Home Screen. Tap Edit, then Add Widget. Choose Botkins, add Custom, then hold the widget and tap Edit Widget. Choose “{widget.title}”.</T>}
      {saved && Platform.OS === "android" && <>
        {!problem && <Button title="Add to Home screen" wide wrapLabel disabled={busy} onPress={() => void place()} />}
        <T variant="subhead" accessibilityLiveRegion="polite">{pin === "manual" ? "Add it manually." : "Confirm placement in your launcher. If no prompt appears or you cancel, add it manually."} Hold an empty spot on the Home screen, open Widgets, choose Botkins and select “{widget.title}”.</T>
      </>}
      {!draft && status}
      {!problem && <View style={styles.row}>
        <Button title="Edit" icon={SlidersHorizontal} variant="secondary" disabled={busy} onPress={() => { setError(""); edit(options); }} />
        {saved ? <Button title="Remove widget" variant="danger" wrapLabel disabled={busy} onPress={remove} />
          : <Button title="Save widget" style={styles.flex} wrapLabel disabled={busy || invalid} loading={busy && !draft} onPress={() => void save(options)} />}
      </View>}
      {draft && <Modal presentationStyle="pageSheet" onRequestClose={() => { if (picking) pick(false); else if (!busy) close(); }}>
        <SafeAreaView style={[styles.flex, { backgroundColor: colors.canvas }]} edges={Platform.OS === "ios" ? ["bottom", "left", "right"] : undefined}>
          {picking && !drawn ? <WidgetIconPicker widget={preview} options={draft} cancel={() => pick(false)}
            done={selection => { choose(selection); pick(false); }} sample={current => <Sample widget={current} options={draft} />} /> : <>
          <View style={[styles.row, styles.header]}>
            <Button title="Cancel" variant="ghost" disabled={busy} onPress={close} />
            <T variant="headline" center style={styles.flex} accessibilityRole="header">Edit widget</T>
            <Button title="Save" disabled={busy || invalid || !!problem} loading={busy} onPress={() => void save(editedWidgetOptions(draft, choice))} />
          </View>
          {!!status && <View style={styles.header}>{status}</View>}
          <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.editor}>
            <Sample widget={preview} options={draft} />
            <ScrollView horizontal contentContainerStyle={styles.sizeChoices}>
              <Segmented options={[...(layouts ? widgetSizes : phoneSizes)]} value={draft.size} onChange={size => { if (!busy) edit({ ...draft, size }); }} />
            </ScrollView>
            <Field label="Name" value={draft.title} editable={!busy} maxLength={widgetNameLimit} onChangeText={title => edit({ ...draft, title })} error={nameError} />
            {!drawn && <>
              <T variant="headline">Style</T>
              <View style={styles.row}>
                {styleChoices.map(style => <Chip key={style} label={widgetStyles[style].label} selected={style === draft.style} onPress={busy ? undefined : () => edit({ ...draft, style })} />)}
              </View>
              <Row title="Icon" subtitle={iconUpdate ?? iconLabel(preview.icon?.name ?? "")} subtitleLines={0} chevron={!iconUpdate}
                disabled={busy || !!iconUpdate} onPress={() => pick(true)} />
            </>}
            {notes && <Row title="Show notes" titleLines={0} subtitle={notesNotice} subtitleLines={0} toggled={draft.showNotes} disabled={busy} onToggle={showNotes => edit({ ...draft, showNotes })} />}
            {join && <Row title="Show Join button" titleLines={0} toggled={draft.showJoin} disabled={busy} onToggle={showJoin => edit({ ...draft, showJoin })} />}
            <Source widget={widget} options={draft} />
            {connected && <View style={styles.row}>
              {widgetCadences.map(([everyMinutes, label]) => <Chip key={everyMinutes} label={label} selected={draft.everyMinutes === everyMinutes}
                accessibilityLabel={`Refresh: ${label}`} onPress={busy ? undefined : () => { approve(false); edit({ ...draft, everyMinutes }); }} />)}
            </View>}
            {needsConsent && <Row title="Allow scheduled bot runs" titleLines={0} toggled={approved} disabled={busy} onToggle={approve} />}
          </ScrollView>
          </>}
        </SafeAreaView>
      </Modal>}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { gap: space.md, padding: space.md, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, width: "100%", maxWidth: 840 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  sample: { width: "100%", alignSelf: "center", borderRadius: 22, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  comparison: { flexDirection: "row", gap: space.md, alignItems: "flex-start", paddingBottom: space.md },
  sizeChoices: { flexGrow: 1 },
  header: { padding: space.sm },
  editor: { padding: space.lg, gap: space.md, width: "100%", maxWidth: 540, alignSelf: "center" },
});

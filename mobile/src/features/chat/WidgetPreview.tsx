import { Plus, SlidersHorizontal, Video } from "lucide-react-native";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Circle, Path, SvgXml } from "react-native-svg";
import { useHostCapability, useHostMember } from "@/state/hooks";
import { api, attempt, boundApi, hostView, pooledEntries } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { pinHomeWidget } from "@/state/widgets";
import { Button, Chip, Field, radius, Row, Segmented, space, T, useTheme } from "@/ui";
import type { WidgetDraft, WidgetOptions, WidgetSave } from "../../../../desktop/src/shared/homeWidgets";
import { editedWidgetOptions, iconLabel, type IconSelection } from "../../../../desktop/src/shared/widgetIconPicker";
import { WidgetIconPicker } from "./WidgetIconPicker";
import {
  coastHills, notesNotice, refreshNotice, removalNotice, styleChoices, widgetCadences, widgetCapability, widgetIconCapability,
  widgetNameLimit, widgetOptions, widgetSample, widgetSettings, widgetSizes, widgetStyles,
} from "../../../../desktop/src/shared/widgetPreview";

type Props = { chatId: string; cardId: string; widget: WidgetDraft; rich: boolean };
type Face = { widget: WidgetDraft; options: WidgetOptions };

function Sample({ widget, options }: Face) {
  const { palette, size, rows, small, list, join, updated, empty, bars, coast, art } = widgetSample(widget, options);
  const { fg, bg, accent } = palette;
  const score = widget.kind === "score";
  const large = size.value === "large";
  const pad = small || widget.kind === "metric" ? space.md : space.lg;
  const reserve = art?.reserve;
  return (
    <View style={[styles.sample, { backgroundColor: bg, maxWidth: size.width, minHeight: size.height, padding: pad },
      reserve && { paddingLeft: pad + reserve.left, paddingRight: pad + reserve.right, paddingTop: pad + reserve.top, paddingBottom: pad + reserve.bottom }]}>
      {art && <View style={StyleSheet.absoluteFill} pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants">
        <SvgXml xml={art.svg} width="100%" height="100%" preserveAspectRatio="xMidYMid slice" />
      </View>}
      {coast && <Svg style={styles.coast} width="46%" height={174} viewBox="0 0 166 174" preserveAspectRatio="xMaxYMax meet" accessible={false}>
        {[39, 60, 83].map(r => <Circle key={r} cx={114} cy={80} r={r} fill="none" stroke="#8facd9" opacity={0.28} />)}
        <Circle cx={114} cy={80} r={27} fill="#ffca73" />
        <Path fill="#ee9965" d="M87 80a27 27 0 0 0 54 0Z" />
        {coastHills.map(([fill, d]) => <Path key={fill} fill={fill} d={d} />)}
      </Svg>}
      <T variant={small ? "caption" : "subhead"} color={accent} weight="700" numberOfLines={1}>{rows[0]?.when || options.title}</T>
      <View style={[styles.items, score && styles.scores, coast && { width: "70%" }]}>
        {!rows.length && <T variant="headline" color={fg}>{empty}</T>}
        {rows.map((item, i) => (
          <View key={i} style={score && styles.team}>
            {!!i && !!item.when && <T variant="caption" color={accent}>{item.when}</T>}
            {list ? <T variant="subhead" color={fg} numberOfLines={1}>
              {!!item.aisle && <T variant="caption" color={accent}>{item.aisle} </T>}
              {item.label}{item.value != null && ` × ${item.value}`}{item.detail && ` · ${item.detail}`}
            </T> : score || widget.kind === "metric" ? <>
              {(score || item.label !== options.title) && <T variant="caption" color={fg} numberOfLines={1}>{item.label}</T>}
              <T variant="display" color={fg} numberOfLines={1} adjustsFontSizeToFit style={styles.number}>{item.value ?? "Not available"}</T>
            </> : <T variant={small || i ? "headline" : "title1"} color={fg} numberOfLines={small ? 2 : 1}>{item.label}</T>}
            {score && <View style={[styles.point, { backgroundColor: fg }]} accessible={false}><Plus size={18} color={bg} /></View>}
            {!list && !!item.detail && <T variant="subhead" color={fg} numberOfLines={large ? 3 : 1}>{item.detail}</T>}
          </View>
        ))}
      </View>
      {!!bars.length && <View style={styles.bars} accessible={false}>{bars.map((v, i) => <View key={i} style={{ flex: 1, height: v * 28, backgroundColor: fg, opacity: i === bars.length - 1 ? 1 : 0.5, borderRadius: 3 }} />)}</View>}
      {!score && <View style={styles.row}>
        {join && <View style={[styles.join, { backgroundColor: fg }]}><Video size={16} color={bg} /><T variant="subhead" weight="700" color={bg}>Join</T></View>}
        {!!updated && <T variant="caption" color={fg} style={[styles.stamp, { backgroundColor: bg }]}>{updated}</T>}
      </View>}
    </View>
  );
}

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
  const member = useHostMember(host);
  const live = useApp(state => state.synced && state.fromDevice[props.chatId] == null && (unified
    ? state.unifiedHosts.some(h => h.id === host && h.included && h.state === "online")
    : host === primary && state.link === "online"));
  const name = (host && hostView(host).pairing?.name) || "your computer";
  const problem = member ? "Only the computer's owner can save widgets." : !live || !host ? "Reconnect to manage this widget."
    : !capable ? `Update ${name} to do this from here.` : "";
  const key = JSON.stringify([primary, unified, host, props.chatId, props.cardId, props.widget.revision, props.widget.source, props.widget.refresh]);
  return <WidgetCard key={key} {...props} host={host} primary={primary} unified={unified} problem={problem}
    iconUpdate={icons ? undefined : `Update ${name} to edit widget icons.`} />;
}

function WidgetCard({ chatId, cardId, widget, rich, host, primary, unified, problem, iconUpdate }: Props & {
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
  const { connected, notes, join, needsConsent, nameError } = widgetSettings(widget, draft ?? options);
  const invalid = !!nameError || (needsConsent && !approved) || (!!choice && !!iconUpdate);
  const close = () => { edit(undefined); choose(undefined); pick(false); approve(false); setError(""); };
  function ready(changingIcon = false) {
    const state = useApp.getState();
    const target = unified ? pooledEntries().find(entry => entry.pairing.serverId === host) : state;
    const meta = target?.parts.meta;
    if (!host || state.pairing?.serverId !== primary || state.unified !== unified || !state.synced || state.fromDevice[chatId] != null ||
        target?.pairing?.serverId !== host || !target.synced || target.link !== "online" || meta?.you?.kind === "member" || !meta?.capabilities.includes(widgetCapability) ||
        (changingIcon && !meta.capabilities.includes(widgetIconCapability))) {
      setError("The computer changed or disconnected. Reopen this thread and try again.");
      return false;
    }
    return true;
  }
  async function save(change: WidgetSave) {
    if (busy || problem || (!("remove" in change) && invalid) || !ready("icon" in change)) return;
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
        caption: widgetSizes.find(s => s.value === widget.size)?.label, badge: saved ? { label: "Saved", tone: "positive" } : { label: "Widget preview", tone: "neutral" } })} /></View>
      {rich && <Sample widget={widget} options={options} />}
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
          {picking ? <WidgetIconPicker widget={preview} options={draft} cancel={() => pick(false)}
            done={selection => { choose(selection); pick(false); }} sample={current => <Sample widget={current} options={draft} />} /> : <>
          <View style={[styles.row, styles.header]}>
            <Button title="Cancel" variant="ghost" disabled={busy} onPress={close} />
            <T variant="headline" center style={styles.flex} accessibilityRole="header">Edit widget</T>
            <Button title="Save" disabled={busy || invalid || !!problem} loading={busy} onPress={() => void save(editedWidgetOptions(draft, choice))} />
          </View>
          {!!status && <View style={styles.header}>{status}</View>}
          <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.editor}>
            <Sample widget={preview} options={draft} />
            <Segmented options={[...widgetSizes]} value={draft.size} onChange={size => { if (!busy) edit({ ...draft, size }); }} />
            <Field label="Name" value={draft.title} editable={!busy} maxLength={widgetNameLimit} onChangeText={title => edit({ ...draft, title })} error={nameError} />
            <T variant="headline">Style</T>
            <View style={styles.row}>
              {styleChoices.map(style => <Chip key={style} label={widgetStyles[style].label} selected={style === draft.style} onPress={busy ? undefined : () => edit({ ...draft, style })} />)}
            </View>
            <Row title="Icon" subtitle={iconUpdate ?? iconLabel(preview.icon?.name ?? "")} subtitleLines={0} chevron={!iconUpdate}
              disabled={busy || !!iconUpdate} onPress={() => pick(true)} />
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
  card: { gap: space.md, padding: space.md, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, width: "100%", maxWidth: 386 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  sample: { width: "100%", alignSelf: "center", borderRadius: 26, overflow: "hidden", gap: space.xs },
  coast: { position: "absolute", bottom: 0, right: 0 },
  items: { flexGrow: 1, justifyContent: "center", gap: 3 },
  scores: { flexDirection: "row", alignItems: "center", gap: space.sm },
  team: { flex: 1, alignItems: "center" },
  number: { fontVariant: ["tabular-nums"] },
  point: { alignSelf: "stretch", borderRadius: radius.pill, minHeight: 44, justifyContent: "center", alignItems: "center" },
  bars: { flexDirection: "row", alignItems: "flex-end", gap: space.xs },
  join: { flexDirection: "row", gap: 6, minHeight: 44, paddingHorizontal: space.lg, borderRadius: radius.pill, alignItems: "center" },
  stamp: { flexShrink: 1, padding: 2, borderRadius: 4 },
  header: { padding: space.sm },
  editor: { padding: space.lg, gap: space.md, width: "100%", maxWidth: 540, alignSelf: "center" },
});

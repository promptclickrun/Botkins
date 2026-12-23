// The drawer a held message opens (route `/chat/message`, a sheet from the bottom): two rows of
// reactions, then the message's groups (messageMenu.ts), then when it was sent. A reaction is one
// tap: it is sent and the drawer closes. The twelfth place opens more, and a field that takes any
// emoji from the keyboard and sends it as soon as one is typed.
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { router } from "expo-router";
import { Activity, AlignLeft, Bell, CalendarClock, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Clock, Copy, ExternalLink, FileCode2, FileText, GitFork, ImageDown, Link, type LucideIcon, MailPlus, MessageSquare, Pin, Pencil, PinOff, Reply, Share, SmilePlus, Square, Target, TextCursor, Volume2 } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, Platform, ScrollView, TextInput, View, type ViewProps } from "react-native";
import { Button, Group, haptic, IconButton, radius, Row, space, T, Tap, useTheme } from "@/ui";
import { dateToDay, dateToTime, dayLabel, dayToDate, InlinePicker, openAndroidPicker, timeToDate } from "@/features/work/bits";
import { COPY_FORMATS, type CopyFormat } from "./messageExport";
import { MORE_REACTIONS, messageMenuGroups, type MessageMenuTarget, QUICK_REACTIONS, sentLine } from "./messageMenu";
import { defaultCustomReminder, reminderPresets, validateReminderDateTime, type ReminderWhen } from "./messageReminder";
import { useMessageMenu } from "./messageMenuOpen";

const EmojiField = Platform.OS === "ios" && requireOptionalNativeModule("BotkinsEmoji")
  ? requireNativeView<ViewProps & { onChange: (event: { nativeEvent: { text: string } }) => void }>("BotkinsEmoji")
  : null;

const ICONS: Record<string, LucideIcon> = {
  "link-open": ExternalLink, "link-copy": Copy, "link-share": Link,
  "save-card-image": ImageDown,
  activity: Activity,
  edit: Pencil,
  reply: Reply, remind: Bell, track: Target, fork: GitFork, unread: MailPlus,
  copy: Copy, read: Volume2, stop: Square, select: TextCursor, share: Share,
};

const FORMAT_ICONS: Record<CopyFormat, LucideIcon> = {
  markdown: FileCode2,
  imessage: MessageSquare,
  pdf: FileText,
  txt: AlignLeft,
};

/** One emoji, typed: the first emoji in what the keyboard gave, or nothing. */
function firstEmoji(text: string): string | null {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.trim());
  for (const { segment } of segments) if (/\p{Extended_Pictographic}/u.test(segment)) return segment;
  return null;
}

const SIZE = 48;

function Face({ emoji, chosen, onPress }: { emoji: string; chosen: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      onPress={onPress}
      accessibilityLabel={"React " + emoji}
      accessibilityState={{ selected: chosen }}
      style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2, alignItems: "center", justifyContent: "center", backgroundColor: colors.sunken, borderWidth: chosen ? 2 : 0, borderColor: colors.ink }}
    >
      <T style={{ fontSize: 24, lineHeight: 30 }}>{emoji}</T>
    </Tap>
  );
}

export default function MessageSheet() {
  const target = useMessageMenu((state) => state.target);
  useEffect(() => () => useMessageMenu.setState({ target: null }), []);
  if (!target) return null;
  return <Drawer target={target} />;
}

function formatTimeLabel(hhmm: string): string {
  return timeToDate(hhmm).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function Drawer({ target }: { target: MessageMenuTarget }) {
  const { colors } = useTheme();
  const [view, setView] = useState<"menu" | "remind">("menu");
  const [more, setMore] = useState(false);
  const [showFormats, setShowFormats] = useState(false);
  const [typed, setTyped] = useState("");
  const [customDate, setCustomDate] = useState(() => defaultCustomReminder().date);
  const [customTime, setCustomTime] = useState(() => defaultCustomReminder().time);
  const [picker, setPicker] = useState<"date" | "time" | null>(null);
  // A preset sets the reminder by itself. Set reminder shows once a date or time of their own is on the way.
  const [picking, setPicking] = useState(false);
  const [remindError, setRemindError] = useState("");
  const [savingRemind, setSavingRemind] = useState(false);
  const react = target.actions.react;
  const remind = target.actions.remind;
  const copyFormat = target.actions.copyFormat;
  // The drawer goes first, then the action runs on the chat under it (a reply focuses its box).
  const run = (action: () => void) => {
    router.back();
    requestAnimationFrame(action);
  };
  const openRemind = () => {
    haptic.tap();
    const def = defaultCustomReminder();
    setCustomDate(def.date);
    setCustomTime(def.time);
    setPicker(null);
    setPicking(false);
    setRemindError("");
    setView("remind");
  };
  const openPicker = (mode: "date" | "time") => {
    setPicking(true);
    const value = mode === "date" ? dayToDate(customDate) : timeToDate(customTime);
    const apply = (d: Date) => {
      if (mode === "date") setCustomDate(dateToDay(d));
      else setCustomTime(dateToTime(d));
      if (remindError) setRemindError("");
    };
    if (!openAndroidPicker(mode, value, apply)) setPicker((cur) => (cur === mode ? null : mode));
  };
  const submitReminder = async (when: ReminderWhen) => {
    if (!remind || savingRemind) return;
    const check = validateReminderDateTime(when.date, when.time);
    if (!check.ok) {
      setRemindError(check.error);
      return;
    }
    haptic.tap();
    setSavingRemind(true);
    setRemindError("");
    try {
      await remind.schedule(when);
      router.back();
    } catch (err) {
      setRemindError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingRemind(false);
    }
  };
  const send = (emoji: string) => {
    if (!react) return;
    haptic.tap();
    if (target.mine === emoji) {
      Alert.alert("Remove your reaction?", undefined, [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => run(() => react("")) },
      ]);
    } else run(() => react(emoji));
  };
  const take = (text: string) => {
    setTyped(text);
    const emoji = firstEmoji(text);
    if (emoji) send(emoji);
  };
  if (view === "remind" && remind) {
    const presets = reminderPresets();
    return (
      <ScrollView contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.xl, paddingBottom: space.xxl, gap: space.md }} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Tap
            onPress={() => setView("menu")}
            disabled={savingRemind}
            accessibilityLabel="Back to message actions"
            style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingVertical: 4, paddingRight: space.sm }}
          >
            <ChevronLeft size={18} color={colors.accentText} strokeWidth={2.2} />
            <T variant="callout" weight="600" color="accentText">Back</T>
          </Tap>
          <T variant="headline" weight="600">Remind me</T>
          <View style={{ width: 56 }} />
        </View>
        {!!remind.preview && (
          <View style={{ backgroundColor: colors.sunken, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm }}>
            <T variant="footnote" color="muted" numberOfLines={2}>“{remind.preview}”</T>
          </View>
        )}
        <Group>
          {presets.map((preset) => (
            <Row
              key={preset.id}
              title={preset.label}
              leading={<Clock size={20} color={colors.ink} strokeWidth={1.9} />}
              trailing={<T variant="footnote" color="muted">{preset.detail}</T>}
              disabled={savingRemind}
              onPress={() => void submitReminder({ date: preset.date, time: preset.time })}
            />
          ))}
        </Group>
        <View style={{ gap: space.xs }}>
          <T variant="footnote" weight="600" color="muted" style={{ paddingHorizontal: space.xs }}>
            Pick a time
          </T>
          <Group>
            <Row
              title="Date"
              leading={<CalendarClock size={20} color={colors.ink} strokeWidth={1.9} />}
              trailing={<T variant="callout" color="accentText">{dayLabel(customDate)}</T>}
              disabled={savingRemind}
              onPress={() => openPicker("date")}
            />
            {picker === "date" && (
              <InlinePicker
                key="remind-date-picker"
                mode="date"
                value={dayToDate(customDate)}
                onChange={(d) => {
                  setCustomDate(dateToDay(d));
                  if (remindError) setRemindError("");
                }}
              />
            )}
            <Row
              title="Time"
              leading={<Clock size={20} color={colors.ink} strokeWidth={1.9} />}
              trailing={<T variant="callout" color="accentText">{formatTimeLabel(customTime)}</T>}
              disabled={savingRemind}
              onPress={() => openPicker("time")}
            />
            {picker === "time" && (
              <InlinePicker
                key="remind-time-picker"
                mode="time"
                value={timeToDate(customTime)}
                onChange={(d) => {
                  setCustomTime(dateToTime(d));
                  if (remindError) setRemindError("");
                }}
              />
            )}
          </Group>
          {!!remindError && (
            <T variant="footnote" color="danger" style={{ paddingHorizontal: space.xs }}>
              {remindError}
            </T>
          )}
          {picking && <Button
            title={savingRemind ? "Setting reminder…" : "Set reminder"}
            wide
            loading={savingRemind}
            disabled={savingRemind}
            onPress={() => void submitReminder({ date: customDate, time: customTime })}
          />}
        </View>
        {remind.autoDelete === false && (
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            It stays in your flows.
          </T>
        )}
      </ScrollView>
    );
  }
  const groups = messageMenuGroups(target);
  return (
    <ScrollView contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.xl, paddingBottom: space.xxl, gap: space.md }} keyboardShouldPersistTaps="handled">
      {react && (
        <View accessibilityRole="radiogroup" accessibilityLabel="React" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: space.md }}>
          {QUICK_REACTIONS.map((emoji) => (
            <Face key={emoji} emoji={emoji} chosen={target.mine === emoji} onPress={() => send(emoji)} />
          ))}
          <Tap
            onPress={() => setMore(!more)}
            accessibilityLabel={more ? "Fewer reactions" : "More reactions"}
            accessibilityState={{ expanded: more }}
            style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2, alignItems: "center", justifyContent: "center", backgroundColor: more ? colors.ink : colors.sunken }}
          >
            <SmilePlus size={22} color={more ? colors.canvas : colors.muted} strokeWidth={2} />
          </Tap>
          {more && (
            <>
              {MORE_REACTIONS.map((emoji) => (
                <Face key={emoji} emoji={emoji} chosen={target.mine === emoji} onPress={() => send(emoji)} />
              ))}
              <View style={{ width: "100%", gap: 4 }}>
                <T variant="footnote" color="muted">Or any emoji from your keyboard</T>
                {EmojiField ? (
                  <EmojiField style={{ height: 44 }} onChange={({ nativeEvent }) => take(nativeEvent.text)} />
                ) : (
                  <TextInput
                    accessibilityLabel="Any emoji"
                    value={typed}
                    onChangeText={take}
                    maxLength={64}
                    autoCorrect={false}
                    style={{ height: 44, fontSize: 24, color: colors.ink, textAlign: "center", borderRadius: 12, backgroundColor: colors.sunken }}
                  />
                )}
              </View>
            </>
          )}
        </View>
      )}
      {groups.map((group) => (
        <Group key={group[0]!.id}>
          {group.flatMap((item) => {
            const Icon = item.id === "pin" ? (target.pinned ? PinOff : Pin) : item.id === "activity" && item.tone === "danger" ? CircleAlert : (ICONS[item.id] ?? Copy);
            const isCopy = item.id === "copy" && !!copyFormat;
            const isActivity = item.id === "activity";
            const isRemind = item.id === "remind";
            const iconColor = item.disabled ? colors.faint : item.tone === "danger" ? colors.danger : colors.ink;
            const mainRow = (
              <Row
                key={item.id}
                title={item.label}
                subtitle={item.subtitle}
                disabled={item.disabled}
                leading={<Icon size={20} color={iconColor} strokeWidth={1.9} />}
                trailing={
                  isActivity || isRemind ? (
                    <ChevronRight size={16} color={item.tone === "danger" ? colors.danger : colors.faint} strokeWidth={2.2} />
                  ) : undefined
                }
                action={isCopy && !item.disabled && (
                  <IconButton icon={showFormats ? ChevronDown : ChevronRight} size={44} color={colors.muted} label={showFormats ? "Hide copy formats" : "Copy formats"}
                    accessibilityState={{ expanded: showFormats }} onPress={() => setShowFormats((open) => !open)} style={{ marginRight: -14 /* in line with the other rows' chevrons */ }} />
                )}
                onPress={item.disabled ? undefined : () => (isRemind ? openRemind() : run(item.run))}
                onLongPress={
                  isCopy && !item.disabled
                    ? () => {
                        haptic.select();
                        setShowFormats((open) => !open);
                      }
                    : undefined
                }
              />
            );
            if (!isCopy || !showFormats) return [mainRow];
            return [
              mainRow,
              ...COPY_FORMATS.map((fmt) => {
                const FormatIcon = FORMAT_ICONS[fmt.id];
                return (
                  <Row
                    key={`copy-format-${fmt.id}`}
                    title={fmt.label}
                    subtitle={fmt.description}
                    leading={
                      <View style={{ paddingLeft: space.md }}>
                        <FormatIcon size={18} color={colors.muted} strokeWidth={1.9} />
                      </View>
                    }
                    onPress={() => run(() => copyFormat(fmt.id))}
                  />
                );
              }),
            ];
          })}
        </Group>
      ))}
      {!!target.time && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          {sentLine(target.time)}
        </T>
      )}
    </ScrollView>
  );
}

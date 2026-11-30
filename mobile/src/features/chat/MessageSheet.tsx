// The drawer a held message opens (route `/chat/message`, a sheet from the bottom): two rows of
// reactions, then the message's groups (messageMenu.ts), then when it was sent. A reaction is one
// tap: it is sent and the drawer closes. The twelfth place opens more, and a field that takes any
// emoji from the keyboard and sends it as soon as one is typed.
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { router } from "expo-router";
import { Activity, AlignLeft, ChevronDown, ChevronRight, CircleAlert, Copy, ExternalLink, FileCode2, FileText, GitFork, ImageDown, Link, type LucideIcon, MailPlus, MessageSquare, Pin, PinOff, Reply, Share, SmilePlus, Square, TextCursor, Volume2 } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Platform, ScrollView, TextInput, View, type ViewProps } from "react-native";
import { Group, haptic, Row, space, T, Tap, useTheme } from "@/ui";
import { COPY_FORMATS, type CopyFormat } from "./messageExport";
import { MORE_REACTIONS, messageMenuGroups, type MessageMenuTarget, QUICK_REACTIONS, sentLine } from "./messageMenu";
import { useMessageMenu } from "./messageMenuOpen";

const EmojiField = Platform.OS === "ios" && requireOptionalNativeModule("BotkinsEmoji")
  ? requireNativeView<ViewProps & { onChange: (event: { nativeEvent: { text: string } }) => void }>("BotkinsEmoji")
  : null;

const ICONS: Record<string, LucideIcon> = {
  "link-open": ExternalLink, "link-copy": Copy, "link-share": Link,
  "save-card-image": ImageDown,
  activity: Activity,
  reply: Reply, fork: GitFork, "main-fork": GitFork, unread: MailPlus,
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

function Drawer({ target }: { target: MessageMenuTarget }) {
  const { colors } = useTheme();
  const [more, setMore] = useState(false);
  const [showFormats, setShowFormats] = useState(false);
  const [typed, setTyped] = useState("");
  const react = target.actions.react;
  const copyFormat = target.actions.copyFormat;
  // The drawer goes first, then the action runs on the chat under it (a reply focuses its box).
  const run = (action: () => void) => {
    router.back();
    requestAnimationFrame(action);
  };
  const send = (emoji: string) => {
    if (!react) return;
    haptic.tap();
    run(() => react(emoji));
  };
  const take = (text: string) => {
    setTyped(text);
    const emoji = firstEmoji(text);
    if (emoji) send(emoji);
  };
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
            const iconColor = item.disabled ? colors.faint : item.tone === "danger" ? colors.danger : colors.ink;
            const mainRow = (
              <Row
                key={item.id}
                title={item.label}
                subtitle={isCopy ? (showFormats ? "Choose a format" : "Hold for formats") : item.subtitle}
                disabled={item.disabled}
                leading={<Icon size={20} color={iconColor} strokeWidth={1.9} />}
                trailing={
                  isCopy ? (
                    showFormats
                      ? <ChevronDown size={16} color={colors.muted} strokeWidth={2.2} />
                      : <ChevronRight size={16} color={colors.faint} strokeWidth={2.2} />
                  ) : isActivity ? (
                    <ChevronRight size={16} color={item.tone === "danger" ? colors.danger : colors.faint} strokeWidth={2.2} />
                  ) : undefined
                }
                onPress={item.disabled ? undefined : () => run(item.run)}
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

// Bot Studio: a full page where the bot stays large and in view, with Cancel, Undo and Save on top and
// a panel within thumb reach: Character, Eyes and Colors. A tap on a part of the bot opens its color.
// An unfolded iPhone Duo, a tablet or a phone on its side puts the bot beside the controls.
// Leaving without Save, by Cancel, Back or a link elsewhere, offers the look back.
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { Shuffle, Sparkles, Undo2 } from "lucide-react-native";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type GestureResponderEvent, type LayoutChangeEvent, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import Animated, { ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withSequence, withTiming } from "react-native-reanimated";
import { type BotkinLook, cleanLook, colorsOf, CUSTOM, headName, hostLook, layersOf, type LookOptions, lookOf, randomLook, resolveLook, sameLook } from "@/data/botLook";
import type { FourColors } from "@/data/lookTemplates";
import { maskAlpha } from "@/data/pngAlpha";
import { useFaceWindow } from "@/features/face/layout/useFaceWindow";
import { useAvatarGenerator } from "@/state/avatarGenerator";
import { useBot, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { Badge, BotAvatar, Button, EmptyState, haptic, IconButton, Segmented, Sheet, space, T, useBackLayer, useTheme } from "@/ui";
import { foldPages, safeRect } from "@/ui/duoLayout";
import { Modal } from "@/ui/Modal";
import { type Draft, editDraft, partAt, recentColors, settleDrag, startDraft, undoDraft } from "../../../../desktop/src/shared/botStudio";
import { FaceMarket } from "./FaceMarket";
import { GenerateBody, GenerateFooter, generatedArt, useGenerateAvatar } from "./GenerateAvatar";
import { partMasks } from "./partMasks";
import { StudioPanel, type StudioTab, TARGET } from "./StudioPanel";

/** Looks left behind without Save, until Undo takes one back. */
const left = new Map<string, Draft<BotkinLook>>();

/** Which looks can this computer save? */
export function useLookOptions(): LookOptions {
  const capabilities = usePart("meta")?.capabilities;
  return { advanced: capabilities?.includes("looks-v2"), capabilities };
}

/** Picks a bot's character, eyes and colors. */
export default function BotStudio() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const options = useLookOptions();
  const navigation = useNavigation();
  const [busy, setBusy] = useState(false);
  const [restored] = useState(() => {
    const draft = left.get(id);
    left.delete(id);
    return draft;
  });
  if (!bot) return (
      <Sheet title="Bot Studio">
        <EmptyState title="This bot is gone" />
      </Sheet>
    );
  const save = async (look: BotkinLook) => {
    setBusy(true);
    const done = await attempt(api["link.setLook"](bot.id, hostLook(cleanLook(look), options.capabilities)).then(() => true));
    setBusy(false);
    // A link may have opened a page over the Studio meanwhile; going back would close that one.
    if (done && navigation.isFocused()) router.back();
    return !!done;
  };
  const discard = (draft: Draft<BotkinLook>) =>
    showToast("Changes discarded", "info", {
      label: "Undo",
      run: () => {
        left.set(bot.id, draft);
        router.push({ pathname: "/bot/[id]/look", params: { id: bot.id } });
      },
    });
  return <Studio key={bot.id} saved={lookOf(bot)} restored={restored} options={options} busy={busy} save={save} close={() => router.back()} discard={discard} hostId={bot.hostId} />;
}

type Box = { width: number; height: number };
const sizeOf = (set: (box: Box) => void) => (event: LayoutChangeEvent) => {
  const { width, height } = event.nativeEvent.layout;
  set({ width, height });
};

type StudioProps = {
  saved: BotkinLook;
  /** A look left earlier, taken back with its undo steps. */
  restored?: Draft<BotkinLook>;
  options: LookOptions;
  busy?: boolean;
  /** `false` when it didn't save. */
  save: (look: BotkinLook) => unknown;
  close: () => void;
  discard?: (draft: Draft<BotkinLook>) => void;
  /** The computer the bot is on, which draws and keeps generated faces. */
  hostId?: string | null;
};

/** `modal` is for over a sheet, as in New bot: the page covers it in a modal of its own. */
export function Studio({ modal, ...props }: StudioProps & { modal?: boolean }) {
  const reduceMotion = useReducedMotion();
  const back = useRef(() => {});
  const page = (
    // A full-screen page takes the view the app's safe area is measured on out of the window, so
    // after a rotation the app's own numbers are stale here. This one measures the page itself.
    <SafeAreaProvider>
      <Page {...props} backRef={back} />
    </SafeAreaProvider>
  );
  if (!modal) return page;
  return (
    <Modal visible animationType={reduceMotion ? "fade" : "slide"} presentationStyle="fullScreen" supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} onRequestClose={() => back.current()}>
      <GestureHandlerRootView style={{ flex: 1 }}>{page}</GestureHandlerRootView>
    </Modal>
  );
}

function Page({ saved, restored, options, busy, save, close, discard, hostId, backRef }: StudioProps & { backRef: RefObject<() => void> }) {
  const { colors } = useTheme();
  const [draft, setDraft] = useState(() => restored ?? startDraft(saved));
  const [tab, setTab] = useState<StudioTab>("colors");
  const [part, setPart] = useState(-1);
  const [recent, setRecent] = useState<string[]>([]);
  const [market, setMarket] = useState(false);
  const look = draft.look;
  const avatars = useAvatarGenerator(hostId);
  // Set when Save took the look, so leaving doesn't offer it back. Another edit clears it.
  const kept = useRef(false);
  const change = (next: (from: BotkinLook) => BotkinLook) => {
    kept.current = false;
    setDraft((from) => editDraft(from, next(from.look), sameLook));
  };
  const withColor = (from: BotkinLook, hex: string): BotkinLook => {
    const four = [...colorsOf(from)] as FourColors;
    four[part] = hex;
    return { ...from, palette: CUSTOM, colors: four };
  };
  // A valid color code still in its field, which Save takes.
  const [typedColor, setTypedColor] = useState<string>();
  const next = typedColor ? withColor(look, typedColor) : look;
  // A face used here reaches the bot only with the Studio's own Save.
  const flow = useGenerateAvatar({
    available: avatars.available, canRefine: avatars.canRefine, scope: avatars.hostId, generate: avatars.generate, save: avatars.save,
    onSaved: (head) => {
      change((from) => ({ head, palette: "original", ...(options.advanced && from.eyes && { eyes: from.eyes }) }));
      setTab("character");
      showToast("Saved to your characters", "success");
    },
  });
  const changed = !sameLook(next, saved);
  // While it saves, nothing leaves: a save that fails has to find the look still here.
  const back = () => {
    if (flow.shown) flow.close();
    else if (!busy) close();
  };
  useBackLayer("sheet", () => {
    if (flow.shown) flow.close();
    return true;
  }, flow.shown || !!busy);
  useLayoutEffect(() => {
    backRef.current = back;
  });

  const gone = useRef(false);
  const latest = useRef({ draft, saved, discard });
  useLayoutEffect(() => {
    latest.current = { draft, saved, discard };
  });
  const offerBack = () => {
    const { draft, saved, discard } = latest.current;
    if (!kept.current && draft.past.length && !sameLook(draft.look, saved)) discard?.(draft);
  };
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      offerBack();
    };
  }, []);
  const commit = async () => {
    setDraft((from) => editDraft(from, next, sameLook));
    kept.current = true;
    if ((await save(next)) !== false) return;
    kept.current = false;
    // A link took the Studio away while it was saving.
    if (gone.current) offerBack();
  };

  const scale = useSharedValue(1);
  const pop = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const bounce = () => {
    const step = { duration: 140, reduceMotion: ReduceMotion.System };
    scale.value = withSequence(withTiming(1.05, step), withTiming(1, step));
  };
  const pick = (next: BotkinLook) => {
    change(() => next);
    bounce();
  };

  const dragFrom = useRef<BotkinLook | null>(null);
  const drag = {
    onDragStart: () => {
      dragFrom.current ??= latest.current.draft.look;
    },
    onDrag: (hex: string) => {
      kept.current = false;
      setDraft((from) => ({ ...from, look: withColor(from.look, hex) }));
    },
    onDragEnd: (hex: string) => {
      const start = dragFrom.current;
      dragFrom.current = null;
      if (!start) return;
      setDraft((from) => settleDrag({ ...from, look: withColor(from.look, hex) }, start, sameLook));
      setRecent((list) => recentColors(list, hex));
    },
  };

  const shuffle = () => {
    let next = randomLook(options);
    for (let tries = 0; tries < 8 && sameLook(next, look); tries++) next = randomLook(options);
    pick(next);
  };

  // The window decides the arrangement, never the device's name (DESIGN.md, adaptive layout).
  const window = useFaceWindow();
  const { fontScale } = useWindowDimensions();
  const keyboard = useKeyboardState((state) => state.isVisible);
  const safe = safeRect(window);
  const folded = foldPages(window);
  // A tabletop with the keyboard up has no room for two pages.
  const book = folded?.axis === "row" ? folded : null;
  const table = folded?.axis === "column" && !keyboard ? folded : null;
  const side = !!book || (!table && safe.width >= 540 && window.width / window.height > 0.82);
  const short = !side && window.height < 760;
  const low = side && window.height < 560;
  // On its side with the keyboard up, only the bot and what is being typed fit.
  const typing = low && keyboard;
  const bottom = Math.max(0, window.height - safe.y - safe.height);
  // The page fills the window, so it keeps clear of the keyboard by that height. (The library's
  // avoiding view adds nothing on a phone turned on its side.)
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const lift = useAnimatedStyle(() => ({ paddingBottom: Math.abs(keyboardHeight.value) }));
  const panelWidth = book ? book.second.width : side ? Math.max(300, Math.round(safe.width * 0.48)) : safe.width;
  const [stage, setStage] = useState<Box>();
  const [info, setInfo] = useState<Box>();
  const [tall, setTall] = useState<Box>();
  const row = !side && (short || (!!stage && stage.height < 240 * Math.min(1.35, fontScale)));
  const room = stage ?? { width: side ? safe.width - panelWidth : safe.width, height: 330 };
  const size = Math.floor(row
    ? Math.max(116, Math.min(360, room.height - 8, room.width - 36 - (info?.width ?? 150)))
    : Math.max(110, Math.min(360, room.width - 24, room.height - 8 - (typing ? 0 : info?.height ?? 120))));
  // Beside the bot, the name and buttons may have all the width its smallest size leaves.
  const beside = Math.max(room.width * 0.55, room.width - 116 - 36);
  const bodyHeight = side ? (tall?.height ?? 300) : short ? 232 : 268;

  const tap = (event: GestureResponderEvent) => {
    if (flow.shown || !options.advanced) return;
    const { locationX, locationY } = event.nativeEvent;
    const [x, y] = [(locationX / size) * 256, (locationY / size) * 256];
    const { head } = look;
    // A face this phone hasn't downloaded is drawn as another, so the tap reads what is drawn.
    const drawn = resolveLook(look).head;
    // Without the layers, a tap on the eyes still works.
    void partMasks(drawn.id, layersOf(drawn.id)).catch(() => []).then((masks) => {
      const found = partAt(x, y, drawn, maskAlpha(masks));
      if (found < 0 || latest.current.draft.look.head !== head) return;
      haptic.select();
      setTab("colors");
      setPart(found);
      bounce();
    });
  };

  const art = generatedArt(flow, size);
  const made = flow.shown && flow.stage === "result" ? flow.state.tries[flow.state.at] : undefined;
  const drawing = flow.shown && flow.stage === "working" && !flow.state.refining;
  const name = drawing ? "Drawing…" : made ? made.name : headName(look.head);
  const hint = !flow.shown ? (options.advanced ? "Tap a part of your bot to color it" : "") : flow.stage === "working" ? (flow.state.refining ? "Refining…" : "") : made ? "" : "Current look";

  const cancel = <Button title="Cancel" variant="secondary" disabled={busy && !flow.shown} onPress={back} />;
  const undo = <IconButton icon={Undo2} label="Undo" variant="soft" size={TARGET} disabled={!draft.past.length || flow.shown} onPress={() => { kept.current = false; setDraft(undoDraft); bounce(); }} />;
  const keep = <Button title="Save" disabled={!changed || flow.shown} loading={busy} onPress={() => void commit()} />;
  const tabs = !flow.shown && (
    <Segmented
      options={[{ value: "character", label: "Character" }, ...(options.advanced ? [{ value: "eyes" as const, label: "Eyes" }] : []), { value: "colors", label: "Colors" }]}
      value={tab === "eyes" && !options.advanced ? "colors" : tab}
      onChange={(next: StudioTab) => setTab(next)}
      style={{ marginHorizontal: space.lg }}
    />
  );
  const panel = (
    <StudioPanel
      tab={tab === "eyes" && !options.advanced ? "colors" : tab}
      look={look}
      options={options}
      part={part}
      onPart={setPart}
      recent={recent}
      width={panelWidth}
      height={bodyHeight}
      side={side}
      short={short}
      typing={typing}
      yours={avatars.available ? avatars.yours : []}
      onPick={pick}
      onColor={(hex) => {
        setRecent((list) => recentColors(list, hex));
        pick(withColor(look, hex));
      }}
      {...drag}
      onTyped={setTypedColor}
      onGenerate={avatars.available && !busy ? flow.begin : undefined}
      onMore={() => setMarket(true)}
    />
  );

  return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={back}
      style={{ flex: 1, backgroundColor: colors.canvas, paddingTop: safe.y, paddingLeft: safe.x, paddingRight: Math.max(0, window.width - safe.x - safe.width) }}
    >
      <Animated.View style={[{ flex: 1 }, lift]}>
        {/* Over an open fold each control stays on one page. */}
        <View style={{ flexDirection: "row", paddingTop: space.sm, paddingBottom: 6, display: typing ? "none" : "flex" }}>
          <View style={[{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg }, book ? { width: book.first.width } : { flex: 1 }]}>
            {cancel}
            {undo}
            {!book && keep}
          </View>
          {book && <View style={{ width: book.second.width, marginLeft: book.second.x - book.first.x - book.first.width, alignItems: "flex-end", justifyContent: "center", paddingRight: space.lg }}>{keep}</View>}
        </View>
        <View style={{ flex: 1, flexDirection: side ? "row" : "column" }}>
          <View style={[book ? { width: book.first.width, marginRight: book.second.x - book.first.x - book.first.width } : table ? { height: Math.max(136, table.first.y + table.first.height - safe.y - 60), marginBottom: table.second.y - table.first.y - table.first.height } : { flex: 1, minHeight: typing ? 0 : 136 }, side && !keyboard && { paddingBottom: bottom }]}>
            <View onLayout={sizeOf(setStage)} style={{ flex: 1, flexDirection: row ? "row" : "column", alignItems: "center", justifyContent: "center", gap: row ? space.md : 0, overflow: "hidden" }}>
              <Pressable onPress={tap} accessible accessibilityLabel={name + ", preview"} style={{ width: size, height: size }}>
                <Animated.View pointerEvents="none" style={pop}>
                  {art ?? <BotAvatar look={look} size={size} animated />}
                </Animated.View>
              </Pressable>
              <View onLayout={sizeOf(setInfo)} style={{ alignItems: "center", gap: 2, maxWidth: row ? beside : "100%", paddingHorizontal: space.sm, display: typing ? "none" : "flex" }}>
                <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <T variant={row || low ? "title3" : "title1"} numberOfLines={1} style={{ flexShrink: 1 }}>{name}</T>
                  {made && <Badge label="New" tone="success" />}
                </View>
                {!row && !low && <T variant="footnote" color="muted" center numberOfLines={2}>{hint}</T>}
                <View
                  pointerEvents={flow.shown ? "none" : "auto"}
                  accessibilityElementsHidden={flow.shown}
                  importantForAccessibility={flow.shown ? "no-hide-descendants" : "auto"}
                  style={{ flexDirection: row ? "column" : "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center", gap: row ? 6 : space.sm, marginTop: row || low ? 6 : 10, marginBottom: space.sm, opacity: flow.shown ? 0 : 1 }}
                >
                  {avatars.available && <Button title={row && fontScale > 1.3 ? "Generate" : "Generate avatar"} accessibilityLabel="Generate avatar" icon={Sparkles} variant="secondary" disabled={busy} onPress={flow.begin} style={{ alignSelf: "center" }} />}
                  <Button title="Shuffle" icon={Shuffle} variant="secondary" disabled={busy} onPress={shuffle} accessibilityLabel="Shuffle look" style={{ alignSelf: "center" }} />
                </View>
              </View>
            </View>
          </View>
          <View
            style={[
              { backgroundColor: colors.surface, borderTopLeftRadius: 26, borderTopRightRadius: side ? 0 : 26, paddingTop: typing ? space.sm : 14, paddingBottom: keyboard ? space.sm : bottom + 10, gap: space.sm },
              side ? { width: panelWidth } : table ? { flex: 1 } : { flexShrink: 1 },
            ]}
          >
            {side && !typing && tabs}
            {flow.shown ? (
              <View style={side ? { flex: 1 } : { height: bodyHeight, flexShrink: 1 }}>
                <GenerateBody flow={flow} compact={keyboard || short || low} />
              </View>
            ) : side ? (
              <View onLayout={sizeOf(setTall)} style={{ flex: 1 }}>{panel}</View>
            ) : (
              <ScrollView
                style={{ height: bodyHeight, flexGrow: 0, flexShrink: 1 }}
                contentContainerStyle={{ height: bodyHeight }}
                alwaysBounceVertical={false}
                bounces={false}
                overScrollMode="never"
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                {panel}
              </ScrollView>
            )}
            {flow.shown ? <GenerateFooter flow={flow} /> : !side && tabs}
          </View>
        </View>
      </Animated.View>
      <FaceMarket open={market} close={() => setMarket(false)} supported={!!options.capabilities?.includes("downloadable-faces-v1")} select={(head) => change((from) => ({ ...from, head }))} />
    </View>
  );
}

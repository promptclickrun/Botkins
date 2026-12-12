// How this phone draws the app: light or dark, which theme for each, the backdrop, font, text size, control size.
// Every choice applies at once.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import { Check, ChevronsUpDown, Monitor, Moon, PanelBottom, Sun, Tag, Vibrate } from "lucide-react-native";
import { useContext, useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { WrapRows } from "@/ui/List";
import { AGENT_BUBBLE_SWATCHES, contrastInk, isValidHexColor, resolveAgentBubble } from "@/features/chat/agentBubble";
import { useBots, usePart, useSettings } from "@/state/hooks";
import { useSettingsAccess } from "./SettingsGate";
import { ANIMATIONS_TITLE, animationsSubtitle } from "@/state/avatarPrefs";
import { type Prefs, usePrefs } from "@/state/prefs";
import { changeAppearance as setPrefs } from "./changes";
import { ChoiceRow } from "./shared";
import { ThinkingSlider, useThinkingViewport } from "@/features/models/ThinkingSlider";
import { thinkingStyles } from "@/features/models/thinkingScene";
import { BACKDROPS, type BackdropDef, BackdropLayer, BotAvatar, brand, type Colors, DEFAULT_FONT, Field, type FontId, fontsFor, Glass, Group, IconTile, Label, Page, radius, Row, Segmented, Slider, space, T, Tap, TEXT_SIZES, THEMES, type ThemeDef, themeById, tint, useTheme } from "@/ui";

const MODES: { value: Prefs["mode"]; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];
const CONTROL_SIZES: { value: Prefs["controlSize"]; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "regular", label: "Regular" },
  { value: "large", label: "Large" },
];

const MOCK = { width: 58, height: 96 };

/** A tiny phone screen in a theme: a title, a row of bots, two list lines and the action color. */
function Screenlet({ colors }: { colors: Colors }) {
  const line = (width: `${number}%`, color: string) => <View style={{ width, height: 3, borderRadius: 2, backgroundColor: color }} />;
  return (
    <View style={{ width: MOCK.width, height: MOCK.height, backgroundColor: colors.canvas, padding: 7, gap: 6 }}>
      {line("55%", colors.ink)}
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {[0, 1, 2].map((index) => (
          <View key={index} style={{ width: 11, height: 11, borderRadius: 6, backgroundColor: index === 0 ? colors.primary : colors.lineStrong }} />
        ))}
      </View>
      <View style={{ gap: 4, padding: 4, borderRadius: 4, backgroundColor: colors.surface }}>
        {line("80%", colors.muted)}
        {line("60%", colors.lineStrong)}
      </View>
      <View style={{ marginTop: "auto", height: 9, borderRadius: 5, backgroundColor: colors.primary }} />
    </View>
  );
}

function ModeCard({ value, label, selected }: { value: Prefs["mode"]; label: string; selected: boolean }) {
  const { colors, dark: isDark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const light = usePrefs((prefs) => themeById(prefs.lightTheme).light);
  const dark = usePrefs((prefs) => themeById(prefs.darkTheme).dark);
  const half = MOCK.width / 2;
  const body = (
    <>
      <View style={{ flexDirection: "row", borderRadius: 10, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
        {value === "system" ? (
          <>
            <View style={{ width: half, overflow: "hidden" }}>
              <Screenlet colors={light} />
            </View>
            <View style={{ width: half, overflow: "hidden" }}>
              <View style={{ marginLeft: -half }}>
                <Screenlet colors={dark} />
              </View>
            </View>
          </>
        ) : (
          <Screenlet colors={value === "light" ? light : dark} />
        )}
      </View>
      <T variant="subhead" weight="600" color={selected ? "accentText" : "ink"} center>
        {label}
      </T>
    </>
  );
  if (hasBackdrop) {
    return (
      <Tap
        onPress={() => setPrefs({ mode: value })}
        feel="select"
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        accessibilityLabel={label}
        style={{ flex: 1 }}
      >
        <Glass
          interactive
          tintColor={tint(colors.surface, isDark ? 0.3 : 0.44)}
          style={{
            alignItems: "center",
            gap: space.sm,
            paddingVertical: space.md,
            borderRadius: radius.lg,
            overflow: "hidden",
            borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
            borderColor: selected ? colors.accent : undefined,
          }}
        >
          {body}
        </Glass>
      </Tap>
    );
  }
  return (
    <Tap
      onPress={() => setPrefs({ mode: value })}
      feel="select"
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={label}
      style={{ flex: 1, alignItems: "center", gap: space.sm, paddingVertical: space.md, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 2, borderColor: selected ? colors.accent : "transparent" }}
    >
      {body}
    </Tap>
  );
}

const ORB = 44;

/** A theme's light or dark look as a small round swatch: its page, a card, and its action color. */
function Orb({ theme, half, selected }: { theme: ThemeDef; half: "light" | "dark"; selected: boolean }) {
  const { colors } = useTheme();
  const look = theme[half];
  const Icon = half === "light" ? Sun : Moon;
  return (
    <Tap
      onPress={() => setPrefs(half === "light" ? { lightTheme: theme.id, themePicked: true } : { darkTheme: theme.id, themePicked: true })}
      feel="select"
      sink={0.92}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={theme.name + ", " + half}
      style={{ padding: 3, borderRadius: ORB, borderWidth: 2, borderColor: selected ? colors.accent : "transparent" }}
    >
      <View style={{ width: ORB, height: ORB, borderRadius: ORB / 2, overflow: "hidden", backgroundColor: look.canvas, borderWidth: StyleSheet.hairlineWidth, borderColor: look.lineStrong }}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: ORB * 0.42, backgroundColor: look.surface }} />
        <View style={{ position: "absolute", left: ORB / 2 - 8, top: ORB * 0.58 - 8, width: 16, height: 16, borderRadius: 8, backgroundColor: look.primary }} />
      </View>
      {selected && (
        <View style={{ position: "absolute", right: -4, bottom: -4, width: 20, height: 20, borderRadius: 10, backgroundColor: colors.accent, borderWidth: 2, borderColor: colors.surface, alignItems: "center", justifyContent: "center" }}>
          <Icon size={10} color={colors.onAccent} strokeWidth={2.8} />
        </View>
      )}
    </Tap>
  );
}

/** One theme: tap the card for both halves, or one swatch for just that half. */
function ThemeCard({ theme }: { theme: ThemeDef }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const lightOn = usePrefs((prefs) => prefs.lightTheme === theme.id);
  const darkOn = usePrefs((prefs) => prefs.darkTheme === theme.id);
  const body = (
    <>
      <Tap
        onPress={() => setPrefs({ lightTheme: theme.id, darkTheme: theme.id, themePicked: true })}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityRole="radio"
        accessibilityState={{ checked: lightOn && darkOn }}
        accessibilityLabel={theme.name}
        accessibilityHint="Uses it in light and dark"
        style={StyleSheet.absoluteFill}
      />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Orb theme={theme} half="light" selected={lightOn} />
        <Orb theme={theme} half="dark" selected={darkOn} />
      </View>
      <View pointerEvents="none">
        <T variant="footnote" weight="600" color={lightOn || darkOn ? "ink" : "muted"}>
          {theme.name}
        </T>
      </View>
    </>
  );
  if (hasBackdrop) {
    return (
      <Glass
        tintColor={tint(colors.surface, dark ? 0.3 : 0.44)}
        style={{ flex: 1, borderRadius: radius.lg, paddingTop: space.md, paddingBottom: space.sm, alignItems: "center", gap: 6, overflow: "hidden" }}
      >
        {body}
      </Glass>
    );
  }
  return (
    <View style={{ flex: 1, borderRadius: radius.lg, backgroundColor: colors.surface, paddingTop: space.md, paddingBottom: space.sm, alignItems: "center", gap: 6 }}>
      {body}
    </View>
  );
}

/** One selectable backdrop card: live miniature preview with a floating glass pill over it, label, and selection badge. */
function BackdropCard({ choice, selected }: { choice: BackdropDef; selected: boolean }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const cardBody = (
    <>
      <View
        style={{
          height: 76,
          borderRadius: radius.md,
          overflow: "hidden",
          backgroundColor: colors.canvas,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.lineStrong,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <BackdropLayer backdrop={choice.id} preview />
        {/* Tiny floating glass pill preview refracting the backdrop underneath */}
        <Glass
          glassEffectStyle="clear"
          tintColor={dark ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.58)"}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: radius.pill,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            overflow: "hidden",
          }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent }} />
          <View style={{ width: 34, height: 4, borderRadius: 2, backgroundColor: dark ? "rgba(255,255,255,0.82)" : "rgba(15,23,42,0.72)" }} />
        </Glass>
        {selected && (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 6,
              right: 6,
              width: 22,
              height: 22,
              borderRadius: 11,
              backgroundColor: colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Check size={13} color={colors.onAccent} strokeWidth={3} />
          </View>
        )}
      </View>
      <View style={{ gap: 1, paddingHorizontal: 2 }}>
        <T variant="subhead" weight="600" color={selected ? "accentText" : "ink"}>
          {choice.name}
        </T>
        <T variant="caption" color="muted">
          {choice.subtitle}
        </T>
      </View>
    </>
  );

  if (hasBackdrop) {
    return (
      <Tap
        onPress={() => setPrefs({ backdrop: choice.id })}
        feel="select"
        sink={0.97}
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        accessibilityLabel={choice.name}
        accessibilityHint={choice.subtitle}
        style={{ flex: 1 }}
      >
        <Glass
          interactive
          tintColor={tint(colors.surface, dark ? 0.3 : 0.44)}
          style={{
            padding: space.sm,
            gap: space.sm,
            borderRadius: radius.lg,
            overflow: "hidden",
            borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
            borderColor: selected ? colors.accent : undefined,
          }}
        >
          {cardBody}
        </Glass>
      </Tap>
    );
  }

  return (
    <Tap
      onPress={() => setPrefs({ backdrop: choice.id })}
      feel="select"
      sink={0.97}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={choice.name}
      accessibilityHint={choice.subtitle}
      style={{
        flex: 1,
        padding: space.sm,
        gap: space.sm,
        borderRadius: radius.lg,
        backgroundColor: colors.surface,
        borderWidth: 2,
        borderColor: selected ? colors.accent : "transparent",
      }}
    >
      {cardBody}
    </Tap>
  );
}

const AGENT_MESSAGES: { value: Prefs["agentMessages"]; label: string }[] = [
  { value: "canvas", label: "Canvas" },
  { value: "bubbles", label: "Bubbles" },
];

/** A short chat at the chosen text size and agent message style. */
function TextPreview() {
  const { colors, dark } = useTheme();
  const meta = usePart("meta");
  const bot = useBots().find(bot => !bot.hostId || bot.hostId === meta?.serverId);
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const bubble = resolveAgentBubble(undefined, agentBubbleColor, colors.surface, colors.ink);
  const content = (
    <>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        {bot && <BotAvatar bot={bot} size={32} still badge={false} />}
        <View style={{ flex: 1, gap: 4 }}>
          <T variant="name" color="accentText">{bot?.name || "Botkins"}</T>
          {agentMessages === "bubbles" ? (
            <View
              style={{
                alignSelf: "flex-start",
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderRadius: 18,
                borderTopLeftRadius: 6,
                backgroundColor: bubble.backgroundColor,
                ...(!bubble.isCustom ? { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : null),
              }}
            >
              <T variant="body" style={{ color: bubble.textColor }}>
                Your plan for today is ready.
              </T>
            </View>
          ) : (
            <T variant="body">Your plan for today is ready.</T>
          )}
        </View>
      </View>
      <View style={{ alignSelf: "flex-end", maxWidth: "80%", paddingHorizontal: 14, paddingVertical: 9, borderRadius: radius.lg, backgroundColor: colors.bubble }}>
        <T variant="callout" color="onBubble">
          Thanks, looks good.
        </T>
      </View>
    </>
  );
  if (hasBackdrop) {
    return (
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ overflow: "hidden", borderRadius: radius.lg }}>
        <BackdropLayer preview />
        <Glass tintColor={tint(colors.surface, dark ? 0.3 : 0.44)} style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, overflow: "hidden" }}>
          {content}
        </Glass>
      </View>
    );
  }
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface }}>
      {content}
    </View>
  );
}

const pairs = <V,>(items: V[]) => Array.from({ length: Math.ceil(items.length / 2) }, (_, index) => items.slice(index * 2, index * 2 + 2));

const FONTS = fontsFor(Platform.OS);

/** The font the app is read in: a row that opens the phone's own menu of the faces it has. */
function FontMenu() {
  const { colors } = useTheme();
  const font = usePrefs((prefs) => prefs.font);
  const current = FONTS.find((option) => option.id === font) ?? FONTS.find((option) => option.id === DEFAULT_FONT)!;
  return (
    <MenuView
      actions={FONTS.map((option) => ({ id: option.id, title: option.name, state: option.id === current.id ? "on" : "off" }))}
      onPressAction={({ nativeEvent }) => setPrefs({ font: nativeEvent.event as FontId, fontPicked: true })}
      isAnchoredToRight
    >
      <View accessible accessibilityRole="button" accessibilityLabel={"Font, " + current.name} accessibilityHint="Opens the choices">
        <Row title="Font" value={current.name} trailing={<ChevronsUpDown size={16} color={colors.faint} strokeWidth={2.2} />} />
      </View>
    </MenuView>
  );
}

const MAIN_CHAT: { value: "brief" | "carousel" | "list"; label: string }[] = [
  { value: "brief", label: "Brief" },
  { value: "carousel", label: "Carousel" },
  { value: "list", label: "List" },
];

export function ThinkingStyle() {
  const thinkingStyle = usePrefs(prefs => prefs.thinkingStyle);
  const [effort, setEffort] = useState("medium");
  const viewport = useThinkingViewport();
  return <Page title="Thinking style" onScroll={viewport.measure} onViewportChange={viewport.measure}>
    <ThinkingSlider label="Thinking preview" viewport={viewport} levels={["none", "low", "medium", "high", "xhigh"]} value={effort}
      bot={{ id: "preview", look: { head: "dune", palette: "original" } }} onChange={setEffort} />
    <Group>{thinkingStyles.map(({ id, name }) => <ChoiceRow key={id} title={name} selected={thinkingStyle === id} onPress={() => setPrefs({ thinkingStyle: id })} />)}</Group>
    <T variant="footnote" color="muted">Try the slider here without changing your model.</T>
  </Page>;
}

function AccentPicker() {
  const { dark, colors } = useTheme();
  const accent = usePrefs(prefs => prefs.accentTheme);
  return <View>
    <Label>Accent on this phone</Label>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }} accessibilityRole="radiogroup">
      <Tap accessibilityRole="radio" accessibilityState={{ checked: !accent }} accessibilityLabel="Theme accent" onPress={() => setPrefs({ accentTheme: undefined })}
        style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: accent ? colors.surface : colors.accent }}>
        <T variant="footnote" color={accent ? "ink" : "onAccent"}>Theme</T>
      </Tap>
      {THEMES.map(theme => {
        const palette = dark ? theme.dark : theme.light;
        return <Tap key={theme.id} accessibilityRole="radio" accessibilityState={{ checked: accent === theme.id }} accessibilityLabel={theme.name + " accent"}
          onPress={() => setPrefs({ accentTheme: theme.id })} style={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}>
          <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: palette.accent, alignItems: "center", justifyContent: "center" }}>
            {accent === theme.id && <Check size={18} strokeWidth={3} color={palette.onAccent} />}
          </View>
        </Tap>;
      })}
    </View>
  </View>;
}

export default function Appearance() {
  const { colors } = useTheme();
  const narrow = useContext(WrapRows);
  const mode = usePrefs((prefs) => prefs.mode);
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const textSize = usePrefs((prefs) => prefs.textSize);
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const controlSize = usePrefs((prefs) => prefs.controlSize);
  const haptics = usePrefs((prefs) => prefs.haptics);
  const nameTag = usePrefs((prefs) => prefs.nameTag);
  const mainChat = usePrefs((prefs) => prefs.mainChat);
  const avatarAnimations = usePrefs((prefs) => prefs.avatarAnimations);
  const thinkingStyle = usePrefs((prefs) => prefs.thinkingStyle);
  const paired = !!useSettings();
  const { owner } = useSettingsAccess();
  const computerName = usePart("meta")?.name?.trim();
  const fixed = { maxFontSizeMultiplier: 1 } as const;
  const backdropName = BACKDROPS.find((choice) => choice.id === backdrop)?.name ?? "Clean";
  const [hexDraft, setHexDraft] = useState(agentBubbleColor === "theme" ? "" : agentBubbleColor.toUpperCase());

  useEffect(() => {
    setHexDraft(agentBubbleColor === "theme" ? "" : agentBubbleColor.toUpperCase());
  }, [agentBubbleColor]);

  const onHexChange = (value: string) => {
    setHexDraft(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setPrefs({ agentBubbleColor: "theme" });
      return;
    }
    const candidate = trimmed.startsWith("#") ? trimmed : "#" + trimmed;
    if (isValidHexColor(candidate)) setPrefs({ agentBubbleColor: candidate.toLowerCase() });
  };

  return (
    <Page title="Appearance" quietLink>
      {/* The live preview: every choice below shows here as it is made. */}
      <View style={{ gap: space.xs }}>
        <TextPreview />
        <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"], paddingHorizontal: space.xs }} accessibilityLabel={"Preview: " + backdropName + " backdrop, " + (agentMessages === "bubbles" ? "bubbles" : "canvas") + ", text size " + textSize}>
          {backdropName + " · " + (agentMessages === "bubbles" ? "Bubbles" : "Canvas") + " · " + textSize + " pt"}
        </T>
      </View>

      <View>
        <Label>Mode</Label>
        {narrow ? <Group>{MODES.map(choice => <ChoiceRow key={choice.value} title={choice.label} selected={choice.value === mode} onPress={() => setPrefs({ mode: choice.value })} />)}</Group> : <View style={{ flexDirection: "row", gap: space.md }} accessibilityRole="radiogroup">
          {MODES.map((choice) => (
            <ModeCard key={choice.value} value={choice.value} label={choice.label} selected={choice.value === mode} />
          ))}
        </View>}
      </View>

      <AccentPicker />
      <Group><Row title="Thinking style" titleLines={0} value={thinkingStyles.find(style => style.id === thinkingStyle)?.name} chevron onPress={() => router.push("/settings/thinking-style")} /></Group>

      <View>
        <Label>Theme</Label>
        <View style={{ gap: space.md }}>
          {pairs(THEMES).map((row) => (
            <View key={row[0].id} style={{ flexDirection: "row", gap: space.md }}>
              {row.map((theme) => (
                <ThemeCard key={theme.id} theme={theme} />
              ))}
              {row.length === 1 && <View style={{ flex: 1 }} />}
            </View>
          ))}
        </View>
      </View>

      <View>
        <Label>Backdrop</Label>
        <View style={{ gap: space.md }} accessibilityRole="radiogroup">
          {pairs(BACKDROPS).map((row) => (
            <View key={row[0].id} style={{ flexDirection: "row", gap: space.md }}>
              {row.map((choice) => (
                <BackdropCard key={choice.id} choice={choice} selected={choice.id === backdrop} />
              ))}
              {row.length === 1 && <View style={{ flex: 1 }} />}
            </View>
          ))}
        </View>
      </View>

      <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Text</Label>
        <Group>
          <FontMenu />
        </Group>
        <Slider
          value={textSize}
          min={TEXT_SIZES.min}
          max={TEXT_SIZES.max}
          onChange={(next) => setPrefs({ textSize: next, textSizePicked: true })}
          label="Text size"
          start={
            <T variant="footnote" weight="600" color="muted" style={{ fontSize: 13, lineHeight: 18 }} {...fixed}>
              A
            </T>
          }
          end={
            <T variant="title2" style={{ fontSize: 22, lineHeight: 28 }} {...fixed}>
              A
            </T>
          }
        />
      </View>

      <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Agent messages</Label>
        {narrow ? <Group>{AGENT_MESSAGES.map(choice => <ChoiceRow key={choice.value} title={choice.label} selected={agentMessages === choice.value} onPress={() => setPrefs({ agentMessages: choice.value })} />)}</Group>
          : <Segmented options={AGENT_MESSAGES} value={agentMessages} onChange={(next) => setPrefs({ agentMessages: next })} />}
        {agentMessages === "bubbles" && (
          <Group>
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md }}>
              <View style={{ gap: 2 }}>
                <T variant="body">Default bubble color</T>
                <T variant="footnote" color="muted">
                  Used unless an agent sets its own bubble color.
                </T>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <Tap
                  onPress={() => setPrefs({ agentBubbleColor: "theme" })}
                  feel="select"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: agentBubbleColor === "theme" }}
                  accessibilityLabel="Theme default color"
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 12,
                    borderRadius: radius.pill,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: colors.sunken,
                    borderWidth: 2,
                    borderColor: agentBubbleColor === "theme" ? colors.accent : "transparent",
                  }}
                >
                  <T variant="footnote" weight="600">
                    Theme
                  </T>
                </Tap>
                {AGENT_BUBBLE_SWATCHES.map((swatch) => {
                  const selected = agentBubbleColor.toLowerCase() === swatch.hex.toLowerCase();
                  return (
                    <Tap
                      key={swatch.hex}
                      onPress={() => setPrefs({ agentBubbleColor: swatch.hex })}
                      feel="select"
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={swatch.name}
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 22,
                        backgroundColor: swatch.hex,
                        alignItems: "center",
                        justifyContent: "center",
                        borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
                        borderColor: selected ? colors.ink : "rgba(0,0,0,0.16)",
                      }}
                    >
                      {selected && <Check size={15} color={contrastInk(swatch.hex)} strokeWidth={2.8} />}
                    </Tap>
                  );
                })}
              </View>
              <Field
                label="Custom hex"
                value={hexDraft}
                onChangeText={onHexChange}
                placeholder="#2563EB (leave blank for Theme)"
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={7}
              />
            </View>
          </Group>
        )}
      </View>

      <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Controls</Label>
        {narrow ? <Group>{CONTROL_SIZES.map(choice => <ChoiceRow key={choice.value} title={choice.label} selected={controlSize === choice.value} onPress={() => setPrefs({ controlSize: choice.value })} />)}</Group>
          : <Segmented options={CONTROL_SIZES} value={controlSize} onChange={(next) => setPrefs({ controlSize: next })} />}
      </View>

      <Group>
        <Row
          title={ANIMATIONS_TITLE}
          subtitle={animationsSubtitle(avatarAnimations)}
          toggled={avatarAnimations}
          onToggle={(next) => setPrefs({ avatarAnimations: next })}
        />
        <Row leading={<IconTile icon={Vibrate} color={brand.rose} />} title="Haptics" toggled={haptics} onToggle={(next) => setPrefs({ haptics: next })} />
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
          <T variant="body">Start screen</T>
          {narrow ? MAIN_CHAT.map(choice => <ChoiceRow key={choice.value} title={choice.label} selected={mainChat === choice.value} onPress={() => setPrefs({ mainChat: choice.value })} />)
            : <Segmented options={MAIN_CHAT} value={mainChat} onChange={(next) => setPrefs({ mainChat: next })} />}
          <T variant="footnote" color="muted">
            {mainChat === "brief" ? "Opens on Needs you with your team and current work." : mainChat === "carousel" ? "Opens on a bot's chat, with your bots in a row above." : "Opens on your list of bots."}
          </T>
        </View>
        <Row
          leading={<IconTile icon={Tag} color={brand.rose} />}
          title="Name tag"
          subtitle={nameTag ? "Bot names stay visible in the row" : "Shows while you change bots, then fades"}
          subtitleLines={2}
          toggled={nameTag}
          onToggle={(next) => setPrefs({ nameTag: next })}
        />
        <Row leading={<IconTile icon={PanelBottom} color={brand.rose} />} title="Tabs" subtitle="Their order in the bar" chevron onPress={() => router.push("/settings/tabs" as Href)} />
      </Group>

      {paired && owner && (
        <Group>
          <Row leading={<IconTile icon={Monitor} color={brand.tide} />} title={(computerName || "Your computer") + "'s app"} subtitle="Its theme, text and side menu" chevron onPress={() => router.push("/settings/window" as Href)} />
        </Group>
      )}
    </Page>
  );
}

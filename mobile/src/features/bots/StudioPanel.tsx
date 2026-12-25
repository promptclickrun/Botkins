// The controls of Bot Studio, in a panel of a fixed height: Character, Eyes and Colors. The big bot
// is the caller's. On a phone nothing here scrolls up or down unless the panel is squeezed; rows
// scroll sideways. `options.advanced` is a computer with "looks-v2": only then are eyes, parts and
// colors of the person's own on offer, because an older computer refuses to save them.
import { Plus, Sparkles } from "lucide-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { Platform, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { availableHeads, type BotkinLook, colorsOf, CUSTOM, EYES, KIT_PALETTES, layersOf, type LookOptions, resolveLook } from "@/data/botLook";
import { useFaces } from "@/data/downloadedFaces";
import { type FourColors, parseHex, TEMPLATES, templateOf } from "@/data/lookTemplates";
import { BotAvatar, T, Tap, useTheme } from "@/ui";
import { PARTS, swatchesFor } from "../../../../desktop/src/shared/botStudio";
import { ColorSliders } from "./ColorSliders";

export type StudioTab = "character" | "eyes" | "colors";
export const TARGET = Platform.OS === "android" ? 48 : 44;

export type StudioPanelProps = {
  tab: StudioTab;
  look: BotkinLook;
  options: LookOptions;
  /** The part whose color is open, as an index of PARTS; -1 shows the ready-made sets. */
  part: number;
  onPart: (part: number) => void;
  /** The colors used last, newest first. */
  recent: readonly string[];
  width: number;
  height: number;
  /** The panel sits beside the bot: grids wrap and scroll down. */
  side: boolean;
  short: boolean;
  /** There is room for nothing but the color code being typed. */
  typing: boolean;
  yours: readonly { id: string; name: string }[];
  onPick: (look: BotkinLook) => void;
  /** A swatch or a typed color for the open part. */
  onColor: (hex: string) => void;
  onDragStart: () => void;
  onDrag: (hex: string) => void;
  onDragEnd: (hex: string) => void;
  /** The valid color code being typed, or nothing. */
  onTyped: (hex?: string) => void;
  onGenerate?: () => void;
  onMore: () => void;
};

/** A layer the character doesn't have takes no color, so it isn't offered. Eyes are always drawn. */
function partsOf(head: string) {
  const layers = layersOf(head);
  return [layers?.shell != null, layers?.accent != null, layers?.paper != null, true];
}

export function StudioPanel(props: StudioPanelProps) {
  if (props.tab === "character") return <Characters {...props} />;
  if (props.tab === "eyes") return <Eyes {...props} />;
  return <Colors {...props} />;
}

type Cell = { key: string; name: string; label?: string; selected?: boolean; onPress: () => void; art: (size: number) => ReactNode };

/** Two rows that scroll sideways; beside the bot, a wrapping grid that scrolls down. */
function Grid({ cells, per, width, height, side, max }: { cells: Cell[]; per: number; width: number; height: number; side: boolean; max: number }) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  const label = Math.ceil(17 * Math.min(1.35, fontScale));
  const columns = side ? Math.max(2, Math.floor((width - 32) / 90)) : per;
  const cellWidth = Math.floor((width - 32) / columns);
  const cellHeight = side ? 100 + label : Math.floor(height / 2);
  const size = Math.max(32, Math.min(max, cellWidth - 14, cellHeight - label - 16));
  const cell = (item: Cell) => (
    <Tap
      key={item.key}
      onPress={item.onPress}
      feel="select"
      sink={0.94}
      accessibilityLabel={item.label ?? item.name}
      accessibilityState={{ selected: !!item.selected }}
      style={{ width: cellWidth, height: cellHeight, alignItems: "center", justifyContent: "center", gap: 2 }}
    >
      <View style={{ padding: 3, borderRadius: 20, borderWidth: 3, borderColor: item.selected ? colors.ink : "transparent" }}>{item.art(size)}</View>
      <T variant="caption" color={item.selected ? "ink" : "muted"} weight={item.selected ? "700" : "600"} numberOfLines={1}>
        {item.name}
      </T>
    </Tap>
  );
  if (side) {
    return (
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ flexDirection: "row", flexWrap: "wrap", paddingHorizontal: 16 }}>
        {cells.map(cell)}
      </ScrollView>
    );
  }
  const pairs = Array.from({ length: Math.ceil(cells.length / 2) }, (_, i) => cells.slice(i * 2, i * 2 + 2));
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16 }}>
      {pairs.map((pair) => (
        <View key={pair[0].key} style={{ width: cellWidth, height }}>
          {pair.map(cell)}
        </View>
      ))}
    </ScrollView>
  );
}

function Round({ size, children }: { size: number; children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>{children}</View>;
}

function Characters({ look, options, yours, width, height, side, onPick, onGenerate, onMore }: StudioPanelProps) {
  const { colors } = useTheme();
  const installed = useFaces();
  const faces = [...yours, ...availableHeads(options.capabilities, installed)];
  const cells: Cell[] = [
    ...(onGenerate ? [{ key: "generate", name: "Generate", label: "Generate a character", onPress: onGenerate, art: (size: number) => <Round size={size}><Sparkles size={24} color={colors.ink} /></Round> }] : []),
    ...faces.map((head) => ({
      key: head.id,
      name: head.name,
      selected: head.id === look.head,
      onPress: () => onPick({ ...look, head: head.id }),
      art: (size: number) => <BotAvatar look={{ ...look, head: head.id }} size={size} still />,
    })),
    { key: "more", name: "Get more", label: "Get more characters", onPress: onMore, art: (size: number) => <Round size={size}><Plus size={26} color={colors.ink} /></Round> },
  ];
  return <Grid cells={cells} per={4.4} width={width} height={height} side={side} max={78} />;
}

function Eyes({ look, width, height, side, onPick }: StudioPanelProps) {
  const cells = EYES.map((eyes) => ({
    key: eyes.id,
    name: eyes.name,
    label: eyes.name + " eyes",
    selected: (look.eyes ?? "oval") === eyes.id,
    onPress: () => onPick({ ...look, eyes: eyes.id === "oval" ? undefined : eyes.id }),
    art: (size: number) => <BotAvatar look={{ ...look, eyes: eyes.id }} size={size} still />,
  }));
  return <Grid cells={cells} per={3} width={width} height={height} side={side} max={92} />;
}

function Colors(props: StudioPanelProps) {
  const { look, options, part, onPart, recent, width, height, side, short, typing, onPick, onColor, onTyped } = props;
  const { colors } = useTheme();
  const four = colorsOf(look);
  const has = partsOf(resolveLook(look).head.id);
  const open = options.advanced && part >= 0 && has[part] ? part : -1;
  const custom = look.palette === CUSTOM;
  const template = custom ? templateOf(look.colors)?.id : undefined;
  const eyes = look.eyes && { eyes: look.eyes };

  const sets: Cell[] = [
    ...KIT_PALETTES.map((palette) => ({
      key: palette.id,
      name: palette.name,
      selected: !custom && palette.id === look.palette,
      onPress: () => onPick({ head: look.head, palette: palette.id, ...eyes }),
      art: (size: number) => <BotAvatar look={{ head: look.head, palette: palette.id, ...eyes }} size={size} still />,
    })),
    ...(options.advanced
      ? TEMPLATES.map((item) => {
          const made = { head: look.head, palette: CUSTOM, colors: [...item.colors] as FourColors, ...eyes };
          return { key: item.id, name: item.name, selected: template === item.id, onPress: () => onPick(made), art: (size: number) => <BotAvatar look={made} size={size} still /> };
        })
      : []),
  ];

  if (!options.advanced) {
    return (
      <View style={{ flex: 1 }}>
        <Grid cells={sets} per={4.4} width={width} height={height - 56} side={side} max={66} />
        <T variant="footnote" color="muted" center style={{ paddingHorizontal: 16, paddingTop: 8 }}>
          Update Botkins on your computer for eyes and your own colors
        </T>
      </View>
    );
  }

  const chips = [{ index: -1, name: "Sets" }, ...PARTS.map((name, index) => ({ index, name })).filter(({ index }) => has[index])];
  return (
    <View style={{ flex: 1 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, display: typing ? "none" : "flex" }} contentContainerStyle={{ flexGrow: 1, gap: 4, paddingHorizontal: 10 }}>
        {chips.map((chip) => {
          const on = chip.index === open;
          return (
            <Tap
              key={chip.name}
              onPress={() => onPart(chip.index)}
              feel="select"
              sink={0.95}
              accessibilityRole="radio"
              accessibilityLabel={chip.index < 0 ? "Color sets" : chip.name + " color, " + four[chip.index].slice(1).toUpperCase()}
              accessibilityState={{ selected: on, checked: on }}
              style={{ flexGrow: 1, minHeight: TARGET, paddingHorizontal: 6, borderRadius: TARGET / 2, borderWidth: 2, borderColor: on ? colors.ink : colors.line, backgroundColor: on ? colors.sunken : "transparent", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 }}
            >
              {chip.index >= 0 && !side && <View style={{ width: 13, height: 13, borderRadius: 7, backgroundColor: four[chip.index], borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }} />}
              <T variant="footnote" weight="700" numberOfLines={1} maxFontSizeMultiplier={1.3}>
                {chip.name}
              </T>
            </Tap>
          );
        })}
      </ScrollView>
      {open < 0 ? (
        <View style={{ flex: 1, paddingTop: 8 }}>
          <Grid cells={sets} per={4.4} width={width} height={height - TARGET - 8} side={side} max={66} />
        </View>
      ) : (
        <Body side={side}>
          <Swatches key={"swatches" + open} name={PARTS[open]} value={four[open]} swatches={swatchesFor(open, recent)} side={side} typing={typing} onColor={onColor} onTyped={onTyped} />
          {!typing && <ColorSliders key={"sliders" + open} label={PARTS[open]} value={four[open]} short={short} onStart={props.onDragStart} onChange={props.onDrag} onEnd={props.onDragEnd} />}
        </Body>
      )}
    </View>
  );
}

/** Beside the bot the swatches wrap, so the part's colors scroll; below it they fit. */
function Body({ side, children }: { side: boolean; children: ReactNode }) {
  if (!side) return <View>{children}</View>;
  return (
    <ScrollView showsVerticalScrollIndicator={false} style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
      {children}
    </ScrollView>
  );
}

function Swatches({ name, value, swatches, side, typing, onColor, onTyped }: { name: string; value: string; swatches: readonly string[]; side: boolean; typing: boolean; onColor: (hex: string) => void; onTyped: (hex?: string) => void }) {
  const { colors } = useTheme();
  const items = (
    <>
      {(typing ? [] : swatches).map((hex) => {
        const on = hex === value;
        return (
          <Tap
            key={hex}
            onPress={() => onColor(hex)}
            feel="select"
            sink={0.9}
            accessibilityRole="radio"
            accessibilityLabel={name + " color " + hex.slice(1).toUpperCase()}
            accessibilityState={{ selected: on, checked: on }}
            style={{ width: TARGET + 2, height: TARGET + 2, alignItems: "center", justifyContent: "center" }}
          >
            <View style={{ width: 44, height: 44, borderRadius: 22, borderWidth: 3, borderColor: on ? colors.ink : "transparent", alignItems: "center", justifyContent: "center" }}>
              <View style={{ width: on ? 32 : 36, height: on ? 32 : 36, borderRadius: 18, backgroundColor: hex, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }} />
            </View>
          </Tap>
        );
      })}
      <ColorCode name={name} value={value} onEnter={onColor} onTyped={onTyped} />
    </>
  );
  if (side) return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", paddingHorizontal: 10, paddingVertical: 4 }}>{items}</View>;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }} contentContainerStyle={{ alignItems: "center", paddingHorizontal: 10, paddingTop: 6 }}>
      {items}
    </ScrollView>
  );
}

/** The color code at the end of the swatches. Only an edited one counts: Done applies it, and Save takes it. */
function ColorCode({ name, value, onEnter, onTyped }: { name: string; value: string; onEnter: (hex: string) => void; onTyped: (hex?: string) => void }) {
  const { colors, dark, type } = useTheme();
  const [typed, setTyped] = useState<string>();
  const [over, setOver] = useState(value);
  // Another color arrived (a swatch, a slider, Undo): what was typed over the old one goes.
  if (over !== value) {
    setOver(value);
    setTyped(undefined);
  }
  const hex = typed === undefined ? null : parseHex(typed);
  useEffect(() => {
    onTyped(hex ?? undefined);
    return () => onTyped(undefined);
  }, [hex, onTyped]);
  return (
    <TextInput
      value={typed ?? value.toUpperCase()}
      onChangeText={setTyped}
      onEndEditing={() => {
        setTyped(undefined);
        if (hex && hex !== value) onEnter(hex);
      }}
      autoCapitalize="characters"
      autoCorrect={false}
      spellCheck={false}
      maxLength={7}
      returnKeyType="done"
      keyboardAppearance={dark ? "dark" : "light"}
      selectionColor={colors.accent}
      maxFontSizeMultiplier={1.2}
      accessibilityLabel={name + " color code"}
      accessibilityHint="Six digits, like C75E35"
      style={[type.mono, { color: colors.ink, width: 104, height: TARGET, marginLeft: 6, padding: 0, textAlign: "center", borderRadius: TARGET / 2, borderWidth: 2, borderColor: colors.line }]}
    />
  );
}

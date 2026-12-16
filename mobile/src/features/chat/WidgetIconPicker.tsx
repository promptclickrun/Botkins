import { MenuView } from "@react-native-menu/menu";
import { Ban, Check, ChevronDown, Search } from "lucide-react-native";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { Alert, FlatList, Keyboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { Button, Field, LoadingGrid, radius, space, T, Tap, useTheme } from "@/ui";
import { luminance } from "@/ui/themes";
import type { WidgetDraft, WidgetIcon } from "../../../../desktop/src/shared/homeWidgets";
import {
  clearIconNotice, iconLabel, iconPlacements, iconSizes, iconSwatches, initialIcon, loadIconCatalog,
  placements, selectIcon, weights, type IconCatalog, type IconPickerProps,
} from "../../../../desktop/src/shared/widgetIconPicker";

function Menu<V extends string>({ title, value, values, label, change }: {
  title: string; value: V; values: readonly V[]; label: (item: V) => string; change: (item: V) => void;
}) {
  const { colors } = useTheme();
  return <MenuView title={title} isAnchoredToRight actions={values.map(id => ({ id, title: label(id), state: id === value ? "on" : "off" }))}
    onPressAction={({ nativeEvent }) => {
      const item = values.find(id => id === nativeEvent.event);
      if (item) change(item);
    }}>
    <View style={styles.menu} accessible accessibilityRole="button" accessibilityLabel={`${title}: ${label(value)}`}>
      <T variant="subhead" weight="600">{label(value)}</T><ChevronDown size={15} color={colors.ink2} />
    </View>
  </MenuView>;
}

const Glyph = memo(function Glyph({ catalog, name, weight, color }: {
  catalog: IconCatalog; name: string; weight: WidgetIcon["weight"]; color: string;
}) {
  return <Svg width={28} height={28} viewBox="0 0 256 256" accessible={false}>
    {catalog.iconPaths(name, weight).map(({ d, opacity }, i) => <Path key={i} d={d} fill={color} opacity={opacity} />)}
  </Svg>;
});

export function WidgetIconPicker({ widget, options, sample, cancel, done }: IconPickerProps & { sample: (w: WidgetDraft) => ReactNode }) {
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const [catalog, setCatalog] = useState<IconCatalog>();
  const [error, setError] = useState("");
  const [icon, setIcon] = useState(() => initialIcon(widget));
  const [query, search] = useState("");
  const [typing, setTyping] = useState(false);
  const [previewHeight, measure] = useState(options.size === "large" ? 360 : 170);
  const scale = Math.min(1, (typing ? 0.16 : 0.26) * height / previewHeight);
  useEffect(() => loadIconCatalog(setCatalog, setError), []);
  const matches = useMemo(() => catalog?.searchIcons(query, widget.icon?.name) ?? [], [catalog, query, widget.icon]);
  const selection = useMemo(() => catalog && selectIcon(catalog, icon), [catalog, icon]);
  const preview = useMemo(() => sample({ ...widget, ...selection }), [sample, widget, selection]);
  const swatches = iconSwatches(widget, options, luminance);
  function finish() {
    if (!selection) return;
    if (widget.icon && !selection.icon) {
      Alert.alert(clearIconNotice, undefined, [
        { text: "Cancel", style: "cancel" }, { text: "Remove icon", style: "destructive", onPress: () => done(selection) },
      ]);
    } else done(selection);
  }
  return <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.picker} onAccessibilityEscape={cancel}>
    <View style={{ height: previewHeight * scale, margin: space.md }} pointerEvents="none">
      <View onLayout={e => measure(Math.max(1, e.nativeEvent.layout.height))} style={{ transformOrigin: "center top", transform: [{ scale }] }}>
        {preview}
      </View>
    </View>
    <View style={[styles.sheet, { backgroundColor: colors.surface }]}>
      <View style={styles.row}>
        <Button title="Cancel" variant="ghost" size="sm" onPress={cancel} />
        <T variant="headline" accessibilityRole="header">Icon</T>
        <Button title="Done" size="sm" disabled={!selection} onPress={finish} />
      </View>
      <View style={styles.search}>
        <Field containerStyle={styles.flex} placeholder="Search Phosphor icons" value={query} onChangeText={search}
          onFocus={() => setTyping(true)} onBlur={() => setTyping(false)} clearButtonMode="while-editing"
          returnKeyType="search" autoCorrect={false} autoCapitalize="none" style={[styles.field, { backgroundColor: colors.sunken }]} />
        <View pointerEvents="none" style={styles.magnifier}><Search size={19} color={colors.muted} /></View>
      </View>
      {error ? <T color="danger" accessibilityRole="alert">{error}</T> : !catalog ? <LoadingGrid label="Loading icons" /> :
        <FlatList key={query} data={matches} keyExtractor={item => item} numColumns={4} style={styles.results}
          accessibilityLabel="Phosphor icons" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
          initialNumToRender={5} windowSize={3} ListEmptyComponent={<T center color="muted">No matching icons</T>}
          renderItem={({ item }) => {
            const selected = item === icon.name;
            return <View style={styles.cell}>
              <Tap sink={1} feel="select" hitSlop={0} accessibilityLabel={iconLabel(item)} accessibilityState={{ selected }}
                onPress={() => { setIcon({ ...icon, name: item }); Keyboard.dismiss(); }}
                style={[styles.tile, { backgroundColor: selected ? colors.accentSoft : colors.sunken, borderColor: selected ? colors.ink : "transparent" }]}>
                <Glyph name={item} weight={icon.weight} catalog={catalog} color={selected ? colors.accentText : colors.ink} />
              </Tap>
            </View>;
          }} />}
      {!typing && <ScrollView style={styles.settings} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.xs }}>
        <View style={styles.row}>
          <T variant="headline" style={styles.flex} accessibilityLiveRegion="polite">{iconLabel(icon.name)}</T>
          <Menu title="Icon weight" value={icon.weight} values={weights} label={iconLabel} change={weight => setIcon({ ...icon, weight })} />
        </View>
        <View style={styles.row}>
          {swatches.map(({ label, fill, color }) => <Tap key={label} sink={1} feel="select" hitSlop={0} accessibilityLabel={label}
            accessibilityState={{ selected: color === icon.color }} onPress={() => setIcon({ ...icon, color })} style={styles.swatch}>
            <View style={[styles.circle, { borderColor: color === icon.color ? colors.ink : "transparent" }]}>
              <View style={[styles.color, { backgroundColor: fill, borderColor: colors.line }]}>
                {color === icon.color && <Check size={17} strokeWidth={2.5} color={luminance(fill) > 0.18 ? "#000" : "#fff"} />}
              </View>
            </View>
          </Tap>)}
        </View>
        <View style={[styles.row, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }]}>
          <Button title="No icon" variant="ghost" size="sm" icon={Ban} disabled={!icon.name} onPress={() => setIcon({ ...icon, name: "" })} />
          <Menu title="Icon size" value={icon.size?.toString() ?? "Auto"} values={iconSizes(icon.size)} label={value => `Size: ${value}`}
            change={value => setIcon({ ...icon, size: value === "Auto" ? undefined : Number(value) })} />
          <Menu title="Icon placement" value={icon.position} values={iconPlacements(widget)} label={position => placements[position]}
            change={position => setIcon({ ...icon, position })} />
        </View>
      </ScrollView>}
    </View>
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  picker: { flex: 1, width: "100%", maxWidth: 540, alignSelf: "center" },
  sheet: { flex: 1, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.md, gap: space.sm },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" },
  menu: { flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 44, minHeight: 44, paddingHorizontal: space.xs },
  search: { flexDirection: "row", alignItems: "center" },
  field: { paddingLeft: 40, borderWidth: 0, borderRadius: radius.pill, minHeight: 44 },
  magnifier: { position: "absolute", left: 13 },
  results: { flex: 1, minHeight: 54 },
  cell: { width: "25%", padding: 3 },
  tile: { alignItems: "center", justifyContent: "center", minHeight: 48, borderWidth: 2, borderRadius: radius.md },
  settings: { flexGrow: 0, maxHeight: "46%", paddingHorizontal: space.xs },
  swatch: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  circle: { padding: 3, borderRadius: radius.pill, borderWidth: 1.5 },
  color: { height: 28, width: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
});

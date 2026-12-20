// Hold and move any tab. Chat, Inbox and the menu stay reachable.
import { type Href, router } from "expo-router";
import { Menu, CircleMinus, CirclePlus, GripHorizontal, Inbox, LayoutGrid, MessageCircle } from "lucide-react-native";
import { Alert, StyleSheet, View } from "react-native";
import { useAppShortcuts } from "@/features/spaces/data";
import { coverIcon } from "@/features/spaces/icons";
import Animated from "react-native-reanimated";
import { useSortScroll } from "@/features/spaces/useSortScroll";
import { SortArea, SortCell, SortHandle, type SortItem, useSorter } from "@/features/spaces/sortable";
import { setPrefs, usePrefs } from "@/state/prefs";
import { usePlaces } from "@/features/all/usePlaces";
import { PLACE_ICONS } from "@/features/all/placeIcons";
import { appTab, BAR_MAX, barTabs, isAppTab, isPin, moveTab, PERMANENT, PINNABLE, type SavedTab, type TabId, TABS, USUAL_BAR } from "@/state/tabs";
import { Button, IconButton, Label, Page, radius, space, T, useTheme } from "@/ui";

const ICONS = { ...PLACE_ICONS, index: MessageCircle, inbox: Inbox, all: Menu };
const capacity = BAR_MAX + PERMANENT.length;
const LABELS = Object.fromEntries(TABS.map((tab) => [tab.id, tab.label])) as Record<TabId, string>;

export default function Tabs() {
  return <Page title="Tabs" caption="Hold a tab and drag it into place." scroll={false} quietLink contentStyle={{ gap: space.md }}><TabEditor /></Page>;
}

export function TabEditor({ inDrawer = false }: { inDrawer?: boolean }) {
  const { colors, control } = useTheme();
  const available = usePlaces();
  const saved = usePrefs((prefs) => prefs.bar);
  const layout = usePrefs((prefs) => prefs.barLayout);
  const shortcuts = useAppShortcuts();
  const visible = (id: SavedTab) => isAppTab(id) ? available.includes("spaces") && shortcuts.has(id) : !isPin(id) || available.includes(id);
  const title = (id: SavedTab) => isAppTab(id) ? shortcuts.get(id)?.app.title ?? "Space" : LABELS[id];
  const full = barTabs(saved, layout);
  const bar = full.filter(visible);
  const rest = [...shortcuts.keys(), ...PINNABLE].filter((id) => visible(id) && !bar.includes(id));
  const { scroll, scrollProps, onDragging } = useSortScroll();
  const save = (next: SavedTab[]) => {
    // Keep unavailable pins in their slots while there is room.
    for (const tab of full) {
      if (!visible(tab) && next.length < capacity) next.splice(full.indexOf(tab), 0, tab);
    }
    const pins = next.filter(isPin);
    setPrefs({ barLayout: next, ...(pins.join() !== saved.join() && { bar: pins }) });
  };
  const move = (id: SavedTab, to: number | null, at?: number) => {
    if (to === null && isAppTab(id) && at !== undefined) {
      const pins = [...usePrefs.getState().homePanels];
      const from = pins.findIndex(pin => appTab(pin.panelId) === id);
      if (from < 0) return;
      const [pin] = pins.splice(from, 1);
      const before = rest.filter(k => k !== id)[at];
      const index = pins.findIndex(p => appTab(p.panelId) === before);
      pins.splice(index < 0 ? pins.length : index, 0, pin!);
      setPrefs({ homePanels: pins });
    }
    if (to !== null && !bar.includes(id) && bar.length === capacity) {
      Alert.alert("Replace a tab", `Which tab should move to More to make room for ${title(id)}?`, [
        ...bar.filter(isPin).map(old => ({ text: title(old), onPress: () => save(bar.map(k => k === old ? id : k)) })),
        { text: "Cancel", style: "cancel" },
      ]);
      return;
    }
    const next = moveTab(bar, id, to);
    if (next.join() !== bar.join()) save(next);
  };
  const { sorter, items } = useSorter({
    build: () => [
      { key: "head:bar", kind: "head", zone: "bar" } as SortItem,
      ...bar.map((id): SortItem => ({ key: id, kind: "row", zone: "bar" })),
      { key: "head:more", kind: "head", zone: "more" } as SortItem,
      ...rest.map((id): SortItem => ({ key: id, kind: "row", zone: "more" })),
    ],
    scroll,
    onDragging,
    onDrop: (key, zone, index) => move(key as SavedTab, zone === "bar" ? index : null, index),
  });
  const usual = full.join() === barTabs(USUAL_BAR).join() && !layout?.length;
  return (
      <Animated.ScrollView {...scrollProps} contentContainerStyle={{ gap: space.lg, paddingHorizontal: inDrawer ? space.sm : 0 }}>
        <SortArea sorter={sorter}>
          <View>
            {items.map((item, at) => {
              if (item.kind === "head")
                return (
                  <SortCell key={item.key} item={item} style={{ paddingTop: item.zone === "more" ? space.lg : 0 }}>
                    <Label>{item.zone === "bar" ? "Tabs · " + bar.length + " of " + capacity : "More"}</Label>
                  </SortCell>
                );
              if (item.kind !== "row") return null;
              const id = item.key as SavedTab;
              const pinned = item.zone === "bar";
              const permanent = !isPin(id);
              const pin = isAppTab(id) ? shortcuts.get(id) : undefined;
              const Icon = isAppTab(id) ? pin ? coverIcon(pin.app) : LayoutGrid : ICONS[id];
              const label = title(id);
              const index = bar.indexOf(id);
              const previous = items[at - 1];
              const actions = [
                ...(index > 0 ? [{ name: "up", label: "Move up" }] : []),
                ...(pinned && index < bar.length - 1 ? [{ name: "down", label: "Move down" }] : []),
                ...(permanent ? [] : [pinned ? { name: "unpin", label: "Take off bar" } : { name: "pin", label: "Pin to bar" }]),
              ];
              return (
                <SortCell key={item.key} item={item}>
                  {previous?.kind === "row" && <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginLeft: space.lg + 22 + space.md }} />}
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                  {!permanent && <IconButton icon={pinned ? CircleMinus : CirclePlus} label={`${pinned ? "Move to More" : "Add to tabs"}: ${label}`} size={44} onPress={() => move(id, pinned ? null : bar.at(-1) === "all" ? bar.length - 1 : bar.length)} />}
                  <View style={{ flex: 1 }}><SortHandle itemKey={item.key}>
                    <View
                      accessible
                      accessibilityLabel={label + (pinned ? ", on your bar, place " + (bar.indexOf(id) + 1) + " of " + bar.length : ", not on your bar")}
                      accessibilityHint={permanent ? "Move anywhere on the bar" : "Move on or off the bar"}
                      accessibilityActions={actions}
                      onAccessibilityAction={(event) => {
                        const name = event.nativeEvent.actionName;
                        if (name === "up" && index > 0) move(id, index - 1);
                        else if (name === "down" && pinned) move(id, index + 1);
                        else if (name === "unpin") move(id, null);
                        else if (name === "pin") move(id, bar.length);
                      }}
                      style={{ minHeight: control.row + 8, paddingHorizontal: space.lg, flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: radius.lg }}
                    >
                      <Icon size={22} color={colors.ink} strokeWidth={2} />
                      <T variant="callout" numberOfLines={1} style={{ flex: 1 }}>
                        {label}
                      </T>
                      <GripHorizontal size={20} color={colors.muted} strokeWidth={2} />
                    </View>
                  </SortHandle></View></View>
                </SortCell>
              );
            })}
          </View>
        </SortArea>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          Drag to reorder. Chat, Inbox and More stay on the bar.
        </T>
        {!inDrawer && <Button title="Edit destinations" variant="secondary" wide onPress={() => router.push("/settings/destinations" as Href)} />}
        <Button title="Usual tabs" variant="secondary" wide disabled={usual} onPress={() => setPrefs({ bar: USUAL_BAR, barLayout: [] })} />
      </Animated.ScrollView>
  );
}

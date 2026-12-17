// Hold and move any tab. The start screen and All can move anywhere but stay reachable.
import { Bot, ChevronsUpDown, Folders, GripHorizontal, Inbox, Layers, LayoutGrid, type LucideIcon, MessagesSquare, Store, Zap } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSortScroll } from "@/features/spaces/useSortScroll";
import { SortArea, SortCell, SortHandle, type SortItem, useSorter } from "@/features/spaces/sortable";
import { setPrefs, usePrefs } from "@/state/prefs";
import { usePlaces } from "@/features/all/usePlaces";
import { BAR_MAX, barTabs, isPin, moveTab, PINNABLE, type TabId, TABS, USUAL_BAR } from "@/state/tabs";
import { Button, Label, Page, radius, space, T, useShape, useTheme } from "@/ui";

const ICONS: Record<TabId, LucideIcon> = { index: Bot, all: LayoutGrid, chats: MessagesSquare, projects: Folders, spaces: Layers, work: Zap, market: Store };
const LABELS = Object.fromEntries(TABS.map((tab) => [tab.id, tab.label])) as Record<TabId, string>;
type Zone = "bar" | "more";
const HEADS: Record<Zone, string> = { bar: "On your bar", more: "More" };

export default function Tabs() {
  const { colors, control } = useTheme();
  const available = usePlaces();
  const saved = usePrefs((prefs) => prefs.bar);
  const layout = usePrefs((prefs) => prefs.barLayout);
  const start = usePrefs(prefs => prefs.mainChat);
  const brief = start === "brief";
  const { phoneDock } = useShape();
  const menu = phoneDock ? "More" : "All";
  const visible = (id: TabId) => !isPin(id) || available.includes(id);
  const full = barTabs(saved, brief, layout);
  const bar = full.filter(visible);
  const rest = PINNABLE.filter((id) => visible(id) && !bar.includes(id));
  const { scroll, scrollProps, onDragging } = useSortScroll();
  const move = (id: TabId, to: number | null) => {
    const next = moveTab(bar, id, to);
    if (next.join() === bar.join()) return;
    // Keep unavailable pins in their slots while there is room.
    for (const tab of full) {
      if (!visible(tab) && next.length < BAR_MAX + 2) next.splice(full.indexOf(tab), 0, tab);
    }
    const pins = next.filter(isPin);
    setPrefs({ barLayout: next, ...(pins.join() !== saved.join() && { bar: pins }) });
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
    onDrop: (key, zone, index) => move(key as TabId, zone === "bar" ? index : null),
  });
  const usual = full.join() === barTabs(USUAL_BAR, brief).join() && !layout?.length;
  return (
    <Page title="Tabs" caption="Hold a tab and drag it into place." scroll={false} quietLink contentStyle={{ gap: space.md }}>
      <Animated.ScrollView {...scrollProps} contentContainerStyle={{ gap: space.lg }}>
        <SortArea sorter={sorter}>
          <View>
            {items.map((item, at) => {
              if (item.kind === "head")
                return (
                  <SortCell key={item.key} item={item} style={{ paddingTop: item.zone === "more" ? space.lg : 0 }}>
                    <Label>{item.zone === "bar" ? HEADS.bar + " · " + bar.length + " of " + (BAR_MAX + 2) : HEADS.more}</Label>
                  </SortCell>
                );
              if (item.kind !== "row") return null;
              const id = item.key as TabId;
              const pinned = item.zone === "bar";
              const permanent = !isPin(id);
              const Icon = id === "index" && brief ? Inbox : id === "all" && phoneDock ? ChevronsUpDown : ICONS[id];
              const label = id === "index" ? (brief ? "Inbox" : start === "list" ? "Bots" : "Main") : id === "all" ? menu : LABELS[id];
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
                  <SortHandle itemKey={item.key}>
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
                  </SortHandle>
                </SortCell>
              );
            })}
          </View>
        </SortArea>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          {`Your start screen and ${menu} stay on the bar. Drag other tabs to More to take them off.`}
        </T>
        <Button title="Usual tabs" variant="secondary" wide disabled={usual} onPress={() => setPrefs({ bar: USUAL_BAR, barLayout: [] })} />
      </Animated.ScrollView>
    </Page>
  );
}

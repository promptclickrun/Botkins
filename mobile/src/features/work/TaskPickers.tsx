// The Tasks filter pickers ("task-factory-v1"): Project, Filter and Group by as compact glass pills.
// A tap opens the native menu (Liquid Glass on iOS 26) with a check on the current option. They replace
// the three scrolling chip rows, so nothing in the picker area scrolls sideways.
import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { ChevronDown } from "lucide-react-native";
import type { ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";
import { Glass, radius, space, T, useTheme } from "@/ui";
import type { SavedTaskFilter, SwimlaneMode } from "./factory";

/** "" is All projects, "__none" is No project. */
export function projectPicker(projects: { id: string; name: string }[], current: string, hasUnfiled: boolean) {
  const options = [{ id: "", title: "All projects" }, ...projects.map((p) => ({ id: p.id, title: p.name })), ...(hasUnfiled || current === "__none" ? [{ id: "__none", title: "No project" }] : [])];
  return {
    label: options.find((o) => o.id === current)?.title ?? "All projects",
    actions: options.map((o): MenuAction => ({ id: "project:" + o.id, title: o.title, state: o.id === current ? "on" : "off" })),
  };
}

/** All, the presets (the person's own marked with a bookmark), then Rename and Delete for an own preset in force, or Save filter. */
export function filterPicker({ presets, active, empty, canSave }: { presets: SavedTaskFilter[]; active: SavedTaskFilter | undefined; empty: boolean; canSave: boolean }) {
  const actions: MenuAction[] = [
    { id: "filter:all", title: "All", state: empty ? "on" : "off" },
    ...presets.map((f): MenuAction => ({ id: "filter:" + f.id, title: f.name, ...(!f.builtin && { image: "bookmark" }), state: active?.id === f.id ? "on" : "off" })),
  ];
  const edits: MenuAction[] =
    active && !active.builtin && canSave
      ? [
          { id: "filter-rename", title: "Rename", image: "pencil" },
          { id: "filter-delete", title: "Delete", image: "trash", attributes: { destructive: true } },
        ]
      : !active && !empty && canSave
        ? [{ id: "filter-save", title: "Save filter", image: "bookmark" }]
        : [];
  return { label: active?.name ?? (empty ? "All" : "Custom"), actions: [...actions, ...edits] };
}

/** How the Board's cards are grouped, in the desktop's words: None, Epic, Assignee, Priority. */
export function swimlanePicker(modes: { id: SwimlaneMode; label: string }[], current: SwimlaneMode) {
  const word = (label: string) => label.replace(/^By (.)/, (_, c: string) => c.toUpperCase());
  const now = modes.find((m) => m.id === current);
  return {
    label: now && now.id !== "none" ? now.label : "Group by",
    value: word(now?.label ?? "None"),
    actions: modes.map((m): MenuAction => ({ id: "lanes:" + m.id, title: word(m.label), state: m.id === current ? "on" : "off" })),
  };
}

/**
 * A glass pill that opens a menu. VoiceOver reads "<name>, <value>, button". The menu opens on touch-down with the
 * system's own press highlight; a pressable inside would take the touch from it (as in ChatProject's ProjectPill).
 */
export function GlassPicker({ name, value, label, actions, onPick, testID }: { name: string; value: string; label?: string; actions: MenuAction[]; onPick: (id: string) => void; testID?: string }) {
  const { colors, control } = useTheme();
  return (
    <MenuView title={name} actions={actions} onPressAction={({ nativeEvent }) => onPick(nativeEvent.event)} shouldOpenOnLongPress={false} style={{ flexShrink: 1 }}>
      <View testID={testID} accessible accessibilityRole="button" accessibilityLabel={name + ", " + value} accessibilityHint={"Chooses the " + name.toLowerCase()} style={{ minHeight: 44, justifyContent: "center" }}>
        <Glass
          interactive
          glassEffectStyle="clear"
          style={{ minHeight: control.chip, paddingLeft: 14, paddingRight: 11, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6, overflow: "hidden" }}
        >
          <T variant="subhead" weight="600" numberOfLines={1} style={{ flexShrink: 1 }}>
            {label ?? value}
          </T>
          <ChevronDown size={14} color={colors.muted} strokeWidth={2.4} />
        </Glass>
      </View>
    </MenuView>
  );
}

/** Below this width the three pills don't fit on one line, so Project takes a row of its own. */
export const ONE_ROW_MIN_WIDTH = 480;

/** The pickers laid out: one row when wide, else Project, then Filter and Group by. Never scrolls sideways. */
export function TaskPickerRows({ project, rest }: { project: ReactNode; rest: ReactNode[] }) {
  const { width } = useWindowDimensions();
  const shown = rest.filter(Boolean);
  const row = { flexDirection: "row", alignItems: "center", gap: space.sm } as const;
  if (width >= ONE_ROW_MIN_WIDTH || !project || !shown.length)
    return (
      <View style={row} accessibilityLabel="Task filters">
        {project}
        {shown}
      </View>
    );
  return (
    <View style={{ gap: space.sm }} accessibilityLabel="Task filters">
      <View style={row}>{project}</View>
      <View style={row}>{shown}</View>
    </View>
  );
}

import type { MenuAction } from "@react-native-menu/menu";
import { View } from "react-native";
import { GlassPicker } from "@/features/work/TaskPickers";
import { setPrefs } from "@/state/prefs";
import { type ChatChip, type ChatFilter, withChipAt, withChipMoved } from "./sections";

const title = (chip: ChatChip) => chip.count ? `${chip.label} · ${chip.count}` : chip.label;

/** Native menus scroll vertically. Only an explicit ordering action changes the startup filter. */
export function ChatChips({ chips, picked, saved, onPick, onNew, showRoutines, onToggleRoutines }: {
  chips: ChatChip[];
  picked: ChatFilter;
  saved?: readonly string[];
  onPick: (filter: ChatFilter) => void;
  onNew?: () => void;
  showRoutines?: boolean;
  onToggleRoutines?: () => void;
}) {
  const current = chips.find(c => c.value === picked) ?? chips[0];
  if (!current) return null;
  const index = chips.indexOf(current);
  const actions: MenuAction[] = chips.map(c => ({ id: c.value, title: title(c), state: current === c ? "on" : "off" }));
  if (onToggleRoutines) actions.push({ id: "routines", title: "Show routine chats", state: showRoutines ? "on" : "off", image: "repeat" });
  if (onNew) actions.push({ id: "new", title: "New section…", image: "folder.badge.plus" });
  if (index > 0) actions.push({ id: "default", title: "Make default view", image: "star" });
  if (index > 1) actions.push({ id: "up", title: "Move up", image: "arrow.up" });
  if (index < chips.length - 1) actions.push({ id: "down", title: "Move down", image: "arrow.down" });

  function choose(id: string) {
    const option = chips.find(c => c.value === id);
    if (option) return onPick(option.value);
    if (id === "new") return onNew?.();
    if (id === "routines") return onToggleRoutines?.();
    if (id !== "default" && id !== "up" && id !== "down") return;
    const order = id === "default" ? withChipAt(chips, current.value, 0, saved) : withChipMoved(chips, current.value, id === "up" ? -1 : 1, saved);
    if (order) void setPrefs({ chatChipOrder: order });
  }
  return (
    <View style={{ flexDirection: "row", minWidth: 0 }}>
      <GlassPicker name="Thread filter" value={title(current)} actions={actions} onPick={choose} />
    </View>
  );
}

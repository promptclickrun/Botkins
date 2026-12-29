import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { ListFilter } from "lucide-react-native";
import { View } from "react-native";
import { FACE_TOUCH } from "@/features/face/tokens";
import type { Section } from "@/link/types";
import { Glass, radius, useTheme } from "@/ui";

export type RosterChoice = "all" | "pinned" | "hidden" | "rest" | `section:${string}`;

type Props = {
  active: RosterChoice;
  title: string;
  choose: (choice: RosterChoice) => void;
  sections: Section[];
  hidden: ReadonlySet<string>;
  restore: (id: string) => void;
  editOrder?: () => void;
};

/** Keep selection and restore separate. Filtering should never change visibility. */
export function useRosterFilter({ active, title, choose, sections, hidden, restore, editOrder }: Props) {
  const { colors } = useTheme();
  const options = new Map<string, () => void>();
  const option = (id: RosterChoice, label: string): MenuAction => {
    options.set(id, () => choose(id));
    return { id, title: label, state: id === active ? "on" : "off" };
  };
  const actions = [option("all", "All bots"), option("pinned", "Pinned"), option("hidden", "Hidden bots")];
  const visible: MenuAction[] = [];
  const concealed: MenuAction[] = [];
  for (const section of sections) {
    if (hidden.has(section.id)) {
      const id = "restore:" + section.id;
      options.set(id, () => restore(section.id));
      concealed.push({ id, title: "Show " + section.name, image: "eye" });
    } else {
      visible.push(option(`section:${section.id}`, section.name));
    }
  }
  if (sections.length) actions.push({ id: "sections", title: "Sections", image: "folder",
    subactions: [...visible, option("rest", "No section")] });
  if (concealed.length) actions.push({ id: "restore", title: "Hidden sections", image: "eye.slash", subactions: concealed });
  if (editOrder) {
    options.set("order", editOrder);
    actions.push({ id: "order", title: "Edit order", image: "arrow.up.arrow.down" });
  }
  const run = (event: string) => options.get(event)?.();
  const action = { key: "filter", label: "Filter bots", symbol: "line.3.horizontal.decrease", active: active !== "all", menu: actions, run };
  const button = (
    <MenuView title={action.label} actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
      <View accessible accessibilityRole="button" accessibilityLabel={"Filter bots, " + title}>
        <Glass interactive style={{ width: FACE_TOUCH, height: FACE_TOUCH, borderRadius: radius.pill, overflow: "hidden",
          alignItems: "center", justifyContent: "center" }}>
          <ListFilter size={22} color={active === "all" ? colors.ink : colors.accent} />
        </Glass>
      </View>
    </MenuView>
  );
  return { action, button };
}

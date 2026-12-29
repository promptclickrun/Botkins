import { MenuView } from "@react-native-menu/menu";
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis } from "lucide-react-native";
import { I18nManager, View } from "react-native";
import { FACE_TOUCH } from "@/features/face/tokens";
import type { AccessFor } from "@/features/home/briefActivity";
import type { Section } from "@/link/types";
import { isScopedId } from "@/state/unified";
import { space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { runSectionAction, sectionActions } from "./menus";

type Props = {
  section: Section;
  sections: readonly Section[];
  folded: boolean;
  onFold: () => void;
  onHide: () => void;
  viewer: ReturnType<AccessFor>;
};

export function RosterHeading({ section, sections, folded, onFold, onHide, viewer }: Props) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const Fold = folded ? (I18nManager.isRTL ? ChevronLeft : ChevronRight) : ChevronDown;
  // Hiding is personal. Renaming and ordering act on the primary computer's sections alone.
  const local = viewer?.live && viewer.personId === "owner" && viewer.manageBots
    ? sections.filter(item => !isScopedId(item.id)) : [];
  const edits = local.some(item => item.id === section.id) ? sectionActions(local, section) : [];
  const actions = [{ id: "hide", title: "Hide section", image: "eye.slash" }, ...edits];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Tap onPress={onFold} feel="select" hitSlop={0} accessibilityLabel={section.name}
        accessibilityState={{ expanded: !folded }}
        style={{ flex: 1, minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <T variant="subhead" weight="600" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>{section.name}</T>
        <Fold size={14} color={colors.muted} />
      </Tap>
      <MenuView title={section.name} actions={actions} onPressAction={({ nativeEvent: { event } }) => {
        if (event === "hide") onHide();
        else if (edits.some(action => action.id === event && !action.attributes?.disabled))
          runSectionAction(local, section, event, prompt.ask);
      }}>
        <View accessible accessibilityRole="button" accessibilityLabel={"Options for section " + section.name}
          style={{ width: FACE_TOUCH, height: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
          <Ellipsis size={19} color={colors.muted} />
        </View>
      </MenuView>
      {prompt.node}
    </View>
  );
}

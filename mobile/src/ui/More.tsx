// What few people change, one step away at the end of a page. Closed each time the page opens; a page has one at most.
import { useLocalSearchParams } from "expo-router";
import { ChevronDown } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";
import { Group, Row } from "./List";
import { space, useTheme } from "./theme";

/** `more=1` on the page's link opens it: Settings' search adds that when it found a setting on the page. */
export function More({ title = "More", open: first = false, children }: { title?: string; /** Starts open: something in it is already set. */ open?: boolean; children: ReactNode }) {
  const { more } = useLocalSearchParams<{ more?: string }>();
  const [open, setOpen] = useState(first || more === "1");
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.xl }}>
      <Group>
        <Row title={title} expanded={open} onPress={() => setOpen(!open)}
          trailing={<ChevronDown size={18} color={colors.faint} strokeWidth={2.2} style={open ? { transform: [{ rotate: "180deg" }] } : undefined} />} />
      </Group>
      {open && children}
    </View>
  );
}

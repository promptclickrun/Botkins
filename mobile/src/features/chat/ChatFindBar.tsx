// Find in chat: a bar under the chat's header (its menu's "Find in chat"), like the desktop app's ⌘F.
// Up goes to an older match, down to a newer one; the list scrolls to each and flashes it. The
// plain logic is find.ts.
import { ChevronDown, ChevronUp, Search, X } from "lucide-react-native";
import { TextInput, View } from "react-native";
import { Glass, IconButton, radius, space, T, useTheme } from "@/ui";
import { closeChatFind, findLabel, stepMatch, useChatFind } from "./find";

/** The list follows the store's `at` (ChatScreen.tsx), so stepping only moves it. */
export function ChatFindBar({ chatId }: { chatId: string }) {
  const { colors, dark, type, control } = useTheme();
  const open = useChatFind((state) => state.chatId === chatId);
  const query = useChatFind((state) => state.query);
  const at = useChatFind((state) => state.at);
  const count = useChatFind((state) => state.count);
  if (!open) return null;
  const step = (dir: 1 | -1) => {
    const next = stepMatch(count, at, dir);
    useChatFind.setState({ at: next });
  };
  const label = findLabel(count, at, query);
  return (
    <View style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
      <Glass style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: space.md, borderRadius: radius.lg, overflow: "hidden", minHeight: control.field }}>
        <Search size={16} color={colors.muted} strokeWidth={2.3} />
        <TextInput
          autoFocus
          value={query}
          onChangeText={(text) => useChatFind.setState({ query: text, at: 0 })}
          onSubmitEditing={() => step(1)}
          submitBehavior="submit"
          placeholder="Find in chat"
          placeholderTextColor={colors.faint}
          keyboardAppearance={dark ? "dark" : "light"}
          selectionColor={colors.accent}
          autoCorrect={false}
          returnKeyType="search"
          maxFontSizeMultiplier={1.3}
          accessibilityLabel="Find in chat"
          style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0, height: control.field }]}
        />
        {!!label && (
          <T variant="footnote" color="muted" accessibilityLiveRegion="polite" numberOfLines={1}>
            {label}
          </T>
        )}
        <IconButton icon={ChevronUp} label="Older match" onPress={() => step(1)} disabled={count === 0} />
        <IconButton icon={ChevronDown} label="Newer match" onPress={() => step(-1)} disabled={count === 0} />
        <IconButton icon={X} label="Close find" onPress={closeChatFind} />
      </Glass>
    </View>
  );
}

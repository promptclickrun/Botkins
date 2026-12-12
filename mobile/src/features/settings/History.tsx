import { View } from "react-native";
import { useChatPrefs } from "@/state/chatPrefs";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { Button, EmptyState, Group, Page, space, T } from "@/ui";
import { changeScope, undoChange, useChanges } from "./changes";
import { restoreLatest } from "./recent";
import { capitalize } from "./shared";

function valueOf(patch: object) {
  if ("lightTheme" in patch && "darkTheme" in patch && patch.lightTheme !== patch.darkTheme) {
    return `${capitalize(String(patch.lightTheme))} / ${capitalize(String(patch.darkTheme))}`;
  }
  const value = Object.values(patch)[0];
  if (typeof value === "boolean") return value ? "On" : "Off";
  return value === undefined ? "Theme" : capitalize(String(value));
}

export default function History() {
  const { items, saving } = useChanges();
  const scope = useApp(changeScope);
  const prefs = usePrefs();
  const chat = useChatPrefs();
  const visible = items.filter(item => item.scope === scope);
  return <Page title="Recent changes" caption="Appearance and chat preferences from this session.">
    {!visible.length ? <EmptyState title="No changes yet" /> : <Group>
      {visible.map((item, index) => {
        const canUndo = !saving && restoreLatest(items, item, scope, item.area === "chat" ? chat : prefs);
        return <View key={item.when + ":" + index} style={{ padding: space.lg, gap: space.sm }}>
          <T variant="callout" weight="600">{item.title}</T>
          <T variant="subhead">{valueOf(item.before)} → {valueOf(item.after)}</T>
          <T variant="footnote" color="muted">{new Date(item.when).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</T>
          {!!canUndo && <Button title="Undo" variant="secondary" onPress={() => undoChange(item)} />}
        </View>;
      })}
    </Group>}
  </Page>;
}

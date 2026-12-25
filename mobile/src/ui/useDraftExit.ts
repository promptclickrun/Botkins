import { router, useNavigation, usePreventRemove } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";

export function confirmDiscard(discard: () => void) {
  Alert.alert("Discard your changes?", undefined, [
    { text: "Keep editing", style: "cancel" },
    { text: "Discard", style: "destructive", onPress: discard },
  ]);
}

/** A sheet with `gestureEnabled: false` still reports a swipe on it, as a try to pop it. */
export const triedToSwipeAway = (action: { type: string }) => action.type === "POP";

/** Guard native dismissal and defer any follow-up navigation until the person agrees.
 * `held` is for a sheet that can't be swiped away: a swipe on it asks nothing. */
export function useDraftExit(dirty: boolean, held = false) {
  const navigation = useNavigation();
  const [leaving, setLeaving] = useState(false);
  const disable = usePreventRemove(dirty && !leaving, ({ data, repeat }) => {
    if (held && triedToSwipeAway(data.action)) return;
    confirmDiscard(() => {
      if (!navigation.isFocused()) return;
      setLeaving(true);
      repeat();
    });
  });
  const finish = (after?: () => void) => {
    if (!navigation.isFocused()) return;
    setLeaving(true);
    disable();
    if (navigation.canGoBack()) navigation.goBack();
    else router.replace("/");
    after?.();
  };
  const leave = (after: () => void) => dirty ? confirmDiscard(() => finish(after)) : finish(after);
  return { finish, leave };
}

import { router, useIsFocused, useLocalSearchParams, useNavigation } from "expo-router";
import type { NativeStackNavigationProp } from "expo-router/native-stack";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { ItemCard } from "@/features/today/Today";
import { useBot, usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { EmptyState, Loading, Sheet } from "@/ui";

function useUpdateClose(cleared: boolean) {
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const focused = useIsFocused();
  const closing = useRef<"native" | "requested" | null>(null);
  const close = useCallback(() => {
    if (closing.current || !navigation.isFocused()) return;
    closing.current = "requested";
    if (navigation.canGoBack()) navigation.goBack();
    else router.replace("/");
  }, [navigation]);
  useLayoutEffect(() => {
    // A swipe can still own the pop while the route reports focus. Retry only if it comes back.
    const resume = () => {
      if (closing.current !== "native") return;
      closing.current = null;
      if (cleared) close();
    };
    const stop = navigation.addListener("transitionStart", ({ data }) => {
      if (data.closing) closing.current ??= "native";
      else resume();
    });
    const cancel = navigation.addListener("gestureCancel", resume);
    if (cleared && focused) close();
    return () => { stop(); cancel(); };
  }, [navigation, cleared, focused, close]);
  return close;
}

export default function InboxUpdateSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const viewer = useInboxViewer(id);
  // Unified can be online before this update's computer has sent its first snapshot.
  const link = useApp(state => {
    const primary = state.pairing?.serverId ?? null;
    const host = hostOfId(id, primary);
    if (!host || (!state.unified && host !== primary)) return;
    const source = state.unified ? state.unifiedHosts.find(entry => entry.id === host && entry.included)?.state : state.link;
    if (source === "online" && (!state.synced || state.pendingBaselines?.includes(host))) return "connecting";
    return source;
  });
  const available = !!viewer?.view && !!link && link !== "revoked";
  const live = link === "online" && viewer?.live;
  const board = usePart("board");
  const item = available ? board?.find(entry => entry.id === id && entry.kind === "feed") : undefined;
  const bot = useBot(item?.botId);
  // Only a live open-to-cleared transition counts. Hold the last open card still during the pop.
  const open = live && item?.status === "open" ? item : undefined;
  const [opened, setOpened] = useState(open);
  const cleared = !!live && item?.status === "cleared" && opened?.id === id;
  const close = useUpdateClose(cleared);
  useLayoutEffect(() => {
    if (!available || (live && !cleared)) setOpened(open);
  }, [available, live, cleared, open]);
  const card = cleared ? opened : open;
  let content = <EmptyState title="This update is no longer available" />;
  if (available) {
    if (link === "offline") content = <EmptyState title="Reconnect to check this update" />;
    else if (!live) content = <Loading />;
    else if (card) content = (
      <View pointerEvents={cleared ? "none" : "auto"} accessibilityElementsHidden={cleared}
        importantForAccessibility={cleared ? "no-hide-descendants" : "auto"}>
        <ItemCard item={card} bot={bot} hostLabel={card.hostName} />
      </View>
    );
  }
  return <Sheet title="Update" onClose={close}>{content}</Sheet>;
}

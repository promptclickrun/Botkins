// A tab that is not on the bar, opened from All as a page (route `/place/[id]`): the same screen,
// told it is a page (PageRoot), under the native bar with its back button. `home` is the list of
// bots: no tab of its own, opened from the row of bots' top left button (openOtherMain).
import { Stack, useLocalSearchParams } from "expo-router";
import { PLACES } from "./places";
import ChatList from "@/features/chat/ChatList";
import Home from "@/features/home/Home";
import Market from "@/features/market/Market";
import Spaces from "@/features/spaces/Spaces";
import Work from "@/features/work/Work";
import { EmptyState, PageRoot, useShape } from "@/ui";

export default function PlacePage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { duo } = useShape();
  const screen = id === "home" ? <Home /> : id === "chats" ? <ChatList /> : id === "spaces" ? <Spaces /> : id === "work" ? <Work /> : id === "market" ? <Market /> : null;
  if (!screen) return <EmptyState title="This page is gone" />;
  const title = id === "home" ? "Bots" : PLACES.find(place => place.id === id)?.title;
  if (duo && id === "chats") return <><Stack.Screen options={{ title }} />{screen}</>;
  return <PageRoot><Stack.Screen options={{ title }} />{screen}</PageRoot>;
}

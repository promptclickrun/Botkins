// A destination opened outside its tab owns one header with Menu and Back.
import { useLocalSearchParams } from "expo-router";
import ChatList from "@/features/chat/ChatList";
import Home from "@/features/home/Home";
import Market from "@/features/market/Market";
import Spaces from "@/features/spaces/Spaces";
import Work from "@/features/work/Work";
import { EmptyState, PageRoot } from "@/ui";

export default function PlacePage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const screen = id === "home" ? <Home back /> : id === "chats" ? <ChatList /> : id === "spaces" ? <Spaces /> : id === "work" ? <Work /> : id === "market" ? <Market /> : null;
  if (!screen) return <EmptyState title="This page is gone" />;
  return <PageRoot>{screen}</PageRoot>;
}

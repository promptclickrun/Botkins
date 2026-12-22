import { Redirect, useLocalSearchParams } from "expo-router";
import ChannelsPage from "@/features/channels/ChannelsPage";

/** Every channel. An old "New project" link (`?new=1`) opens the New channel form. */
export default function Channels() {
  const { new: fresh } = useLocalSearchParams<{ new?: string }>();
  return fresh === "1" ? <Redirect href="/topic-channel" /> : <ChannelsPage />;
}

import { useLocalSearchParams } from "expo-router";
import { ChannelPage, type ChannelTab } from "@/features/channels/ChannelPage";

/** One channel, by a project's id, a topic channel's or a project chat's. Old project links open here. */
export default function Channel() {
  const { id, tab } = useLocalSearchParams<{ id: string; tab?: ChannelTab }>();
  return <ChannelPage channelId={id} tab={tab} />;
}

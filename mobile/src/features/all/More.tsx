import { Redirect, useLocalSearchParams } from "expo-router";
import ArtifactList from "@/features/artifacts/ArtifactList";
import ChatList from "@/features/chat/ChatList";
import Market from "@/features/market/Market";
import ChannelsPage from "@/features/channels/ChannelsPage";
import Usage from "@/features/settings/Usage";
import Spaces from "@/features/spaces/Spaces";
import Wiki from "@/features/wiki/Wiki";
import Activity from "@/features/work/Activity";
import TasksPage from "@/features/work/TasksPage";
import TeamWork from "@/features/work/TeamWork";
import Work from "@/features/work/Work";
import { FlowsPage } from "@/features/workflows/Flows";
import { useMember } from "@/state/hooks";
import { useShape } from "@/ui";
import { usePlaces } from "./usePlaces";

/** Keep existing destination links working. The More button itself never selects this route. */
export default function More() {
  const { destination } = useLocalSearchParams<{ destination?: string }>();
  const { phoneDock } = useShape();
  const available = usePlaces();
  const member = useMember();
  // Recheck live grants, including after switching computers while the tab is mounted.
  const place = phoneDock ? available.find(id => id === destination) : undefined;
  switch (place) {
    case "projects": return <ChannelsPage tab />;
    case "chats": return <ChatList />;
    case "spaces": return <Spaces />;
    case "work": return <Work />;
    case "market": return <Market />;
    case "usage": return <Usage dock />;
    case "tasks": return member ? <TeamWork dock tasks /> : <TasksPage dock />;
    case "routines": return <FlowsPage dock />;
    case "activity": return <Activity dock />;
    case "files": return <ArtifactList dock />;
    case "wiki": return <Wiki dock />;
    case undefined: return <Redirect href="/conversation" />;
  }
}

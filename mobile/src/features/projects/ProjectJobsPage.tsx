// Project subpage: Jobs (uses the existing Jobs component, running jobs first).
import { router } from "expo-router";
import { Rocket } from "lucide-react-native";
import { ChannelFrame, ChannelRoute } from "@/features/channels/ChannelFrame";
import type { Project } from "@/link/types";
import { useCapability, useChats, useMember, usePart } from "@/state/hooks";
import { useProjectLive } from "./useProjectLive";
import { EmptyState } from "@/ui";
import { Jobs } from "./Jobs";
import { jobCounts, projectJobs } from "./jobLogic";

export default function ProjectJobsPage() {
  return <ChannelRoute title="Jobs">{(project) => <ProjectJobsContent project={project} />}</ChannelRoute>;
}

function ProjectJobsContent({ project }: { project: Project }) {
  const jobsOn = useCapability("project-jobs-v1");
  // With the coordinator, work starts from the project chat: no composer here ("project-coordinator-v1").
  const coordinator = useCapability("project-coordinator-v1");
  const projectChat = useCapability("project-chat-v1");
  const coordinated = coordinator && projectChat;
  const member = useMember();
  const chats = useChats();
  const live = useProjectLive(usePart("live"));

  if (!jobsOn || member) {
    return (
      <ChannelFrame project={project} title="Jobs">
        <EmptyState
          icon={Rocket}
          title="Jobs are not available here"
          text="Jobs are available to the owner on a computer with Jobs enabled."
          action="Go back"
          onAction={() => router.back()}
        />
      </ChannelFrame>
    );
  }

  const jobs = projectJobs(chats, project.id);
  const summary = jobCounts(live, jobs);
  const caption =
    summary || (jobs.length === 0 ? "None yet" : jobs.length === 1 ? "1 job" : `${jobs.length} jobs`);

  return (
    <ChannelFrame project={project} title={coordinated ? "Worktree threads" : "Jobs"} caption={caption}>
      <Jobs project={project} standalone composer={!coordinated} />
    </ChannelFrame>
  );
}

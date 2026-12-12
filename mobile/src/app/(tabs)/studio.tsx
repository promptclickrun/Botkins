import { useMember } from "@/state/hooks";
import { ProjectsTab } from "@/features/projects/Projects";
import TeamWork from "@/features/work/TeamWork";

export default function Projects() {
  return useMember() ? <TeamWork /> : <ProjectsTab />;
}

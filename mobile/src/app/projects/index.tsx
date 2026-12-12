import { useMember } from "@/state/hooks";
import TeamWork from "@/features/work/TeamWork";
import OwnerPage from "@/features/projects/Projects";

export default function WorkPage() {
  return useMember() ? <TeamWork /> : <OwnerPage />;
}

import { useMember } from "@/state/hooks";
import TeamWork from "@/features/work/TeamWork";
import OwnerPage from "@/features/work/TasksPage";

export default function WorkPage() {
  return useMember() ? <TeamWork tasks /> : <OwnerPage />;
}

import { useCan, useMember } from "@/state/hooks";
import TeamWork from "@/features/work/TeamWork";
import OwnerPage from "@/features/work/TasksPage";

export default function WorkPage() {
  const shared = useCan("tasks", "view");
  return useMember() && shared ? <TeamWork tasks /> : <OwnerPage />;
}

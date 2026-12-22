import { useLocalSearchParams } from "expo-router";
import { FlowDetail } from "@/features/workflows/FlowDetail";
import { NewFlow } from "@/features/workflows/NewFlow";

/** A flow kept as a routine, by the ID it always had, or a chat schedule or panel refresh by its key. `new` starts one. */
export default function RoutineScreen() {
  const { id, botId } = useLocalSearchParams<{ id: string; botId?: string }>();
  return id === "new" ? <NewFlow botId={botId} /> : <FlowDetail id={id} />;
}

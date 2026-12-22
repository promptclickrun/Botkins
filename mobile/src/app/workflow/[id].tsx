import { useLocalSearchParams } from "expo-router";
import { FlowDetail } from "@/features/workflows/FlowDetail";
import { NewFlow } from "@/features/workflows/NewFlow";

/** A flow kept as a workflow, by the ID it always had. `runId` opens it on that run. */
export default function WorkflowScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return id === "new" ? <NewFlow /> : <FlowDetail id={id} />;
}

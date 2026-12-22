import { useLocalSearchParams } from "expo-router";
import { WorkflowDesigner } from "@/features/workflows/Designer";

/** The step editor, as a full page so the canvas can fill a tablet or a phone on its side. */
export default function WorkflowEditScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <WorkflowDesigner id={id} />;
}

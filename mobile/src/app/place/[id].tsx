import { useLocalSearchParams } from "expo-router";
import { OldPlace } from "@/features/all/OldPlace";

// Before Face, a place that was not on the tab bar.
export default function Place() {
  return <OldPlace id={useLocalSearchParams<{ id?: string }>().id} />;
}

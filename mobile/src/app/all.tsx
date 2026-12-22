import { useLocalSearchParams } from "expo-router";
import { OldPlace } from "@/features/all/OldPlace";

// Before Face, the More tab, which showed the place in `destination`.
export default function All() {
  return <OldPlace id={useLocalSearchParams<{ destination?: string }>().destination} />;
}

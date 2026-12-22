// Addresses from before Face, kept because a saved link may still hold one. Each opens the same place.
import { type Href, Redirect } from "expo-router";
import { oldPlaceRoute } from "./places";

export function OldPlace({ id }: { id?: string }) {
  return <Redirect href={oldPlaceRoute(id) as Href} />;
}

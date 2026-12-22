import { type Href, Redirect } from "expo-router";
import { FACE_HOME } from "@/features/face/navigation";

// Only the bare root goes Home. A link or a notification opens its own route, with Home under it.
export default function Start() {
  return <Redirect href={FACE_HOME as Href} />;
}

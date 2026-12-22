import { type Href, Redirect, router } from "expo-router";
import { useEffect } from "react";
import { FACE_HOME } from "@/features/face/navigation";
import { takeLastPlace } from "@/state/lastPlace";

// Only the bare root goes Home. A link or a notification opens its own route, with Home under it.
export default function Start() {
  useEffect(() => {
    const last = takeLastPlace();
    // After Home has taken this one's place, so Back leads to it.
    if (last) setTimeout(() => router.push(last as Href), 0);
  }, []);
  return <Redirect href={FACE_HOME as Href} />;
}

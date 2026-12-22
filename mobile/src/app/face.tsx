// Face Home: where the app opens for anyone who hasn't chosen another start screen
// (Settings › Appearance › Start screen). Without a bot to show yet, the first tab's Home has the
// first steps.
import { type Href, Redirect } from "expo-router";
import FaceHome from "@/features/face/FaceHome";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useBots, useReady } from "@/state/hooks";
import { Loading, PageRoot } from "@/ui";

export default function FaceScreen() {
  const synced = useReady();
  const access = useWorkAccess();
  const shown = homeBots(useBots(), access).length > 0;
  if (!shown && !synced) return <PageRoot><Loading /></PageRoot>;
  if (!shown) return <Redirect href={"/conversation" as Href} />;
  return <PageRoot><FaceHome /></PageRoot>;
}

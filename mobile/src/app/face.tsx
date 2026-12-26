// Home: where the app opens, as the bands of faces or the list of bots (Settings › Appearance). Without a
// bot to show yet, the first steps, with the Face menu. Before anything came from the computer, how the
// connection is.
import { Stack } from "expo-router";
import BotsPage from "@/features/bots/BotsPage";
import FaceConnecting, { HomeLink } from "@/features/face/FaceConnecting";
import FaceHome from "@/features/face/FaceHome";
import Home from "@/features/home/Home";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useBots, useReady } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useTheme } from "@/ui";

export default function FaceScreen() {
  const ready = useReady();
  const access = useWorkAccess();
  const list = usePrefs((prefs) => prefs.homeScreen === "bots");
  const { dark } = useTheme();
  if (!homeBots(useBots(), access).length) return ready ? <Home /> : <FaceConnecting />;
  if (!list) return <><FaceHome /><HomeLink /></>;
  // The bands' own clock color stays with the screen after them, so the list says its own.
  return <><Stack.Screen options={{ statusBarStyle: dark ? "light" : "dark" }} /><BotsPage /></>;
}

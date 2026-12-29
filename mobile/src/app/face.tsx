// Keep Home on the root route. The current primary's Main chat follows sync here, without a
// navigation effect that could replace a deep link or a conversation opened over Home.
import { Stack } from "expo-router";
import { usePrimary } from "@/features/bots/primary";
import BotsPage from "@/features/bots/BotsPage";
import FaceConnecting, { HomeLink } from "@/features/face/FaceConnecting";
import FaceHome from "@/features/face/FaceHome";
import BotHome from "@/features/home/BotHome";
import Home from "@/features/home/Home";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useBots, useReady } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useTheme } from "@/ui";

export default function FaceScreen() {
  const ready = useReady();
  const access = useWorkAccess();
  const { status } = usePrimary();
  const screen = usePrefs((prefs) => prefs.homeScreen);
  const { dark } = useTheme();
  const bots = useBots();
  // The Bots list also offers read-only bots and the way to unhide the last hidden bot.
  const available = screen === "bots" ? bots : homeBots(bots, access);
  if (!available.length) return ready ? <Home /> : <FaceConnecting />;
  if (screen === "faces") return <><FaceHome /><HomeLink /></>;
  // If a known primary is offline or gone, the list offers the existing recovery flow.
  const list = screen === "bots" || status?.kind === "away" || status?.kind === "missing";
  // The bands' clock color stays with this route when someone changes their Home screen.
  return <>
    <Stack.Screen options={{ statusBarStyle: dark ? "light" : "dark" }} />
    {list ? <BotsPage /> : <BotHome landing />}
  </>;
}

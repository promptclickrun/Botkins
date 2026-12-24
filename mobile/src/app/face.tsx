// Face Home: where the app opens. Without a bot to show yet, the first steps, with the Face menu. Before
// anything came from the computer, how the connection is.
import FaceConnecting, { HomeLink } from "@/features/face/FaceConnecting";
import FaceHome from "@/features/face/FaceHome";
import Home from "@/features/home/Home";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useBots, useReady } from "@/state/hooks";

export default function FaceScreen() {
  const ready = useReady();
  const access = useWorkAccess();
  if (homeBots(useBots(), access).length) return <><FaceHome /><HomeLink /></>;
  return ready ? <Home /> : <FaceConnecting />;
}

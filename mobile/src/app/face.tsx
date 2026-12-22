// Face Home: where the app opens. Without a bot to show yet, the first steps, with the Face menu.
import FaceHome from "@/features/face/FaceHome";
import Home from "@/features/home/Home";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useBots, useReady } from "@/state/hooks";
import { Loading } from "@/ui";

export default function FaceScreen() {
  const synced = useReady();
  const access = useWorkAccess();
  if (homeBots(useBots(), access).length) return <FaceHome />;
  return synced ? <Home /> : <Loading />;
}

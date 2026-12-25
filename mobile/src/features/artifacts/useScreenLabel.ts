import { Platform } from "react-native";
import { useShape, useTablet } from "@/ui/useShape";
import { screenLabel } from "./pages";

/** What this device is called to a bot that checks its page. */
export function useScreenLabel() {
  const { duo, viewport, pose } = useShape();
  const tablet = useTablet();
  return screenLabel({ ios: Platform.OS === "ios", tablet, duo, width: viewport.width, height: viewport.height, folded: pose !== "flat" });
}

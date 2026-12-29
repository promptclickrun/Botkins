import { Dimensions, Platform } from "react-native";
import { isTablet } from "@/ui/shape";

/** The window at launch is tablet sized (isTablet in src/ui/shape.ts): an iPad, an Android tablet or an opened foldable. */
function startsOnTablet(): boolean {
  try {
    const { width, height } = Dimensions.get("window");
    return isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && !!Platform.isPad });
  } catch {
    return false;
  }
}

// A resize may rearrange the window, but must never switch Home or the Return key mid-chat.
export const tabletAtStart = startsOnTablet();

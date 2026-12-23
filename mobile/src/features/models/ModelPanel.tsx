// The chat's model and thinking picker as a panel under its button (ui/PullPanel.tsx): a tap or a
// pull on the model's mark opens it. The picker itself is ModelPicker's, as in its sheet.
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { PullPanel } from "@/ui/PullPanel";
import { WorkPage } from "@/ui/Screen";
import ModelPicker from "./ModelPicker";

type Target = { scope: "chat" | "message"; id: string };

/** `hold` runs as the panel opens: a project chat holds the pick for its next message. */
export function modelPanel(target: Target, hold?: () => void): PullPanel {
  return { dismiss: "Close model picker", render: (close) => <Body {...target} close={() => close()} />, onShow: (shown) => { if (shown) hold?.(); } };
}

function Body({ scope, id, close }: Target & { close: () => void }) {
  const box = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const top = insets.top + 58;
  const height = Math.max(0, Math.min(640, box.height - top - Math.max(insets.bottom, keyboard) - 12));
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <View style={{ position: "absolute", top, end: insets.right + 12, width: Math.min(420, box.width - insets.left - insets.right - 24), height, borderRadius: 28, overflow: "hidden" }}>
        <WorkPage.Provider value={close}>
          <ModelPicker scope={scope} id={id} close={close} />
        </WorkPage.Provider>
      </View>
    </View>
  );
}

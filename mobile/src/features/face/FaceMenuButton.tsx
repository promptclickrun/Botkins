// The Menu button of every main screen (Home, Bots, Channels, Flows, Marketplace, Settings, Wiki):
// they never show Back, however they were opened. On a Duo with the Touch Bar it is in the bar, at
// the bottom, where a chat has it.
import { useIsFocused } from "expo-router";
import { Menu } from "lucide-react-native";
import { useState } from "react";
import { chatButtons } from "@/features/chat/duoActions";
import { DuoBar } from "@/features/chat/DuoWork";
import { IconButton, useShape } from "@/ui";
import { workSlots } from "@/ui/duoLayout";
import { Pull, railButton, usePullOpen } from "@/ui/PullPanel";
import { menuPanel } from "./FaceMenu";

export function FaceMenuButton({ size = 48, variant, color, onMenu }: {
  size?: number;
  variant?: "soft";
  color?: string;
  /** Told when the menu opens and closes, for a screen whose look depends on it. */
  onMenu?: (open: boolean) => void;
}) {
  const shape = useShape();
  const rail = shape.hasWorkRail && workSlots(shape.viewport.height) > 0;
  const [ready, setReady] = useState(false);
  // The bar is the focused screen's alone, as a chat's buttons are.
  const focused = useIsFocused();
  const openPanel = usePullOpen();
  const panel = () => menuPanel(onMenu);
  return (
    <>
      {!(rail && ready) && (
        <Pull panel={panel}>
          {(press) => <IconButton icon={Menu} label="Menu" size={size} variant={variant} color={color} onPress={press} />}
        </Pull>
      )}
      {/* The system's bar takes taps only: the menu grows from the button's place there. */}
      {rail && focused && <DuoBar actions={chatButtons({})} pick={() => openPanel?.(panel(), railButton(shape, 0))} onReady={setReady} />}
    </>
  );
}

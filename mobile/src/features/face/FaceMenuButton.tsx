// The Menu button of every main screen (Home, Bots, Channels, Flows, Marketplace, Settings, Wiki):
// they never show Back, however they were opened. On a Duo with the Touch Bar it is in the bar, at
// the bottom, where a chat has it. On Home, where nothing is behind the screen, a swipe from the edge
// brings the menu in too.
import { useIsFocused } from "expo-router";
import { Menu } from "lucide-react-native";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { chatButtons } from "@/features/chat/duoActions";
import { DuoBar, hasDuoMenus } from "@/features/chat/DuoWork";
import { IconButton, useEdgePaneRegistration, useShape } from "@/ui";
import { workSlots } from "@/ui/duoLayout";
import { Pull, railButton, useEdgeDrag, usePullOpen } from "@/ui/PullPanel";
import { type FaceAction, faceButtons, pickFaceAction } from "./faceBar";
import { menuPanel, useMenuTravel } from "./FaceMenu";

export function FaceMenuButton({ size = 48, variant, color, onMenu, toolbar, header, onToolbarPlaced }: {
  toolbar?: readonly FaceAction[];
  header?: (leading: ReactNode, moved: boolean) => ReactNode;
  size?: number;
  variant?: "soft" | "glass";
  color?: string;
  /** For screens whose Page owns the header separately from the leading button. */
  onToolbarPlaced?: (placed: boolean) => void;
  /** Told when the menu opens and closes, for a screen whose look depends on it. */
  onMenu?: (open: boolean) => void;
}) {
  const shape = useShape();
  const slots = shape.hasWorkRail ? workSlots(shape.viewport.height) : 0;
  const rail = slots > 0;
  const [ready, setReady] = useState(false);
  // The bar is the focused screen's alone, as a chat's buttons are.
  const focused = useIsFocused();
  const openPanel = usePullOpen();
  const panel = () => menuPanel(onMenu);
  const drag = useEdgeDrag(panel, useMenuTravel());
  // EdgeSwipeHost listens on the first page only: over Home, the same swipe is Back.
  useEdgePaneRegistration({ active: focused, leading: drag && { label: "Menu", drag, open: () => { drag.begin(); drag.end(true); } } });
  // UIKit can move unpinned items into More on a short bar. Leave room for
  // that button and the pinned Menu. Older bridges can still host Menu alone.
  const commands = focused && slots > 1 && toolbar && (hasDuoMenus || !toolbar.some(item => item.menu))
    ? toolbar : [];
  const placed = rail && focused && ready;
  const moved = placed && commands.length > 0;
  useLayoutEffect(() => { onToolbarPlaced?.(moved); }, [onToolbarPlaced, moved]);
  const button = !placed && (
    <Pull panel={panel}>
      {(press) => <IconButton icon={Menu} label="Menu" size={size} variant={variant} color={color} onPress={press} />}
    </Pull>
  );
  return (
    <>
      {header ? header(button, moved) : button}
      {/* Keep the native anchor mounted even if the entire top row moves. */}
      {rail && focused && <DuoBar<string>
        actions={[...faceButtons(commands), ...chatButtons({})]}
        pick={key => {
          if (!placed) return;
          if (key === "menu") openPanel?.(panel(), railButton(shape, 0));
          else pickFaceAction(commands, key);
        }}
        onReady={setReady} />}
    </>
  );
}

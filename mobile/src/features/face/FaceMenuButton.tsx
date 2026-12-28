// The Menu button of every main screen (Home, Bots, Channels, Flows, Marketplace, Settings, Wiki):
// they never show Back, however they were opened. On a Duo with the Touch Bar it is in the bar, at
// the bottom, where a chat has it. On Home, where nothing is behind the screen, a swipe from the edge
// brings the menu in too.
import { useIsFocused } from "expo-router";
import { Menu } from "lucide-react-native";
import { useEffect, useState } from "react";
import { chatButtons } from "@/features/chat/duoActions";
import { DuoBar } from "@/features/chat/DuoWork";
import { IconButton, useEdgePaneRegistration, useShape } from "@/ui";
import { workSlots } from "@/ui/duoLayout";
import { Pull, railButton, useEdgeDrag, usePullOpen } from "@/ui/PullPanel";
import { menuPanel, useMenuTravel } from "./FaceMenu";

export function FaceMenuButton({ size = 48, variant, color, onMenu, close }: {
  size?: number;
  variant?: "soft" | "glass";
  color?: string;
  /** A dismissible page can share Menu's rail. Its own Close stays in the header until UIKit is ready. */
  close?: { label: string; run: () => void; onPlaced: (placed: boolean) => void };
  /** Told when the menu opens and closes, for a screen whose look depends on it. */
  onMenu?: (open: boolean) => void;
}) {
  const shape = useShape();
  const slots = shape.hasWorkRail ? workSlots(shape.viewport.height) : 0;
  const rail = slots > 0;
  const [ready, setReady] = useState(false);
  // The bar is the focused screen's alone, as a chat's buttons are.
  const focused = useIsFocused();
  const onPlaced = close?.onPlaced;
  const withClose = !!close && slots > 1;
  useEffect(() => { onPlaced?.(withClose && focused && ready); }, [onPlaced, withClose, focused, ready]);
  const openPanel = usePullOpen();
  const panel = () => menuPanel(onMenu);
  const drag = useEdgeDrag(panel, useMenuTravel());
  // EdgeSwipeHost listens on the first page only: over Home, the same swipe is Back.
  useEdgePaneRegistration({ active: focused, leading: drag && { label: "Menu", drag, open: () => { drag.begin(); drag.end(true); } } });
  return (
    <>
      {!(rail && ready) && (
        <Pull panel={panel}>
          {(press) => <IconButton icon={Menu} label="Menu" size={size} variant={variant} color={color} onPress={press} />}
        </Pull>
      )}
      {/* The system's bar takes taps only: the menu grows from the button's place there. */}
      {rail && focused && <DuoBar
        actions={withClose ? [{ key: "close", label: close.label, symbol: "xmark", value: "" }, ...chatButtons({})] : chatButtons({})}
        pick={key => key === "close" ? close?.run() : openPanel?.(panel(), railButton(shape, 0))}
        onReady={setReady} />}
    </>
  );
}

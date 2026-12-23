// The Menu button of every main screen (Home, Bots, Channels, Flows, Marketplace, Settings, Wiki):
// they never show Back, however they were opened. On a Duo with the Touch Bar it is in the bar, at
// the bottom, where a chat has it.
import { useIsFocused } from "expo-router";
import { Menu } from "lucide-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";
import { chatButtons } from "@/features/chat/duoActions";
import { DuoBar } from "@/features/chat/DuoWork";
import { IconButton, useShape } from "@/ui";
import { workSlots } from "@/ui/duoLayout";
import { FaceMenu } from "./FaceMenu";

export function FaceMenuButton({ size = 48, variant, color, menu }: {
  size?: number;
  variant?: "soft";
  color?: string;
  /** The open menu, held by a screen whose look depends on it. */
  menu?: { open: boolean; show: (open: boolean) => void };
}) {
  const own = useState(false);
  const open = menu?.open ?? own[0], show = menu?.show ?? own[1];
  const shape = useShape();
  const rail = shape.hasWorkRail && workSlots(shape.viewport.height) > 0;
  const [ready, setReady] = useState(false);
  // The bar is the focused screen's alone, as a chat's buttons are.
  const focused = useIsFocused();
  const press = () => { Keyboard.dismiss(); show(true); };
  return (
    <>
      {!(rail && ready) && <IconButton icon={Menu} label="Menu" size={size} variant={variant} color={color} onPress={press} />}
      {rail && focused && <DuoBar actions={chatButtons({})} pick={press} onReady={setReady} />}
      <FaceMenu visible={open} close={() => show(false)} />
    </>
  );
}

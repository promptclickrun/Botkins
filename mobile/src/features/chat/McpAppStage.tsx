// The place over a chat where an MCP App's page is full screen (McpAppCard.tsx moves it here). It is
// in the chat's own window, not a Modal: Android can only move a view without reloading it there.
import { usePreventRemove } from "expo-router";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { BackHandler, StyleSheet, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PortalHost } from "react-native-teleport";
import { leaveFull, useMcpStage } from "./mcpStage";

export function McpAppStage({ name }: { name: string }) {
  const open = useMcpStage((state) => !!state.open[name]);
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const box = useRef<ComponentRef<typeof View>>(null);
  const [place, setPlace] = useState({ x: 0, y: 0, width: window.width, height: window.height });
  const measure = () => box.current?.measureInWindow((x, y, width, height) => {
    if (width && height) setPlace((old) => old.x === x && old.y === y && old.width === width && old.height === height ? old : { x, y, width, height });
  });
  // Only the part of each safe area, and of the keyboard, that lies over this chat.
  const top = Math.max(0, insets.top - place.y);
  const left = Math.max(0, insets.left - place.x);
  const right = Math.max(0, insets.right - (window.width - place.x - place.width));
  const bottom = Math.max(0, (keyboard || insets.bottom) - (window.height - place.y - place.height));
  useEffect(() => { useMcpStage.setState(({ room }) => ({ room: { ...room, [name]: { top, right, bottom, left } } })); }, [name, top, right, bottom, left]);
  useEffect(() => () => leaveFull(name), [name]);
  // Back, by button or swipe, closes the page, not the chat.
  usePreventRemove(open, () => leaveFull(name));
  useEffect(() => {
    if (!open) return;
    measure();
    const back = BackHandler.addEventListener("hardwareBackPress", () => { leaveFull(name); return true; });
    return () => back.remove();
  }, [open, name]);
  return (
    <View ref={box} collapsable={false} pointerEvents="box-none" onLayout={measure} style={[StyleSheet.absoluteFill, { zIndex: 30 }]}>
      <PortalHost name={name} style={StyleSheet.absoluteFill} />
    </View>
  );
}

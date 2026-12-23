import { requireNativeView, requireOptionalNativeModule } from "expo";
import { type Ref, useRef, useState } from "react";
import { Alert, Platform, Pressable, ScrollView, View, type ViewProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePageInsets } from "@/ui/windowRegion";
import { radius, space, T, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import { NEEDS_UPDATE } from "./native";

type Canvas = { clear(): Promise<void>; undo(): Promise<void>; redo(): Promise<void>; save(): Promise<string> };
type Drawing = { hasInk: boolean; canRedo?: boolean };
const Sketch = requireOptionalNativeModule("BotkinsSketch") ? requireNativeView<ViewProps & {
  ref: Ref<Canvas>;
  tool?: string;
  ink?: string;
  onDrawingChange: (event: { nativeEvent: Drawing }) => void;
}>("BotkinsSketch") : null;
const inks = { Black: "#121212", Blue: "#0063D1", Red: "#CD2430", Green: "#007B45", Yellow: "#FFBC00" };

export function SketchSheet({ close, onAdd }: { close: () => void; onAdd: (uri: string) => void }) {
  const { colors } = useTheme();
  const insets = usePageInsets(useSafeAreaInsets());
  const canvas = useRef<Canvas>(null);
  const [drawing, setDrawing] = useState<Drawing>({ hasInk: false });
  const [tool, setTool] = useState("Pen");
  const [ink, setInk] = useState(inks.Black);
  const [busy, setBusy] = useState(false);
  const act = async (action: keyof Canvas) => {
    const view = canvas.current;
    if (!view || busy) return;
    setBusy(true);
    try {
      const result = await view[action]();
      if (canvas.current === view && typeof result === "string") onAdd(result);
    } catch (error) {
      if (canvas.current === view) Alert.alert("Couldn't update the sketch", error instanceof Error ? error.message : "Try again.");
    } finally {
      if (canvas.current === view) setBusy(false);
    }
  };
  const confirm = (action: "Discard" | "Clear") => {
    if (busy) return;
    if (!drawing.hasInk && !drawing.canRedo) return close();
    Alert.alert(`${action} this sketch?`, "", [
      { text: "Cancel", style: "cancel" },
      { text: action, style: "destructive", onPress: () => action === "Discard" ? close() : void act("clear") },
    ]);
  };
  const button = (label: string, press: () => void, disabled = false, selected = false) => (
    <Pressable key={label} accessibilityRole="button" accessibilityState={{ selected, disabled: disabled || busy }} disabled={disabled || busy} onPress={press}
      style={{ minWidth: 44, minHeight: 44, justifyContent: "center", alignItems: "center", borderRadius: radius.pill, paddingHorizontal: space.md, backgroundColor: selected ? colors.ink : colors.raised }}>
      <T weight="600" style={{ color: disabled ? colors.muted : selected ? colors.raised : colors.ink }}>{label}</T>
    </Pressable>
  );
  return (
    <Modal animationType="none" supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} onRequestClose={() => confirm("Discard")}>
      <View style={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right, backgroundColor: colors.raised }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: space.sm, flexWrap: "wrap" }}>
          {button("Cancel", () => confirm("Discard"))}
          {button("Clear", () => confirm("Clear"), !drawing.hasInk)}
          {button("Add", () => void act("save"), !drawing.hasInk, drawing.hasInk)}
        </View>
        {Sketch ? <Sketch ref={canvas} style={{ flex: 1, backgroundColor: "white" }} accessibilityLabel="Sketch canvas"
          {...(Platform.OS === "android" ? { ink, tool } : {})}
          onDrawingChange={({ nativeEvent: { hasInk, canRedo } }) => setDrawing({ hasInk, canRedo })} /> : <T>{NEEDS_UPDATE}</T>}
        {Sketch && Platform.OS === "android" && <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={{ padding: space.sm, alignItems: "center" }}>
          {button("Undo", () => void act("undo"), !drawing.hasInk)}
          {button("Redo", () => void act("redo"), !drawing.canRedo)}
          {["Pen", "Highlighter", "Eraser"].map(name => button(name, () => setTool(name), false, tool === name))}
          {Object.entries(inks).map(([name, color]) => <Pressable key={name} accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ selected: color === ink }}
            onPress={() => { setInk(color); if (tool === "Eraser") setTool("Pen"); }} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: color, borderWidth: color === ink ? 3 : 0, borderColor: colors.muted }} />
          </Pressable>)}
        </ScrollView>}
      </View>
    </Modal>
  );
}

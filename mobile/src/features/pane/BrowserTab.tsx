import { Image } from "expo-image";
import { type ComponentRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, StyleSheet, TextInput, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { ScreenGestures } from "@/features/remote/gestures";
import { Stage } from "@/features/remote/Stage";
import { browserTabLink } from "@/state/link";
import { Button, radius, space, T, useTheme } from "@/ui";
import { HAND_BACK, RESUME_TOOLS, tabViewer, type TabInput, type TabView } from "../../../../desktop/src/shared/tabViewer";
import { holdScreen } from "./watching";

export function BrowserTab({ computer, close }: { computer: string; close: () => void }) {
  const [retry, setRetry] = useState(0);
  return <Viewer key={retry} computer={computer} close={close} reconnect={() => setRetry(n => n + 1)} />;
}

function Viewer({ computer, close, reconnect }: { computer: string; close: () => void; reconnect: () => void }) {
  const [view, paint] = useState<TabView>({ message: "Connecting to browser…" });
  const [ready, setReady] = useState(false);
  const session = useRef<ReturnType<typeof tabViewer> | null>(null);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const { colors } = useTheme();
  const control = !!view.controlling && !!view.picture && ready;
  const values = { scale: useSharedValue(1), x: useSharedValue(0), y: useSharedValue(0), pointerX: useSharedValue(.5), pointerY: useSharedValue(.5) };
  const send = (event: TabInput) => { void session.current?.input(event); };
  const out = { send, clicked: () => {}, grabbed: () => {} };
  const [gestures] = useState(() => new ScreenGestures(values, out));
  useLayoutEffect(() => { gestures.configure({ mode: "touch", control, out }); }, [gestures, control]);
  useEffect(() => {
    const release = holdScreen(computer);
    const viewer = tabViewer(browserTabLink(computer), paint);
    session.current = viewer;
    return () => { session.current = null; gestures.dispose(); viewer.stop(); release(); };
  }, [computer, gestures]);
  function confirm() {
    const viewer = session.current;
    const recovery = view.canRecover;
    Alert.alert(recovery ? "Resume tools" : "Hand back", recovery ? RESUME_TOOLS : HAND_BACK, [{ text: "Cancel", style: "cancel" },
      { text: recovery ? "Confirm resume" : "Hand back", onPress: () => void (recovery ? viewer?.recover() : viewer?.back()) }]);
  }
  return <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, padding: space.md, gap: space.sm }}>
    <T variant="subhead" accessibilityLiveRegion="polite">{view.message}</T>
    {!!view.error && <T variant="footnote">{view.error}</T>}
    {view.picture ? <Stage size={view.picture} display={view.picture} name="working browser tab" gestures={gestures} values={values}
      control={control} mode="touch" drawn={() => {}} video={<Image source={{ uri: view.picture.uri }} cachePolicy="none" style={StyleSheet.absoluteFill} contentFit="contain" onLoad={() => setReady(true)} />} />
      : <View style={{ flex: 1 }} />}
    {control && <>
      <T variant="footnote" color="muted">Tap a field, then type below. Scroll with two fingers.</T>
      <TextInput ref={field} accessibilityLabel="Type in browser" placeholder="Type and press Send" placeholderTextColor={colors.muted}
        autoCapitalize="none" autoCorrect={false} autoComplete="off" importantForAutofill="no" secureTextEntry maxLength={2000} returnKeyType="send"
        style={{ minHeight: 44, paddingHorizontal: space.md, backgroundColor: colors.surface, borderRadius: radius.md, color: colors.ink }}
        onSubmitEditing={event => { const text = event.nativeEvent.text; field.current?.clear(); if (text) send({ type: "text", text }); }} />
      <View style={row}>{["Tab", "Backspace", "Enter", "Esc"].map(name => <Button key={name} title={name} variant="ghost"
        onPress={() => send({ type: "key", key: name === "Esc" ? "escape" : name.toLowerCase() })} />)}</View>
    </>}
    <View style={row}>
      {view.canTake && <Button title="Take control" disabled={!!view.picture && !ready} onPress={() => void session.current?.take()} />}
      {view.controlling && <Button title="Hand back" onPress={confirm} />}
      {view.canRecover && <Button title="Resume tools" onPress={confirm} />}
      {view.disconnected && <Button title="Reconnect" onPress={reconnect} />}
      <Button title="Stop" variant="secondary" onPress={() => { session.current?.stop(); close(); }} />
    </View>
  </KeyboardAvoidingView>;
}

const row = { flexDirection: "row", flexWrap: "wrap", gap: space.xs, justifyContent: "center" } as const;

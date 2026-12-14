// The side pane's screen tab: the computer's screen, live, as large as the tab allows, and under it
// a shortcut to Control computer to use the pointer and keyboard. The tab
// can also switch to a separate owner-only browser session on explicit request.
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { fitPicture } from "@/features/remote/gestures";
import { useScreenKey } from "@/features/pane/watching";
import { Button, radius, space, T, useOnShow, useTheme } from "@/ui";
import { useOnline, usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { RECOVERY_CAPABILITY, TAB_CAPABILITY } from "../../../../desktop/src/shared/tabViewer";
import { BrowserTab } from "./BrowserTab";
import { useIsFocused } from "expo-router";
import { checkOwner, useOwnerCheck } from "@/features/credentials/shared";
import { pooledEntries } from "@/state/link";
import { hostOfId } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { GateCover, gateHasAction, gateLabel, ScreenPicture, useLiveScreen } from "./LiveScreen";
import { screenGate, screenLabel } from "./screenLive";

export function PaneScreen({ chatId }: { chatId: string }) {
  const host = useScreenKey();
  const unified = useApp(state => state.unified);
  const settings = useApp(state => state.settingsHostId);
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const target = unified ? hostOfId(chatId, primary) : primary;
  if (unified && target && (target !== primary || (settings && settings !== target))) return <PooledBrowser key={target} computer={target} />;
  return <ScreenTab key={host} />;
}

// Never borrow the primary computer's screen, grants or membership for another chat.
function PooledBrowser({ computer }: { computer: string }) {
  "use no memo"; // Pooled parts update in place, including changes to the host's Screen level.
  const [browser, setBrowser] = useState(false);
  const shown = useOnShow();
  const focused = useIsFocused();
  const front = useAppActive(shown && focused);
  const owner = useOwnerCheck();
  useApp(s => s.unifiedHosts);
  useApp(s => s.parts);
  const entry = pooledEntries().find(e => e.pairing.serverId === computer);
  const online = entry?.link === "online";
  const { meta, host } = entry?.parts ?? {};
  const gate = screenGate({ capabilities: meta?.capabilities, member: meta?.you?.kind === "member", host, owner: owner === "unknown" ? "unasked" : owner });
  const recovery = gate.kind === "off" && meta?.capabilities.includes(RECOVERY_CAPABILITY);
  const available = online && entry?.synced && front && (gate.kind === "open" || (recovery && owner === "open")) && meta?.capabilities.includes(TAB_CAPABILITY);
  useEffect(() => { if (!available) setBrowser(false); }, [available]);
  if (!online || !entry?.synced) return <T>Reconnect to this computer first.</T>;
  if (gate.kind === "covered" && meta?.capabilities.includes(TAB_CAPABILITY)) return <Button title="Show browser" loading={gate.checking}
    onPress={() => void checkOwner("Show the working browser tab").then(setBrowser)} />;
  if (gate.kind !== "open" && !recovery) return <GateCover gate={gate} />;
  if (!meta?.capabilities.includes(TAB_CAPABILITY)) return <T>Update Botkins on this computer to show its working browser tab.</T>;
  if (browser && available) return <BrowserTab computer={computer} close={() => setBrowser(false)} />;
  if (recovery) return <Button title="Check paused tools" disabled={!front} onPress={() => void checkOwner("Check paused tools").then(setBrowser)} />;
  return <Button title="Show browser" disabled={!available} onPress={() => setBrowser(true)} />;
}

function ScreenTab() {
  const { colors } = useTheme();
  const shown = useOnShow();
  const [source, setSource] = useState<"screen" | "browser" | "stopped">("screen");
  const screen = useLiveScreen("pane", { role: "live", visible: shown, browser: source !== "screen" });
  const computer = useScreenKey();
  const supported = usePart("meta")?.capabilities?.includes(TAB_CAPABILITY);
  const recovery = usePart("meta")?.capabilities?.includes(RECOVERY_CAPABILITY) && screen.gate.kind === "off";
  const owner = useOwnerCheck();
  const online = useOnline();
  const synced = useApp(state => state.synced);
  const [box, setBox] = useState({ width: 0, height: 0 });
  // The picture's proportions, fitted in the tab and centered.
  const fit = fitPicture(box, { width: screen.ratio * 1000, height: 1000 });
  const open = screen.gate.kind === "open";
  const eligible = (open || (recovery && owner === "open")) && supported && screen.front && online && synced && computer;
  useEffect(() => { if (source === "browser" && !eligible) setSource("stopped"); }, [eligible, source]);
  if (source === "browser" && eligible) return <BrowserTab computer={eligible} close={() => setSource("stopped")} />;
  if (source !== "screen") return <View style={{ padding: space.lg, gap: space.md }}>
    <T>Viewing stopped. If you took control, bots stay paused until you hand back.</T>
    {!!eligible && <Button title={recovery ? "Check paused tools" : "Show browser"} onPress={() => setSource("browser")} />}
    <Button title="Show screen" variant="secondary" onPress={() => setSource("screen")} />
  </View>;

  return (
    <View style={{ flex: 1, paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.md }}>
      <View style={{ flex: 1 }} onLayout={({ nativeEvent }) => setBox({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}>
        {fit.imageWidth > 0 && (
          <View
            accessible={!gateHasAction(screen.gate)}
            accessibilityLabel={open ? screenLabel("pane", screen.look) : gateLabel(screen.gate)}
            style={{
              position: "absolute",
              left: fit.left,
              top: fit.top,
              width: fit.imageWidth,
              height: fit.imageHeight,
              borderRadius: radius.lg,
              overflow: "hidden",
              backgroundColor: colors.surface,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.line,
            }}
          >
            {open ? <ScreenPicture screen={screen} /> : <GateCover gate={screen.gate} />}
          </View>
        )}
      </View>
      {supported && !!computer && online && synced && screen.front && (open || recovery || screen.gate.kind === "covered") &&
        <Button title={recovery ? "Check paused tools" : "Show browser"} variant="secondary" wide onPress={async () => {
          if (await checkOwner(recovery ? "Check paused tools" : "Show the working browser tab")) setSource("browser");
        }} />}
      {open && supported === false && <T variant="footnote" color="muted">Update Botkins on this computer to show its working browser tab.</T>}
      {!!screen.viewerLabel && <Button title={screen.viewerLabel} wide onPress={screen.openViewer} />}
    </View>
  );
}

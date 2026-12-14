// Full-bleed Option A (Compact Studio) iOS Simulator & Android Emulator viewer for the phone sheet.
// Uses the existing Link WebSocket with relay-aware saver pacing and zero background polling.
import { MenuView } from "@react-native-menu/menu";
import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { ArrowLeft, Home, Lock, Pause, Play, Power, RefreshCw, Send, Smartphone, Square } from "lucide-react-native";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, TextInput, View, type GestureResponderEvent } from "react-native";
import { fitPicture } from "@/features/remote/gestures";
import type { PanePanel, SimulatorDevice, SimulatorFrame, SimulatorHost } from "@/link/types";
import { useOnline, usePart, useSettings } from "@/state/hooks";
import { api, callHost, pooledEntries } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { Button, EmptyState, radius, space, T, useOnShow, useTheme } from "@/ui";
import { createSimulatorInput, simulatorReadiness } from "../../../../desktop/src/shared/simulatorInput";
import { simulatorFeedPlan, touchToNormalized } from "./deviceMath";

type Props = { panel: PanePanel; chatId: string };

export function PaneDevice({ panel, chatId }: Props) {
  const unified = useApp((s) => s.unified);
  const primaryId = useApp((s) => s.pairing?.serverId ?? null);
  const chatHostId = unified ? hostOfId(chatId, primaryId) : primaryId;
  const key = JSON.stringify([chatHostId, chatId, panel.id, panel.hostId, panel.deviceId, panel.platform]);
  return <DeviceViewer key={key} panel={panel} chatId={chatId} chatHostId={chatHostId} unified={unified} />;
}

function DeviceViewer({ panel, chatId, chatHostId, unified }: Props & { chatHostId: string | null; unified: boolean }) {
  const { colors } = useTheme();
  const unifiedHosts = useApp((s) => s.unifiedHosts);
  const synced = useApp((s) => s.synced);
  const primaryMeta = usePart("meta");
  const primarySettings = useSettings();
  const primaryOnline = useOnline();
  const route = useApp((s) => s.route);
  const focused = useIsFocused();
  const shown = useOnShow();
  const active = useAppActive(focused && shown);

  const hostEntry = unified ? pooledEntries().find((e) => e.pairing.serverId === chatHostId) : undefined;
  const meta = unified ? hostEntry?.parts.meta : primaryMeta;
  const settings = unified ? hostEntry?.parts.settings : primarySettings;
  const online = unified ? hostEntry?.synced && unifiedHosts.find((h) => h.id === chatHostId)?.state === "online" : primaryOnline && synced;

  const supported = Boolean(meta?.capabilities.includes("simulators-v1"));
  const isMember = meta?.you?.kind === "member";
  const enabled = settings?.deviceSimulators === true;

  const [hosts, setHosts] = useState<SimulatorHost[]>([]);
  const [devices, setDevices] = useState<SimulatorDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(panel.deviceId || "");
  const [selectedHostId, setSelectedHostId] = useState(panel.deviceId && panel.hostId ? panel.hostId : "all");
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [frame, setFrame] = useState<SimulatorFrame | null>(null);
  const [error, setError] = useState("");
  const [inputError, setInputError] = useState("");
  const [frameError, setFrameError] = useState("");
  const [textInput, setTextInput] = useState("");
  const [box, setBox] = useState({ width: 0, height: 0 });

  const input = useRef<ReturnType<typeof createSimulatorInput> | null>(null);
  const scan = useRef(0);

  const refresh = useCallback(async () => {
    if (!supported || isMember || !enabled || !online) return;
    const request = ++scan.current;
    setLoading(true);
    setError("");
    try {
      const [h, res] = await Promise.all([
        api["simulators.hosts"]({ chatId }),
        api["simulators.list"]({ chatId, hostId: "all" }),
      ]);
      if (request !== scan.current) return;
      setHosts(h);
      setDevices(res.devices);
      if (!selectedDeviceId && res.devices.length > 0) {
        const booted = res.devices.find((d) => d.state.toLowerCase() === "booted") ?? res.devices[0];
        setSelectedDeviceId(booted.id);
        setSelectedHostId(booted.hostId);
      }
      if (res.errors?.length && res.devices.length === 0) {
        setError(res.errors.map((e) => `${e.hostName}: ${e.error}`).join("; "));
      }
    } catch (e) {
      if (request === scan.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request === scan.current) setLoading(false);
    }
  }, [supported, isMember, enabled, online, chatId, selectedDeviceId]);

  useEffect(() => {
    void refresh();
    return () => { scan.current++; };
  }, [supported, isMember, enabled, online, chatId]);

  const activeDevice = useMemo(() => {
    const exact = devices.find((d) => d.id === selectedDeviceId && (selectedHostId === "all" || d.hostId === selectedHostId));
    if (exact) return exact;
    if (panel.deviceId && panel.deviceId === selectedDeviceId && (selectedHostId === "all" || panel.hostId === selectedHostId)) {
      return {
        id: panel.deviceId,
        name: panel.deviceName || panel.title || panel.deviceId,
        platform: panel.platform || "ios",
        state: "Booted",
        hostId: panel.hostId || "local",
        hostName: panel.hostName || "This computer",
        local: !panel.hostId || panel.hostId === "local",
      } satisfies SimulatorDevice;
    }
    return null;
  }, [devices, selectedDeviceId, selectedHostId, panel]);

  const isBooted = activeDevice?.state?.toLowerCase() === "booted";
  const plan = simulatorFeedPlan(route ?? undefined);
  const deviceId = activeDevice?.id;
  const hostId = activeDevice?.hostId;
  const platform = activeDevice?.platform;
  const connected = supported && enabled && online && !isMember && isBooted && !busyAction;
  const streaming = connected && active && !paused;

  useLayoutEffect(() => {
    setFrame(null);
    setFrameError("");
    setInputError("");
    setTextInput("");
  }, [deviceId, hostId, platform, isBooted]);

  useLayoutEffect(() => {
    if (!connected || !active) setFrame(null);
    if (!streaming || !deviceId || !hostId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (!alive) return;
      try {
        const next = await api["simulators.frame"]({
          chatId, hostId, deviceId, platform,
          maxWidth: plan.maxWidth,
          quality: plan.quality,
        });
        if (alive) {
          if (next.deviceId !== deviceId || next.platform !== platform) throw new Error("Simulator changed. Refresh the device list.");
          setFrame(next);
          setFrameError("");
        }
      } catch (e) {
        if (alive) setFrameError(e instanceof Error ? e.message : String(e));
      } finally {
        if (alive) timer = setTimeout(tick, plan.gapMs);
      }
    };

    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [connected, active, streaming, chatId, deviceId, hostId, platform, plan.gapMs, plan.maxWidth, plan.quality]);

  const { mode, notice } = simulatorReadiness(frame, !!meta?.capabilities.includes("simulator-touch-v1"));
  const inputHost = frame?.hostId;
  const ready = !!(streaming && mode && !frameError && chatHostId && inputHost);
  useLayoutEffect(() => {
    if (!ready || !mode || !chatHostId || !deviceId || !inputHost) return;
    const queue = createSimulatorInput({
      mode, swipeThreshold: 0.035,
      // Pin the Link computer as well as its execution node, including a late cancel.
      send: (action) => callHost(chatHostId, "simulators.input", { hostId: inputHost, deviceId, platform, action }),
      onError: setInputError,
      onDelivered(action) {
        setInputError("");
        if (action.kind === "text") setTextInput((draft) => draft === action.text ? "" : draft);
      },
    });
    input.current = queue;
    return () => {
      input.current = null;
      queue.dispose();
    };
  }, [ready, mode, chatHostId, deviceId, inputHost, platform]);

  const toggleBoot = async () => {
    if (!activeDevice || !online || busyAction) return;
    input.current?.cancel();
    setBusyAction(isBooted ? "shutdown" : "boot");
    setError("");
    try {
      if (isBooted) {
        await api["simulators.shutdown"]({ chatId, hostId: activeDevice.hostId, deviceId: activeDevice.id, platform: activeDevice.platform });
        setFrame(null);
      } else {
        await api["simulators.boot"]({ chatId, hostId: activeDevice.hostId, deviceId: activeDevice.id, platform: activeDevice.platform });
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  if (isMember) {
    return <EmptyState icon={Smartphone} title="Owner-only simulator" text="Only this computer's owner can use live simulators." />;
  }
  if (!supported) {
    return <EmptyState icon={Smartphone} title="Update desktop host" text="This computer doesn't support live simulators yet." />;
  }
  if (!enabled) {
    return (
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: space.xl, gap: space.md }}>
        <EmptyState icon={Smartphone} title="Device simulators are off" text="Turn on Device simulators in Settings › Access." />
        <Button
          title="Enable simulators"
          onPress={() => {
            const req =
              unified && chatHostId
                ? callHost(chatHostId, "setPreferences", { deviceSimulators: true })
                : api.setPreferences({ deviceSimulators: true });
            void req.catch(() => {});
          }}
        />
      </View>
    );
  }

  const fit = fitPicture(box, frame);
  const status = [inputError, notice, frameError || error].filter(Boolean).join("\n");
  const point = ({ nativeEvent: e }: GestureResponderEvent, captured = false) =>
    ready && frame ? touchToNormalized(e.locationX, e.locationY, box, frame, captured) : null;
  const finish = (e: GestureResponderEvent) => {
    const end = point(e, true);
    if (end) input.current?.end(e.nativeEvent.identifier, end);
    else input.current?.cancel(e.nativeEvent.identifier);
  };
  const submit = () => input.current?.action(textInput ? { kind: "text", text: textInput } : { kind: "key", key: "enter" });

  return (
    <View style={{ flex: 1, backgroundColor: "#0b0d12" }}>
      {/* Slim Option A top bar */}
      <View style={[styles.bar, { backgroundColor: colors.surface, borderBottomColor: colors.line }]}>
        <MenuView
          style={styles.pickerMenu}
          actions={
            devices.length > 0
              ? devices.map((d) => ({
                  id: `${d.hostId}::${d.id}`,
                  title: `${d.state.toLowerCase() === "booted" ? "● " : "○ "}${d.name}`,
                  subtitle: `${d.platform === "ios" ? "iOS" : "Android"}${hosts.length > 1 || !d.local ? ` · ${d.hostName}` : ""}`,
                }))
              : [{ id: "none", title: loading ? "Scanning…" : "No simulators found", attributes: { disabled: true } }]
          }
          onPressAction={({ nativeEvent }) => {
            const sep = nativeEvent.event.indexOf("::");
            const hostId = sep >= 0 ? nativeEvent.event.slice(0, sep) : "";
            const deviceId = sep >= 0 ? nativeEvent.event.slice(sep + 2) : nativeEvent.event;
            const chosen = devices.find((d) => d.hostId === hostId && d.id === deviceId);
            if (!chosen || !online || busyAction || (chosen.hostId === hostId && chosen.id === selectedDeviceId)) return;
            setSelectedHostId(chosen.hostId);
            setSelectedDeviceId(chosen.id);
            setFrame(null);
            void api["simulators.open"]({
              chatId,
              hostId: chosen.hostId,
              hostName: chosen.hostName,
              deviceId: chosen.id,
              deviceName: chosen.name,
              platform: chosen.platform,
            }).catch(() => {});
          }}
        >
          <View style={[styles.picker, { borderColor: colors.line, backgroundColor: colors.canvas }]}>
            <Smartphone size={14} color={colors.ink2} />
            <T variant="footnote" numberOfLines={1} style={{ flex: 1 }}>
              {activeDevice
                ? `${activeDevice.name} · ${activeDevice.platform === "ios" ? "iOS" : "Android"}${!activeDevice.local ? ` · ${activeDevice.hostName}` : ""}`
                : loading
                  ? "Scanning…"
                  : "Pick device"}
            </T>
          </View>
        </MenuView>

        {activeDevice && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isBooted ? "Shut down simulator" : "Boot simulator"}
            disabled={!online || busyAction !== null}
            onPress={() => void toggleBoot()}
            style={[styles.pillBtn, { backgroundColor: isBooted ? colors.canvas : colors.accent, borderColor: colors.line }]}
          >
            {isBooted ? <Square size={12} color={colors.danger} /> : <Power size={13} color="#fff" />}
            <T variant="caption" style={{ color: isBooted ? colors.danger : "#fff", fontWeight: "600" }}>
              {busyAction ? "…" : isBooted ? "Stop" : "Boot"}
            </T>
          </Pressable>
        )}

        <Pressable accessibilityRole="button" accessibilityLabel="Refresh simulators" onPress={() => void refresh()} style={styles.iconBtn}>
          <RefreshCw size={16} color={colors.ink2} />
        </Pressable>
      </View>

      {/* Full-bleed live simulator stage */}
      <View
        style={styles.stage}
        onLayout={({ nativeEvent }) => setBox({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}
        onStartShouldSetResponder={(e) => !!point(e)}
        onResponderGrant={(e) => {
          const start = point(e);
          if (start) input.current?.begin(e.nativeEvent.identifier, start);
        }}
        onResponderMove={(e) => {
          const next = point(e, true);
          if (next) input.current?.move(e.nativeEvent.identifier, next);
        }}
        onResponderTerminationRequest={() => false}
        onResponderTerminate={() => input.current?.cancel()}
        onTouchCancel={() => input.current?.cancel()}
        onTouchEnd={finish}
        onResponderRelease={finish}
      >
        {frame && isBooted && fit.imageWidth > 0 ? (
          <Image
            pointerEvents="none"
            source={{ uri: `data:${frame.mime};base64,${frame.data}` }}
            contentFit="contain"
            cachePolicy="none"
            style={{ position: "absolute", left: fit.left, top: fit.top, width: fit.imageWidth, height: fit.imageHeight }}
          />
        ) : activeDevice && !isBooted ? (
          <View style={styles.center}>
            <Smartphone size={28} color="#94a3b8" />
            <T variant="callout" style={{ color: "#f8fafc" }}>
              {activeDevice.name}
            </T>
            <T variant="footnote" style={{ color: "#94a3b8" }} center>
              Shut down on {activeDevice.hostName}
            </T>
            <Button title={busyAction === "boot" ? "Booting…" : "Boot simulator"} disabled={!online || busyAction !== null} onPress={() => void toggleBoot()} />
          </View>
        ) : (
          <View style={styles.center}>
            <Smartphone size={26} color="#94a3b8" />
            <T variant="footnote" style={{ color: "#cbd5e1" }} center>
              {status ||
                (activeDevice
                  ? `Connecting to ${activeDevice.name}${!activeDevice.local ? ` on ${activeDevice.hostName}` : ""}…`
                  : "No simulators found")}
            </T>
          </View>
        )}
        {!!frame && !!status && (
          <View pointerEvents="none" style={[styles.status, { backgroundColor: colors.surface }]}>
            <T variant="footnote" accessibilityLiveRegion="polite" style={{ color: inputError || frameError || error || frame.inputMode === "unavailable" ? colors.danger : colors.ink }}>
              {status}
            </T>
          </View>
        )}
      </View>

      {/* Slim Option A hardware & text bar */}
      <View style={[styles.bottomBar, { backgroundColor: colors.surface, borderTopColor: colors.line }]}>
        <Pressable disabled={!ready} accessibilityRole="button" accessibilityLabel="Home" onPress={() => input.current?.action({ kind: "key", key: "home" })} style={styles.iconBtn}>
          <Home size={16} color={ready ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!ready} accessibilityRole="button" accessibilityLabel="Back" onPress={() => input.current?.action({ kind: "key", key: "back" })} style={styles.iconBtn}>
          <ArrowLeft size={16} color={ready ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!ready} accessibilityRole="button" accessibilityLabel="Lock" onPress={() => input.current?.action({ kind: "key", key: "lock" })} style={styles.iconBtn}>
          <Lock size={16} color={ready ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!isBooted} accessibilityRole="button" accessibilityLabel={paused ? "Resume stream" : "Pause stream"} onPress={() => setPaused((p) => !p)} style={styles.iconBtn}>
          {paused ? <Play size={16} color={colors.accentText} /> : <Pause size={16} color={colors.ink2} />}
        </Pressable>
        <TextInput
          value={textInput}
          onChangeText={setTextInput}
          editable={ready}
          placeholder={isBooted ? "Type to simulator…" : "Boot to type"}
          placeholderTextColor={colors.faint}
          returnKeyType="send"
          onSubmitEditing={submit}
          style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.canvas }]}
        />
        <Pressable
          disabled={!ready}
          accessibilityRole="button"
          accessibilityLabel="Send text"
          onPress={submit}
          style={styles.iconBtn}
        >
          <Send size={15} color={ready ? colors.accentText : colors.faint} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pickerMenu: {
    flex: 1,
    minWidth: 0,
  },
  picker: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  stage: {
    flex: 1,
    width: "100%",
    backgroundColor: "#0b0d12",
    overflow: "hidden",
  },
  status: {
    position: "absolute",
    bottom: space.sm,
    left: space.sm,
    right: space.sm,
    padding: space.sm,
    borderRadius: radius.sm,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: space.xl,
    gap: space.sm,
  },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
  },
});

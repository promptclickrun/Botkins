// Full-bleed Option A (Compact Studio) iOS Simulator & Android Emulator viewer for the phone sheet.
// Uses the existing Link WebSocket with relay-aware saver pacing and zero background polling.
import { MenuView } from "@react-native-menu/menu";
import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { ArrowLeft, Home, Lock, Pause, Play, Power, RefreshCw, Send, Smartphone, Square } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, TextInput, View, type GestureResponderEvent } from "react-native";
import { fitPicture } from "@/features/remote/gestures";
import type { PanePanel, SimulatorDevice, SimulatorFrame, SimulatorHost, SimulatorInputAction } from "@/link/types";
import { useOnline, usePart, useSettings } from "@/state/hooks";
import { api, callHost, pooledEntries } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { Button, EmptyState, radius, space, T, useOnShow, useTheme } from "@/ui";
import { simulatorFeedPlan, touchToNormalized } from "./deviceMath";

export function PaneDevice({ panel, chatId }: { panel: PanePanel; chatId: string }) {
  const { colors } = useTheme();
  const unified = useApp((s) => s.unified);
  const primaryId = useApp((s) => s.pairing?.serverId ?? null);
  const unifiedHosts = useApp((s) => s.unifiedHosts);
  const primaryMeta = usePart("meta");
  const primarySettings = useSettings();
  const primaryOnline = useOnline();
  const route = useApp((s) => s.route);
  const focused = useIsFocused();
  const shown = useOnShow();
  const active = useAppActive(focused && shown);

  const chatHostId = unified ? hostOfId(chatId, primaryId) : primaryId;
  const hostEntry = unified ? pooledEntries().find((e) => e.pairing.serverId === chatHostId) : undefined;
  const meta = unified ? hostEntry?.parts.meta ?? primaryMeta : primaryMeta;
  const settings = unified ? hostEntry?.parts.settings ?? primarySettings : primarySettings;
  const online = unified ? unifiedHosts.find((h) => h.id === chatHostId)?.state === "online" : primaryOnline;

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
  const [textInput, setTextInput] = useState("");
  const [box, setBox] = useState({ width: 0, height: 0 });

  const inFlight = useRef(false);
  const touchStart = useRef<{ x: number; y: number; at: number } | null>(null);

  useEffect(() => {
    if (panel.deviceId && panel.deviceId !== selectedDeviceId) setSelectedDeviceId(panel.deviceId);
    if (panel.deviceId && panel.hostId && panel.hostId !== selectedHostId && selectedHostId !== "all") {
      setSelectedHostId(panel.hostId);
    }
  }, [panel.deviceId, panel.hostId]);

  const refresh = useCallback(async () => {
    if (!supported || isMember || !enabled || !online) return;
    setLoading(true);
    setError("");
    try {
      const [h, res] = await Promise.all([
        api["simulators.hosts"]({ chatId }),
        api["simulators.list"]({ chatId, hostId: "all" }),
      ]);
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
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [supported, isMember, enabled, online, chatId, selectedDeviceId]);

  useEffect(() => {
    void refresh();
  }, [supported, isMember, enabled, online, chatId]);

  const activeDevice = useMemo(() => {
    const exact =
      selectedHostId !== "all"
        ? devices.find((d) => d.id === selectedDeviceId && d.hostId === selectedHostId)
        : undefined;
    if (exact) return exact;
    const byId = devices.find((d) => d.id === selectedDeviceId);
    if (byId) return byId;
    if (panel.deviceId && panel.deviceId === selectedDeviceId) {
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

  useEffect(() => {
    if (!supported || isMember || !enabled || !online || !active || paused || !activeDevice || !isBooted) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (!alive) return;
      if (inFlight.current) {
        timer = setTimeout(tick, plan.gapMs);
        return;
      }
      inFlight.current = true;
      try {
        const next = await api["simulators.frame"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
          maxWidth: plan.maxWidth,
          quality: plan.quality,
        });
        if (alive) {
          setFrame(next);
          setError("");
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight.current = false;
        if (alive) timer = setTimeout(tick, plan.gapMs);
      }
    };

    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [supported, isMember, enabled, online, active, paused, chatId, activeDevice?.id, activeDevice?.hostId, activeDevice?.platform, isBooted, plan.gapMs, plan.maxWidth, plan.quality]);

  const sendInput = useCallback(
    async (action: SimulatorInputAction) => {
      if (!activeDevice || !isBooted) return;
      try {
        await api["simulators.input"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
          action,
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [chatId, activeDevice, isBooted],
  );

  const toggleBoot = async () => {
    if (!activeDevice) return;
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
    return <EmptyState icon={Smartphone} title="Owner-only simulator" text="Live device simulators are available only to the owner of this computer." />;
  }
  if (!supported) {
    return <EmptyState icon={Smartphone} title="Update desktop host" text="This computer does not support live device simulators yet." />;
  }
  if (!enabled) {
    return (
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: space.xl, gap: space.md }}>
        <EmptyState icon={Smartphone} title="Device simulators are off" text="Enable Device simulators in Settings › Access to stream and control simulators." />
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

  const frameSize = { width: frame?.width || 390, height: frame?.height || 844 };
  const fit = fitPicture(box, frameSize);

  const onTouchStart = (e: GestureResponderEvent) => {
    if (!isBooted) return;
    const pt = touchToNormalized(e.nativeEvent.locationX, e.nativeEvent.locationY, box, frameSize);
    if (pt) touchStart.current = { ...pt, at: Date.now() };
  };

  const onTouchEnd = (e: GestureResponderEvent) => {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start || !isBooted) return;
    const end = touchToNormalized(e.nativeEvent.locationX, e.nativeEvent.locationY, box, frameSize);
    if (!end) return;
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    if (dist > 0.035) {
      const durationMs = Math.min(1400, Math.max(120, Date.now() - start.at));
      void sendInput({ kind: "swipe", x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs });
    } else {
      void sendInput({ kind: "tap", x: end.x, y: end.y });
    }
  };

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
            if (!chosen) return;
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
            disabled={busyAction !== null}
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
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        {frame && isBooted && fit.imageWidth > 0 ? (
          <Image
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
            <Button title={busyAction === "boot" ? "Booting…" : "Boot simulator"} disabled={busyAction !== null} onPress={() => void toggleBoot()} />
          </View>
        ) : (
          <View style={styles.center}>
            <Smartphone size={26} color="#94a3b8" />
            <T variant="footnote" style={{ color: "#cbd5e1" }} center>
              {error ||
                (activeDevice
                  ? `Connecting to ${activeDevice.name}${!activeDevice.local ? ` on ${activeDevice.hostName}` : ""}…`
                  : "No simulators found")}
            </T>
          </View>
        )}
      </View>

      {/* Slim Option A hardware & text bar */}
      <View style={[styles.bottomBar, { backgroundColor: colors.surface, borderTopColor: colors.line }]}>
        <Pressable disabled={!isBooted} accessibilityRole="button" accessibilityLabel="Home" onPress={() => void sendInput({ kind: "key", key: "home" })} style={styles.iconBtn}>
          <Home size={16} color={isBooted ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!isBooted} accessibilityRole="button" accessibilityLabel="Back" onPress={() => void sendInput({ kind: "key", key: "back" })} style={styles.iconBtn}>
          <ArrowLeft size={16} color={isBooted ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!isBooted} accessibilityRole="button" accessibilityLabel="Lock" onPress={() => void sendInput({ kind: "key", key: "lock" })} style={styles.iconBtn}>
          <Lock size={16} color={isBooted ? colors.ink2 : colors.faint} />
        </Pressable>
        <Pressable disabled={!isBooted} accessibilityRole="button" accessibilityLabel={paused ? "Resume stream" : "Pause stream"} onPress={() => setPaused((p) => !p)} style={styles.iconBtn}>
          {paused ? <Play size={16} color={colors.accentText} /> : <Pause size={16} color={colors.ink2} />}
        </Pressable>
        <TextInput
          value={textInput}
          onChangeText={setTextInput}
          editable={isBooted}
          placeholder={isBooted ? "Type to simulator…" : "Boot to type"}
          placeholderTextColor={colors.faint}
          returnKeyType="send"
          onSubmitEditing={() => {
            const v = textInput;
            setTextInput("");
            if (v) void sendInput({ kind: "text", text: v });
            else void sendInput({ kind: "key", key: "enter" });
          }}
          style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.canvas }]}
        />
        <Pressable
          disabled={!isBooted}
          accessibilityRole="button"
          accessibilityLabel="Send text"
          onPress={() => {
            const v = textInput;
            setTextInput("");
            if (v) void sendInput({ kind: "text", text: v });
            else void sendInput({ kind: "key", key: "enter" });
          }}
          style={styles.iconBtn}
        >
          <Send size={15} color={isBooted ? colors.accentText : colors.faint} />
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

// Full-bleed Option A (Compact Studio) live iOS Simulator & Android Emulator panel.
// Fills 100% of the Side Pane or full-screen dialog with zero extra outer chrome.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  ArrowLeft,
  Camera,
  CornerDownLeft,
  Home,
  Lock,
  Maximize2,
  Pause,
  Pin,
  Play,
  Power,
  RefreshCw,
  Send,
  Smartphone,
  Square,
  X,
} from "lucide-react";
import type { PanePanel, SimulatorDevice, SimulatorFrame, SimulatorHost, SimulatorInputAction, State } from "./types";
import "./DeviceSimulatorPanel.css";

type RenderedRect = { left: number; top: number; width: number; height: number };

/** Maps pointer coordinates inside an object-fit:contain image element to normalized 0..1 device coords. */
export function normalizedImagePoint(
  clientX: number,
  clientY: number,
  box: DOMRect,
  naturalWidth: number,
  naturalHeight: number,
): { x: number; y: number } | null {
  if (!box.width || !box.height) return null;
  let rect: RenderedRect = { left: box.left, top: box.top, width: box.width, height: box.height };
  if (naturalWidth > 0 && naturalHeight > 0) {
    const imgRatio = naturalWidth / naturalHeight;
    const boxRatio = box.width / box.height;
    if (imgRatio > boxRatio) {
      const h = box.width / imgRatio;
      rect = { left: box.left, top: box.top + (box.height - h) / 2, width: box.width, height: h };
    } else {
      const w = box.height * imgRatio;
      rect = { left: box.left + (box.width - w) / 2, top: box.top, width: w, height: box.height };
    }
  }
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
}

export default function DeviceSimulatorPanel({
  state,
  chatId,
  panel,
  fullscreen = false,
  onPin,
  onFullscreen,
  onClose,
}: {
  state: State;
  chatId: string;
  panel: PanePanel;
  fullscreen?: boolean;
  onPin?: () => void;
  onFullscreen?: () => void;
  onClose?: () => void;
}) {
  const isUnifiedRemoteChat = Boolean(state.remote?.unified && chatId.startsWith("rh~"));
  const [remoteEnabled, setRemoteEnabled] = useState<boolean | null>(null);
  const enabled = isUnifiedRemoteChat ? remoteEnabled !== false : state.settings.deviceSimulators === true;
  const isMember = Boolean(state.remote?.using?.member);

  const [hosts, setHosts] = useState<SimulatorHost[]>([]);
  const [devices, setDevices] = useState<SimulatorDevice[]>([]);
  const [selectedHost, setSelectedHost] = useState<string>(panel.deviceId && panel.hostId ? panel.hostId : "all");
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(panel.deviceId || "");
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [frame, setFrame] = useState<SimulatorFrame | null>(null);
  const [error, setError] = useState<string>("");
  const [textInput, setTextInput] = useState("");
  const [ripple, setRipple] = useState<{ x: number; y: number; id: number } | null>(null);

  const imgRef = useRef<HTMLImageElement>(null);
  const dragStart = useRef<{ x: number; y: number; at: number } | null>(null);
  const frameInFlight = useRef(false);

  useEffect(() => {
    if (!isUnifiedRemoteChat || !window.botkins?.["simulators.status"]) {
      setRemoteEnabled(null);
      return;
    }
    let alive = true;
    window.botkins["simulators.status"]({ chatId })
      .then((s) => {
        if (alive) setRemoteEnabled(s?.enabled === true);
      })
      .catch(() => {
        if (alive) setRemoteEnabled(null);
      });
    return () => {
      alive = false;
    };
  }, [isUnifiedRemoteChat, chatId]);

  // Sync panel props when a bot or another client switches the active device.
  useEffect(() => {
    if (panel.deviceId && panel.deviceId !== selectedDeviceId) {
      setSelectedDeviceId(panel.deviceId);
    }
    if (panel.deviceId && panel.hostId && panel.hostId !== selectedHost && selectedHost !== "all") {
      setSelectedHost(panel.hostId);
    }
  }, [panel.hostId, panel.deviceId]);

  const refreshDevices = useCallback(async () => {
    if (!enabled || isMember || !window.botkins?.["simulators.list"]) return;
    setLoadingDevices(true);
    setError("");
    try {
      const [hostList, listRes] = await Promise.all([
        window.botkins["simulators.hosts"]({ chatId }),
        window.botkins["simulators.list"]({ chatId, hostId: "all" }),
      ]);
      setHosts(hostList);
      setDevices(listRes.devices);
      if (listRes.errors?.length && listRes.devices.length === 0) {
        setError(listRes.errors.map((e) => `${e.hostName}: ${e.error}`).join("; "));
      }
      if (!selectedDeviceId && listRes.devices.length > 0) {
        const booted = listRes.devices.find((d) => d.state.toLowerCase() === "booted") ?? listRes.devices[0];
        setSelectedDeviceId(booted.id);
        setSelectedHost(booted.hostId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingDevices(false);
    }
  }, [enabled, isMember, chatId, selectedDeviceId]);

  useEffect(() => {
    void refreshDevices();
  }, [enabled, chatId]);

  const visibleDevices = useMemo(
    () => (selectedHost === "all" ? devices : devices.filter((d) => d.hostId === selectedHost)),
    [devices, selectedHost],
  );

  const activeDevice = useMemo(() => {
    const exact =
      selectedHost !== "all"
        ? devices.find((d) => d.id === selectedDeviceId && d.hostId === selectedHost)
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
  }, [devices, selectedDeviceId, selectedHost, panel]);

  const isBooted = activeDevice?.state?.toLowerCase() === "booted";

  // Adaptive frame polling — single in-flight, paused when hidden or user pauses. Zero cost when idle.
  useEffect(() => {
    if (!enabled || isMember || paused || !activeDevice || !isBooted) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const isRemote = !activeDevice.local || Boolean(state.remote?.using) || isUnifiedRemoteChat;
    const intervalMs = isRemote ? 800 : 380;
    const maxWidth = isRemote ? 540 : 720;
    const quality = isRemote ? 68 : 78;

    const tick = async () => {
      if (!alive) return;
      if (document.hidden || frameInFlight.current) {
        timer = setTimeout(tick, intervalMs);
        return;
      }
      frameInFlight.current = true;
      try {
        const next = await window.botkins["simulators.frame"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
          maxWidth,
          quality,
        });
        if (alive) {
          setFrame(next);
          setError("");
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      } finally {
        frameInFlight.current = false;
        if (alive) timer = setTimeout(tick, intervalMs);
      }
    };

    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [enabled, isMember, paused, chatId, activeDevice?.id, activeDevice?.hostId, activeDevice?.platform, activeDevice?.local, isBooted, state.remote?.using, isUnifiedRemoteChat]);

  const sendInput = useCallback(
    async (action: SimulatorInputAction) => {
      if (!activeDevice || !isBooted) return;
      try {
        await window.botkins["simulators.input"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
          action,
        });
        // Trigger a prompt follow-up frame for snappy feedback.
        if (!frameInFlight.current && !paused) {
          frameInFlight.current = true;
          const isRemote = !activeDevice.local || Boolean(state.remote?.using) || isUnifiedRemoteChat;
          window.botkins["simulators.frame"]({
            chatId,
            hostId: activeDevice.hostId,
            deviceId: activeDevice.id,
            platform: activeDevice.platform,
            maxWidth: isRemote ? 540 : 720,
            quality: isRemote ? 68 : 78,
          })
            .then((next) => setFrame(next))
            .catch(() => {})
            .finally(() => {
              frameInFlight.current = false;
            });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [chatId, activeDevice, isBooted, paused, state.remote?.using, isUnifiedRemoteChat],
  );

  const handleSelectDevice = async (compositeValue: string) => {
    const sep = compositeValue.indexOf("::");
    const hostId = sep >= 0 ? compositeValue.slice(0, sep) : "";
    const deviceId = sep >= 0 ? compositeValue.slice(sep + 2) : compositeValue;
    const chosen = devices.find((d) => d.id === deviceId && (!hostId || d.hostId === hostId));
    setSelectedDeviceId(deviceId);
    if (chosen) setSelectedHost(chosen.hostId);
    setFrame(null);
    if (chosen && chatId) {
      void window.botkins["simulators.open"]({
        chatId,
        hostId: chosen.hostId,
        hostName: chosen.hostName,
        deviceId: chosen.id,
        deviceName: chosen.name,
        platform: chosen.platform,
      }).catch(() => {});
    }
  };

  const handleBootToggle = async () => {
    if (!activeDevice) return;
    setActionBusy(isBooted ? "shutdown" : "boot");
    setError("");
    try {
      if (isBooted) {
        await window.botkins["simulators.shutdown"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
        });
        setFrame(null);
      } else {
        await window.botkins["simulators.boot"]({
          chatId,
          hostId: activeDevice.hostId,
          deviceId: activeDevice.id,
          platform: activeDevice.platform,
        });
      }
      await refreshDevices();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionBusy(null);
    }
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (!imgRef.current || !isBooted || e.button !== 0) return;
    const pt = normalizedImagePoint(
      e.clientX,
      e.clientY,
      imgRef.current.getBoundingClientRect(),
      imgRef.current.naturalWidth,
      imgRef.current.naturalHeight,
    );
    if (!pt) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragStart.current = { ...pt, at: Date.now() };
  };

  const onPointerUp = (e: PointerEvent<HTMLImageElement>) => {
    const start = dragStart.current;
    dragStart.current = null;
    if (!start || !imgRef.current || !isBooted) return;
    const end = normalizedImagePoint(
      e.clientX,
      e.clientY,
      imgRef.current.getBoundingClientRect(),
      imgRef.current.naturalWidth,
      imgRef.current.naturalHeight,
    );
    if (!end) return;
    const box = imgRef.current.getBoundingClientRect();
    setRipple({ x: e.clientX - box.left, y: e.clientY - box.top, id: Date.now() });
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    if (dist > 0.03) {
      const durationMs = Math.min(1400, Math.max(120, Date.now() - start.at));
      void sendInput({ kind: "swipe", x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs });
    } else {
      void sendInput({ kind: "tap", x: end.x, y: end.y });
    }
  };

  const sendTypedText = () => {
    const value = textInput;
    if (!value) return;
    setTextInput("");
    void sendInput({ kind: "text", text: value });
  };

  const onTextKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (textInput) sendTypedText();
      else void sendInput({ kind: "key", key: "enter" });
    } else if (e.key === "Backspace" && !textInput) {
      void sendInput({ kind: "key", key: "backspace" });
    }
  };

  const saveScreenshot = () => {
    if (!frame) return;
    const a = document.createElement("a");
    a.href = `data:${frame.mime};base64,${frame.data}`;
    a.download = `${(activeDevice?.name || "simulator").replace(/[^a-z0-9._-]+/gi, "-")}-${Date.now()}.${frame.mime.includes("png") ? "png" : "jpg"}`;
    a.click();
  };

  if (isMember) {
    return (
      <div className="sim-panel">
        <div className="sim-empty">
          <Smartphone size={28} aria-hidden="true" />
          <strong>Owner-only simulator view</strong>
          <p>Live device simulators are available only to the owner of this computer.</p>
        </div>
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="sim-panel">
        <div className="sim-empty">
          <Smartphone size={28} aria-hidden="true" />
          <strong>Device simulators are off</strong>
          <p>Turn on Device simulators to run and interact with local or Node Host iOS Simulators and Android Emulators.</p>
          <button
            type="button"
            className="btn primary"
            onClick={() => void window.botkins.setPreferences({ deviceSimulators: true }).catch(() => {})}
          >
            Enable device simulators
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={"sim-panel" + (fullscreen ? " fullscreen" : "")}>
      <div className="sim-topbar">
        <div className="sim-selectors">
          {hosts.length > 1 && (
            <select
              className="sim-select sim-host-select"
              aria-label="Simulator host"
              value={selectedHost}
              onChange={(e) => setSelectedHost(e.target.value)}
            >
              <option value="all">All hosts</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}{h.ios && !h.android ? " (iOS)" : h.android && !h.ios ? " (Android)" : ""}
                </option>
              ))}
            </select>
          )}
          <select
            className="sim-select sim-device-select"
            aria-label="Simulator device"
            value={activeDevice ? `${activeDevice.hostId}::${activeDevice.id}` : ""}
            onChange={(e) => void handleSelectDevice(e.target.value)}
          >
            {visibleDevices.length === 0 && <option value="">{loadingDevices ? "Scanning…" : "No simulators found"}</option>}
            {visibleDevices.map((d) => (
              <option key={`${d.hostId}:${d.id}`} value={`${d.hostId}::${d.id}`}>
                {d.state.toLowerCase() === "booted" ? "● " : "○ "}
                {d.name} · {d.platform === "ios" ? "iOS" : "Android"}
                {hosts.length > 1 ? ` (${d.hostName})` : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="sim-top-actions">
          {activeDevice && (
            <button
              type="button"
              className={"sim-btn" + (isBooted ? " danger" : " accent")}
              disabled={actionBusy !== null}
              title={isBooted ? "Shut down simulator" : "Boot simulator"}
              onClick={() => void handleBootToggle()}
            >
              {isBooted ? <Square size={12} aria-hidden="true" /> : <Power size={13} aria-hidden="true" />}
              <span>{actionBusy === "boot" ? "Booting…" : actionBusy === "shutdown" ? "Stopping…" : isBooted ? "Stop" : "Boot"}</span>
            </button>
          )}
          <button
            type="button"
            className="sim-icon-btn"
            aria-label="Refresh simulators"
            title="Refresh simulators"
            disabled={loadingDevices}
            onClick={() => void refreshDevices()}
          >
            <RefreshCw size={14} className={loadingDevices ? "spin" : undefined} aria-hidden="true" />
          </button>
          {!fullscreen && onPin && (
            <button
              type="button"
              className={"sim-icon-btn" + (panel.pinned ? " active" : "")}
              aria-pressed={!!panel.pinned}
              aria-label={panel.pinned ? "Unpin simulator" : "Pin simulator"}
              title={panel.pinned ? "Unpin tab" : "Pin tab"}
              onClick={onPin}
            >
              <Pin size={14} aria-hidden="true" />
            </button>
          )}
          {!fullscreen && onFullscreen && (
            <button
              type="button"
              className="sim-icon-btn"
              aria-label="Full window"
              title="Open full window"
              onClick={onFullscreen}
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )}
          {!fullscreen && onClose && (
            <button type="button" className="sim-icon-btn" aria-label="Close simulator tab" title="Close tab" onClick={onClose}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="sim-stage">
        {frame && isBooted ? (
          <div className="sim-canvas-wrap">
            <img
              ref={imgRef}
              className="sim-frame"
              src={`data:${frame.mime};base64,${frame.data}`}
              alt={activeDevice ? `${activeDevice.name} simulator screen` : "Device simulator screen"}
              draggable={false}
              onPointerDown={onPointerDown}
              onPointerUp={onPointerUp}
            />
            {ripple && (
              <span
                key={ripple.id}
                className="sim-ripple"
                style={{ left: ripple.x, top: ripple.y }}
                onAnimationEnd={() => setRipple(null)}
              />
            )}
          </div>
        ) : activeDevice && !isBooted ? (
          <div className="sim-empty">
            <Smartphone size={30} aria-hidden="true" />
            <strong>{activeDevice.name}</strong>
            <p>
              {activeDevice.platform === "ios" ? "iOS Simulator" : "Android Emulator"} on {activeDevice.hostName} is shut down.
            </p>
            <button type="button" className="btn primary" disabled={actionBusy !== null} onClick={() => void handleBootToggle()}>
              {actionBusy === "boot" ? "Booting…" : "Boot simulator"}
            </button>
          </div>
        ) : activeDevice && isBooted ? (
          <div className="sim-empty">
            <RefreshCw size={22} className="spin" aria-hidden="true" />
            <strong>Connecting to {activeDevice.name}…</strong>
            {error && <p className="sim-error-text">{error}</p>}
          </div>
        ) : (
          <div className="sim-empty">
            <Smartphone size={30} aria-hidden="true" />
            <strong>{loadingDevices ? "Scanning hosts…" : "No simulators available"}</strong>
            <p>
              Install Xcode Simulators (macOS) or Android SDK Emulator locally, or pair a Mac Node Host with Device simulators enabled.
            </p>
            {error && <p className="sim-error-text">{error}</p>}
          </div>
        )}
        {error && frame && isBooted && (
          <div className="sim-toast" role="status">
            {error}
          </div>
        )}
      </div>

      <div className="sim-bottombar">
        <div className="sim-hw-keys">
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!isBooted}
            aria-label="Home"
            title="Home"
            onClick={() => void sendInput({ kind: "key", key: "home" })}
          >
            <Home size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!isBooted}
            aria-label="Back"
            title="Back"
            onClick={() => void sendInput({ kind: "key", key: "back" })}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!isBooted}
            aria-label="Lock"
            title="Lock / Power"
            onClick={() => void sendInput({ kind: "key", key: "lock" })}
          >
            <Lock size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!frame}
            aria-label="Save screenshot"
            title="Save screenshot"
            onClick={saveScreenshot}
          >
            <Camera size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={"sim-icon-btn" + (paused ? " active" : "")}
            disabled={!isBooted}
            aria-label={paused ? "Resume stream" : "Pause stream"}
            title={paused ? "Resume live stream" : "Pause live stream"}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
          </button>
        </div>

        <div className="sim-text-wrap">
          <input
            type="text"
            className="sim-text-input"
            placeholder={isBooted ? "Type to simulator…" : "Boot to interact"}
            disabled={!isBooted}
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={onTextKeyDown}
          />
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!isBooted}
            aria-label={textInput ? "Send text" : "Send Return key"}
            title={textInput ? "Send text" : "Return"}
            onClick={() => (textInput ? sendTypedText() : void sendInput({ kind: "key", key: "enter" }))}
          >
            {textInput ? <Send size={13} aria-hidden="true" /> : <CornerDownLeft size={13} aria-hidden="true" />}
          </button>
        </div>

        {activeDevice && (
          <span className="sim-badge" title={`Streaming from ${activeDevice.hostName}`}>
            {activeDevice.local ? "Local" : activeDevice.hostName}
          </span>
        )}
      </div>
    </div>
  );
}

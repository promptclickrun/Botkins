// Full-bleed Option A (Compact Studio) live iOS Simulator & Android Emulator panel.
// Fills 100% of the Side Pane or full-screen dialog with zero extra outer chrome.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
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
import type { PanePanel, SimulatorDevice, SimulatorFrame, SimulatorHost, State } from "./types";
import { createSimulatorInput, normalizedImagePoint, simulatorReadiness } from "./shared/simulatorInput";
import "./DeviceSimulatorPanel.css";

export { normalizedImagePoint };

type Props = {
  state: State;
  chatId: string;
  panel: PanePanel;
  fullscreen?: boolean;
  onPin?: () => void;
  onFullscreen?: () => void;
  onClose?: () => void;
};

export default function DeviceSimulatorPanel(props: Props) {
  const { state: { remote }, chatId, panel } = props;
  const key = JSON.stringify([remote?.selection, remote?.using?.id, chatId, panel.id, panel.hostId, panel.deviceId, panel.platform]);
  return <DeviceViewer key={key} {...props} />;
}

function DeviceViewer({ state, chatId, panel, fullscreen = false, onPin, onFullscreen, onClose }: Props) {
  const isUnifiedRemoteChat = Boolean(state.remote?.unified && chatId.startsWith("rh~"));
  const computer = isUnifiedRemoteChat
    ? state.remote?.unifiedHosts?.find((h) => chatId.startsWith(`rh~${encodeURIComponent(h.id).replace(/~/g, "%7E")}~`))
    : state.remote?.using;
  const local = !computer && !isUnifiedRemoteChat;
  const online = local || computer?.state === "online";
  const supportsTouch = local || !!computer?.capabilities?.includes("simulator-touch-v1");
  const [remoteEnabled, setRemoteEnabled] = useState<boolean | null>(null);
  const enabled = isUnifiedRemoteChat ? remoteEnabled !== false : state.settings.deviceSimulators === true;
  const isMember = Boolean(computer?.member);

  const [hosts, setHosts] = useState<SimulatorHost[]>([]);
  const [devices, setDevices] = useState<SimulatorDevice[]>([]);
  const [selectedHost, setSelectedHost] = useState<string>(panel.deviceId && panel.hostId ? panel.hostId : "all");
  const [showAllHosts, setShowAllHosts] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(panel.deviceId || "");
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [frame, setFrame] = useState<SimulatorFrame | null>(null);
  const [error, setError] = useState<string>("");
  const [frameError, setFrameError] = useState("");
  const [inputError, setInputError] = useState("");
  const [textInput, setTextInput] = useState("");
  const [ripple, setRipple] = useState<{ x: number; y: number; id: number } | null>(null);

  const input = useRef<ReturnType<typeof createSimulatorInput> | null>(null);
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null);
  const requestFrame = useRef<(() => void) | null>(null);
  const scan = useRef(0);

  useEffect(() => {
    if (!isUnifiedRemoteChat || !online || isMember || !window.botkins?.["simulators.status"]) {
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
  }, [isUnifiedRemoteChat, online, isMember, chatId]);

  const refreshDevices = useCallback(async () => {
    if (!enabled || !online || isMember || !window.botkins?.["simulators.list"]) return;
    const request = ++scan.current;
    setLoadingDevices(true);
    setError("");
    try {
      const [hostList, listRes] = await Promise.all([
        window.botkins["simulators.hosts"]({ chatId }),
        window.botkins["simulators.list"]({ chatId, hostId: "all" }),
      ]);
      if (request !== scan.current) return;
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
      if (request === scan.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request === scan.current) setLoadingDevices(false);
    }
  }, [enabled, online, isMember, chatId, selectedDeviceId]);

  useEffect(() => {
    void refreshDevices();
    return () => { scan.current++; };
  }, [enabled, online, isMember, chatId]);

  const visibleDevices = useMemo(
    () => (showAllHosts || selectedHost === "all" ? devices : devices.filter((d) => d.hostId === selectedHost)),
    [devices, selectedHost, showAllHosts],
  );

  const activeDevice = useMemo(() => {
    const exact = devices.find((d) => d.id === selectedDeviceId && (selectedHost === "all" || d.hostId === selectedHost));
    if (exact) return exact;
    if (panel.deviceId && panel.deviceId === selectedDeviceId && (selectedHost === "all" || selectedHost === panel.hostId)) {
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
  const deviceId = activeDevice?.id;
  const hostId = activeDevice?.hostId;
  const platform = activeDevice?.platform;
  const isRemote = !activeDevice?.local || !!computer;
  const connected = enabled && online && !isMember && isBooted && !actionBusy;

  useLayoutEffect(() => {
    setFrame(null);
    setFrameError("");
    setInputError("");
    setTextInput("");
    setRipple(null);
  }, [deviceId, hostId, platform, isBooted]);

  // Input feedback uses the same poller so late frames can't overwrite another device.
  useLayoutEffect(() => {
    if (!connected) setFrame(null);
    if (!connected || paused || !deviceId || !hostId) return;
    let alive = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const intervalMs = isRemote ? 800 : 380;
    const maxWidth = isRemote ? 540 : 720;
    const quality = isRemote ? 68 : 78;

    const tick = async () => {
      if (!alive || inFlight) return;
      if (timer) clearTimeout(timer);
      if (document.hidden) {
        timer = setTimeout(tick, intervalMs);
        return;
      }
      inFlight = true;
      try {
        const next = await window.botkins["simulators.frame"]({
          chatId, hostId, deviceId, platform,
          maxWidth,
          quality,
        });
        if (alive) {
          if (next.deviceId !== deviceId || next.platform !== platform) throw new Error("Simulator changed. Refresh the device list.");
          setFrame(next);
          setFrameError("");
        }
      } catch (e) {
        if (alive) setFrameError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight = false;
        if (alive) timer = setTimeout(tick, intervalMs);
      }
    };

    requestFrame.current = tick;
    void tick();
    return () => {
      alive = false;
      requestFrame.current = null;
      if (timer) clearTimeout(timer);
    };
  }, [connected, paused, chatId, deviceId, hostId, platform, isRemote]);

  const { mode, notice } = simulatorReadiness(frame, supportsTouch);
  const inputHost = frame?.hostId;
  const ready = !!(connected && !paused && mode && !frameError && inputHost);
  const status = [inputError, notice, frameError || error].filter(Boolean).join(" ");
  const releaseCapture = useCallback(() => {
    const held = capture.current;
    capture.current = null;
    if (held?.element.hasPointerCapture(held.id)) held.element.releasePointerCapture(held.id);
  }, []);

  useLayoutEffect(() => {
    if (!ready || !mode || !deviceId || !inputHost) return;
    const queue = createSimulatorInput({
      mode,
      send: (action) => window.botkins["simulators.input"]({ chatId, hostId: inputHost, deviceId, platform, action }),
      onError: setInputError,
      onDelivered(action) {
        setInputError("");
        if (action.kind === "text") setTextInput((draft) => draft === action.text ? "" : draft);
        requestFrame.current?.();
      },
    });
    input.current = queue;
    const cancel = () => {
      queue.cancel();
      releaseCapture();
    };
    const visibility = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", visibility);
      input.current = null;
      queue.dispose();
      releaseCapture();
    };
  }, [ready, mode, chatId, deviceId, inputHost, platform, releaseCapture]);

  const handleSelectDevice = (chosen: SimulatorDevice | undefined) => {
    if (!chosen || actionBusy || !online) return;
    setPaused(false);
    setShowAllHosts(false);
    setSelectedDeviceId(chosen.id);
    setSelectedHost(chosen.hostId);
    if (chatId) {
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
    if (!activeDevice || !online || actionBusy) return;
    input.current?.cancel();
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

  const point = (e: PointerEvent<HTMLDivElement>, captured = false) => frame &&
    normalizedImagePoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), frame.width, frame.height, captured);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!ready || capture.current || e.button !== 0 || !e.isPrimary) return;
    const start = point(e);
    if (!start) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    capture.current = { element: e.currentTarget, id: e.pointerId };
    if (!input.current?.begin(e.pointerId, start)) releaseCapture();
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    const next = point(e, true);
    if (next) input.current?.move(e.pointerId, next);
  };

  const cancelPointer = (e: PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    input.current?.cancel(e.pointerId);
    releaseCapture();
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    const end = point(e, true);
    if (!end) return cancelPointer(e);
    releaseCapture();
    if (!input.current?.end(e.pointerId, end)) return;
    const box = e.currentTarget.getBoundingClientRect();
    setRipple({ x: e.clientX - box.left, y: e.clientY - box.top, id: Date.now() });
  };

  const submit = () => input.current?.action(textInput ? { kind: "text", text: textInput } : { kind: "key", key: "enter" });
  const onTextKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Backspace" && !textInput) {
      input.current?.action({ kind: "key", key: "backspace" });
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
          <p>Only this computer's owner can use live simulators.</p>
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
          <p>Turn them on to use iOS Simulators and Android Emulators here.</p>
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
              disabled={!online || !!actionBusy}
              value={showAllHosts ? "all" : selectedHost}
              onChange={(e) => {
                const id = e.target.value;
                setShowAllHosts(id === "all");
                if (id === "all" || id === selectedHost) return;
                setPaused(false);
                setSelectedHost(id);
                const choices = devices.filter((d) => d.hostId === id);
                setSelectedDeviceId((choices.find((d) => d.state.toLowerCase() === "booted") ?? choices[0])?.id ?? "");
              }}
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
            disabled={!online || !!actionBusy}
            value={activeDevice ? `${activeDevice.hostId}::${activeDevice.id}` : ""}
            onChange={(e) => handleSelectDevice(devices.find((d) => `${d.hostId}::${d.id}` === e.target.value))}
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
              disabled={!online || actionBusy !== null}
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
          <div
            className="sim-canvas-wrap"
            style={{ touchAction: "none", cursor: ready ? "pointer" : "default" }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={cancelPointer}
            onLostPointerCapture={cancelPointer}
          >
            <img
              className="sim-frame"
              style={{ pointerEvents: "none" }}
              src={`data:${frame.mime};base64,${frame.data}`}
              alt={activeDevice ? `${activeDevice.name} simulator screen` : "Device simulator screen"}
              draggable={false}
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
            <button type="button" className="btn primary" disabled={!online || actionBusy !== null} onClick={() => void handleBootToggle()}>
              {actionBusy === "boot" ? "Booting…" : "Boot simulator"}
            </button>
          </div>
        ) : activeDevice && isBooted ? (
          <div className="sim-empty">
            <RefreshCw size={22} className="spin" aria-hidden="true" />
            <strong>Connecting to {activeDevice.name}…</strong>
            {status && <p className="sim-error-text">{status}</p>}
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
        {status && frame && isBooted && (
          <div className="sim-toast" role="status" style={{ pointerEvents: "none" }}>
            {status}
          </div>
        )}
      </div>

      <div className="sim-bottombar">
        <div className="sim-hw-keys">
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!ready}
            aria-label="Home"
            title="Home"
            onClick={() => input.current?.action({ kind: "key", key: "home" })}
          >
            <Home size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!ready}
            aria-label="Back"
            title="Back"
            onClick={() => input.current?.action({ kind: "key", key: "back" })}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!ready}
            aria-label="Lock"
            title="Lock / Power"
            onClick={() => input.current?.action({ kind: "key", key: "lock" })}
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
            disabled={!ready}
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={onTextKeyDown}
          />
          <button
            type="button"
            className="sim-icon-btn"
            disabled={!ready}
            aria-label={textInput ? "Send text" : "Send Return key"}
            title={textInput ? "Send text" : "Return"}
            onClick={submit}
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

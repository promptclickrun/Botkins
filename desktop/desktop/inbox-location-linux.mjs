// Optional, city-level location for Inbox weather on Linux desktops.
// Asks xdg-desktop-portal's Location interface (org.freedesktop.portal.Location) at CITY
// accuracy, once, through system python3 + GObject Introspection. The portal shows its own
// permission prompt; anything but an affirmative answer resolves null. The helper rounds to one
// decimal before printing, so precise coordinates never reach this process, logs or disk.
// Callers own consent and wiring; this module never polls and never falls back to IP lookup.
import { spawn as nodeSpawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256;

// Runs inside `python3 -c`. Prints one JSON line: {"lat":n,"lon":n} or {"error":"<code>"}.
const PORTAL_SCRIPT = String.raw`
import json, sys, uuid
try:
    import gi
    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib
except Exception:
    print(json.dumps({"error": "no-gi"})); sys.exit(0)

out = {"error": "no-fix"}
granted = False
pending = None
loop = GLib.MainLoop()
try:
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
except Exception:
    print(json.dumps({"error": "no-bus"})); sys.exit(0)
sender = bus.get_unique_name()[1:].replace(".", "_")
tok = "botkins_" + uuid.uuid4().hex
session_path = "/org/freedesktop/portal/desktop/session/%s/%s" % (sender, tok)
request_path = "/org/freedesktop/portal/desktop/request/%s/%s" % (sender, tok)
DEST, PATH, IFACE = "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Location"

def finish(result):
    global out
    out = result
    loop.quit()

def on_location(_c, _s, _p, _i, _sig, params):
    global pending
    _session, loc = params.unpack()
    if _session != session_path: return
    lat, lon = loc.get("Latitude"), loc.get("Longitude")
    if isinstance(lat, float) and isinstance(lon, float):
        pending = {"lat": round(lat, 1), "lon": round(lon, 1)}
        if granted: finish(pending)
    else:
        finish({"error": "no-fix"})

def on_response(_c, _s, _p, _i, _sig, params):
    global granted
    code, _results = params.unpack()
    if code != 0:
        finish({"error": "denied"})
    else:
        granted = True
        if pending is not None: finish(pending)

bus.signal_subscribe(DEST, IFACE, "LocationUpdated", PATH, None, Gio.DBusSignalFlags.NONE, on_location)
bus.signal_subscribe(DEST, "org.freedesktop.portal.Request", "Response", request_path, None, Gio.DBusSignalFlags.NONE, on_response)
try:
    session_path, = bus.call_sync(DEST, PATH, IFACE, "CreateSession", GLib.Variant("(a{sv})", ({
        "session_handle_token": GLib.Variant("s", tok),
        "accuracy": GLib.Variant("u", 2),
        "distance-threshold": GLib.Variant("u", 0),
        "time-threshold": GLib.Variant("u", 0),
    },)), None, Gio.DBusCallFlags.NONE, 10000, None).unpack()
    bus.call_sync(DEST, PATH, IFACE, "Start", GLib.Variant("(osa{sv})", (session_path, "", {
        "handle_token": GLib.Variant("s", tok),
    })), None, Gio.DBusCallFlags.NONE, 10000, None)
except Exception:
    print(json.dumps({"error": "unsupported"})); sys.exit(0)
loop.run()
try:
    bus.call_sync(DEST, session_path, "org.freedesktop.portal.Session", "Close", None, None, Gio.DBusCallFlags.NONE, 2000, None)
except Exception:
    pass
print(json.dumps(out))
`;

/** Parses the helper's single JSON line into a coarse area, or null for anything else. */
export function parseAreaOutput(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text).trim());
  } catch {
    return null;
  }
  const { lat, lon } = parsed ?? {};
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { latitude: Math.round(lat * 10) / 10, longitude: Math.round(lon * 10) / 10 };
}

/**
 * Asks the desktop portal once for a city-level location after the system permission prompt.
 * Resolves {latitude, longitude} rounded to 1 decimal, or null when unsupported, denied,
 * aborted, timed out or malformed. Never rejects. `spawn`, `platform` and `timeoutMs` exist for tests.
 */
export function linuxWeatherArea({
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawn = nodeSpawn,
  platform = process.platform,
} = {}) {
  if (platform !== "linux" || signal?.aborted) return Promise.resolve(null);

  return new Promise((resolve) => {
    let child;
    let output = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child && child.exitCode === null && !child.killed) child.kill("SIGTERM");
      resolve(value);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn("/usr/bin/python3", ["-I", "-c", PORTAL_SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      finish(null);
      return;
    }
    child.on("error", () => finish(null));
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => {
      output += chunk;
      if (output.length > MAX_OUTPUT_BYTES) finish(null);
    });
    child.on("close", () => finish(parseAreaOutput(output)));
  });
}

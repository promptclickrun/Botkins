/**
 * The dock: a small glass bar, or a single droplet, that keeps the person's bots at hand over other
 * apps. This file is its rules and nothing else: what the setting may hold, where the window stands
 * and where a dragged dock comes to rest. No Electron, no page and no files, so every host answers
 * the same. `contracts/dock-v1.json` holds the cases each host's test runs, whatever it is written in.
 *
 * The window itself is desktop/dock-window.mjs, and what it shows is src/dock/.
 */

export const DOCK_STYLES = ["droplet", "composer", "roster"];
/** Never the bottom center: the Mac's own Dock and the Windows taskbar's buttons are there. */
export const DOCK_PLACES = ["top", "left", "right", "bottom-left", "bottom-right"];
/** Where a window may stand over other apps at a place of its own choosing. Wayland allows neither, so Linux has no dock. */
export const DOCK_PLATFORMS = ["darwin", "win32"];
/** Told to paired phones by a computer that can show one. */
export const DOCK_CAPABILITY = "dock-v1";

export const defaultDock = () => ({ enabled: false, style: "droplet", place: "top", along: 0.5, spot: null, display: null });

const FIELDS = ["enabled", "style", "place", "along", "spot", "display"];
const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const share = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
/** Four decimals: finer than a pixel on any screen, and the same text from every host. */
const rounded = (value) => Math.round(value * 10_000) / 10_000;

/**
 * Checks a change to the dock against what it is, and gives the whole setting back. A saved setting
 * goes through `savedDock` instead, which never throws.
 *
 * `along` is how far along its edge the dock stands (0 to 1). `spot` is where the droplet was put by
 * hand, as shares of the screen's free room, or null while it follows `place`. Choosing a place is a
 * fresh start: the dock stands in the middle of that edge, and the droplet leaves the spot it had.
 */
export function dockField(value, current = defaultDock()) {
  const next = { ...defaultDock(), ...current };
  if (value === undefined) return next;
  if (!plain(value)) throw new Error("Dock settings must be an object.");
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown) throw new Error(`Unknown dock setting "${unknown}".`);
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") throw new Error("Dock enabled must be true or false.");
    next.enabled = value.enabled;
  }
  if (value.style !== undefined) {
    if (!DOCK_STYLES.includes(value.style)) throw new Error("Choose Droplet, Composer or Roster.");
    next.style = value.style;
  }
  if (value.place !== undefined) {
    if (!DOCK_PLACES.includes(value.place)) throw new Error("Choose where the dock sits: top, left, right, bottom left or bottom right.");
    next.place = value.place;
    next.along = 0.5;
    next.spot = null;
  }
  if (value.along !== undefined) {
    if (!share(value.along)) throw new Error("The dock's position is a number from 0 to 1.");
    next.along = rounded(value.along);
  }
  if (value.spot !== undefined) {
    if (value.spot !== null && !(plain(value.spot) && share(value.spot.x) && share(value.spot.y))) throw new Error("The droplet's spot is two numbers from 0 to 1.");
    next.spot = value.spot && { x: rounded(value.spot.x), y: rounded(value.spot.y) };
  }
  if (value.display !== undefined) {
    if (value.display !== null && !(typeof value.display === "string" && /^-?\d{1,20}$/.test(value.display))) throw new Error("Choose one of this computer's screens.");
    next.display = value.display;
  }
  return next;
}

/** A saved setting made whole, field by field: a damaged one costs only itself. */
export function savedDock(saved) {
  let next = defaultDock();
  if (!plain(saved)) return next;
  // `place` first, because choosing one resets the two that follow it.
  for (const key of ["enabled", "style", "place", "along", "spot", "display"]) {
    if (saved[key] === undefined) continue;
    try {
      next = dockField({ [key]: saved[key] }, next);
    } catch {
      // The field keeps its default.
    }
  }
  return next;
}

// ── where it stands ─────────────────────────────────────────────────────────────────────────────

/** Between the dock and the edge of the screen's free room. */
export const DOCK_EDGE = 10;
/** Clear room round the glass inside its window, for the shadow and a spring that overshoots. */
export const DOCK_PAD = 24;
/** Room beside a resting roster for the name of the bot under the pointer: below or above the bar, or beside one that stands on end. */
const TIP = { deep: 46, wide: 260 };
/** Bots the roster shows. With more, the last place says how many and opens Botkins. */
export const DOCK_ROSTER_MAX = 8;

const OPEN = { droplet: [468, 540], composer: [460, 560], roster: [520, 540] };
const clamp = (value, low, high) => Math.max(low, Math.min(Math.max(low, high), value));
const sideways = (place) => place === "left" || place === "right";

/** The glass at rest, in points. A roster stands on end at the left and right of the screen. */
export function dockSize(style, place, bots = 1) {
  if (style === "composer") return { width: sideways(place) ? 340 : 420, height: 140 };
  if (style === "roster") {
    const length = 20 + 58 * clamp(Math.round(bots) || 1, 1, DOCK_ROSTER_MAX);
    return sideways(place) ? { width: 74, height: length } : { width: length, height: 74 };
  }
  return { width: 88, height: 88 };
}

const track = (start, length, size) => ({ from: start + DOCK_EDGE, room: Math.max(0, length - size - 2 * DOCK_EDGE) });
const onTrack = ({ from, room }, part) => Math.round(from + room * part);
const partOf = ({ from, room }, at) => (room > 0 ? rounded(clamp((at - from) / room, 0, 1)) : 0.5);

/** The glass at rest on the screen. `area` is the display's work area: without the menu bar, Dock and taskbar. */
export function dockBox({ style, place, along = 0.5, spot = null }, area, bots = 1) {
  const size = dockSize(style, place, bots);
  const across = track(area.x, area.width, size.width);
  const down = track(area.y, area.height, size.height);
  if (style === "droplet" && spot) return { x: onTrack(across, spot.x), y: onTrack(down, spot.y), ...size };
  if (sideways(place)) return { x: onTrack(across, place === "left" ? 0 : 1), y: onTrack(down, along), ...size };
  if (place === "top") return { x: onTrack(across, along), y: onTrack(down, 0), ...size };
  return { x: onTrack(across, place === "bottom-left" ? 0 : 1), y: onTrack(down, 1), ...size };
}

const grown = (box) => ({ x: box.x - DOCK_PAD, y: box.y - DOCK_PAD, width: box.width + 2 * DOCK_PAD, height: box.height + 2 * DOCK_PAD });

/** A roster's box with room for a name beside it, on the side it opens to. */
function named(box, dir, place, vertical) {
  if (vertical) return { ...box, x: place === "left" ? box.x : box.x - TIP.wide, width: box.width + TIP.wide };
  const spare = Math.max(0, Math.ceil((TIP.wide - box.width) / 2));
  return { x: box.x - spare, y: dir === "down" ? box.y : box.y - TIP.deep, width: box.width + 2 * spare, height: box.height + TIP.deep };
}

/**
 * The window, at rest and open, and where the glass is inside each.
 *
 * `dir` is the way it opens: down from the upper half of the screen, up from the lower. `align` says
 * where the open room lies: "center" around the dock where both sides have room for it, otherwise
 * from the dock's near edge toward the middle of the screen. Both windows hold the resting glass at
 * the same place on the screen, so opening moves nothing.
 */
export function dockLayout(setting, area, bots = 1) {
  const box = dockBox(setting, area, bots);
  const [wantWidth, wantHeight] = OPEN[setting.style] ?? OPEN.droplet;
  const right = area.x + area.width - DOCK_EDGE;
  const bottom = area.y + area.height - DOCK_EDGE;
  const width = Math.min(Math.max(wantWidth, box.width), area.width - 2 * DOCK_EDGE);
  const middle = box.x + box.width / 2;
  const dir = box.y + box.height / 2 <= area.y + area.height / 2 ? "down" : "up";
  const fits = middle - width / 2 >= area.x + DOCK_EDGE && middle + width / 2 <= right;
  const align = fits ? "center" : middle <= area.x + area.width / 2 ? "start" : "end";
  const height = Math.max(box.height, Math.min(wantHeight, dir === "down" ? bottom - box.y : box.y + box.height - area.y - DOCK_EDGE));
  const x = align === "center" ? Math.round(middle - width / 2) : align === "start" ? box.x : box.x + box.width - width;
  const open = grown({ x, y: dir === "down" ? box.y : box.y + box.height - height, width, height });
  const vertical = setting.style === "roster" && sideways(setting.place);
  const rest = grown(setting.style === "roster" ? named(box, dir, setting.place, vertical) : box);
  const inside = (window) => ({ x: box.x - window.x, y: box.y - window.y, width: box.width, height: box.height });
  return { rest: { window: rest, bar: inside(rest) }, open: { window: open, bar: inside(open) }, dir, align, vertical };
}

/**
 * The part of a resting window that is more than clear room, as rows of rectangles: the glass and its
 * shadow. Windows gives everything else to the app behind, with no need to watch the pointer for it.
 */
export function dockShape(style, bar) {
  const boxes = style === "composer"
    ? [{ x: bar.x + bar.width / 2 - 42, y: bar.y, width: 84, height: 84, r: 30 }, { x: bar.x, y: bar.y + bar.height - 60, width: bar.width, height: 60, r: 30 }]
    : [{ ...bar, r: Math.min(bar.width, bar.height) / 2 }];
  // The shadow lies six points lower and is gone sixteen away (src/dock/glass.ts).
  const soft = 16, drop = 6, step = 2;
  return boxes.flatMap((box) => {
    const r = box.r + soft, x = box.x - soft, y = box.y - soft + drop, width = box.width + 2 * soft, height = box.height + 2 * soft;
    const rows = [{ x, y: y + r, width, height: Math.max(0, height - 2 * r) }];
    for (let at = 0; at < r; at += step) {
      const tall = Math.min(step, r - at), inset = r - Math.sqrt(r * r - (r - at - tall) ** 2);
      const row = { x: x + inset, width: width - 2 * inset, height: tall };
      rows.push({ ...row, y: y + at }, { ...row, y: y + height - at - tall });
    }
    return rows.map((row) => {
      const left = Math.floor(row.x), top = Math.floor(row.y);
      return { x: left, y: top, width: Math.ceil(row.x + row.width) - left, height: Math.ceil(row.y + row.height) - top };
    }).filter((row) => row.width > 0 && row.height > 0);
  });
}

/**
 * With "Keep running" off: whether the windows that are left are nothing to come back to, so the app
 * quits. `left` are the windows still there, `dock` is the dock's, and `helpers` are the Quick Chat and
 * dictation windows, which count only while they show. Without a dock the host's own rule stands.
 */
export function dockLeftAlone(left, dock, helpers = []) {
  return !!dock && left.every((one) => one === dock || (helpers.includes(one) && !one.isVisible()));
}

/** A box being dragged, held inside the screen it is over. */
export function dockHeld(box, area) {
  return {
    ...box,
    x: Math.round(clamp(box.x, area.x + DOCK_EDGE, area.x + area.width - DOCK_EDGE - box.width)),
    y: Math.round(clamp(box.y, area.y + DOCK_EDGE, area.y + area.height - DOCK_EDGE - box.height)),
  };
}

/**
 * What to save when a dragged dock is let go. A droplet stays exactly there. A bar goes to the
 * nearest edge: anywhere along the top, left or right, or into the nearer corner at the bottom.
 */
export function dockDrop(style, box, area, bots = 1) {
  if (style === "droplet") {
    const held = dockHeld(box, area);
    return { spot: { x: partOf(track(area.x, area.width, box.width), held.x), y: partOf(track(area.y, area.height, box.height), held.y) } };
  }
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const far = {
    top: box.y - area.y,
    left: box.x - area.x,
    right: area.x + area.width - box.x - box.width,
    bottom: area.y + area.height - box.y - box.height,
  };
  const near = ["top", "left", "right", "bottom"].reduce((best, edge) => (far[edge] < far[best] ? edge : best));
  if (near === "bottom") return { place: middle.x < area.x + area.width / 2 ? "bottom-left" : "bottom-right" };
  // A roster turns when it reaches a side, so its share is worked out for the shape it will have.
  const size = dockSize(style, near, bots);
  const along = near === "top" ? partOf(track(area.x, area.width, size.width), middle.x - size.width / 2) : partOf(track(area.y, area.height, size.height), middle.y - size.height / 2);
  return { place: near, along };
}

/** The bridge calls the dock's page may make. It shares its code with the main window, and gets no more than this. */
export const DOCK_CALLS = new Set([
  "snapshot",
  "installedFaces",
  // Its own window (desktop/dock-window.mjs).
  "dockState",
  "dockFit",
  "dockOpen",
  "dockDrag",
  "dockHit",
  "dockLeave",
  "dockOpenInBotkins",
  // Talking with a bot, as Quick Chat does.
  "mainChat",
  "createChat",
  "startProjectChat",
  "send",
  "stop",
  "setChatFlags",
  // The rest of the chat it shows, where the host sends a window only the end of each.
  "artifactMessagePage",
  // A live call from the dock (src/voice.ts).
  "voiceSettings",
  "remoteHosts",
  "beginLiveVoice",
  "startLiveVoice",
  "liveVoiceTranscript",
  "liveVoiceTool",
  "endLiveVoice",
  // What a reply holds: Copy, and links to the web.
  "copyText",
  "openLink",
]);

/** Refuses what the dock's page may not ask. A link of Botkins' own (a recipe, a team, a space) opens from the main window. */
export function checkDockCall(name, args = []) {
  if (!DOCK_CALLS.has(name)) throw new Error("Unknown window");
  if (name === "openLink" && !/^https?:\/\//i.test(String(args[0] ?? ""))) throw new Error("Open this link in Botkins.");
}

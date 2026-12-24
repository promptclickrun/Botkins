// Continuity 15 (mobile): opt-in phone geofences, OS region registration invariants, strict non-coordinate
// wire payloads, phone-local isolation, Link auth/validation, shared timezone helpers, and Settings > Location.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import {
  buildGeofenceTransition,
  DEFAULT_GEOFENCE_STATE,
  GEOFENCE_EVENT_ENTER,
  GEOFENCE_EVENT_EXIT,
  GEOFENCE_TASK_NAME,
  locationSettingSummary,
  MAX_GEOFENCE_PLACES,
  parseStoredGeofences,
  placeRowSubtitle,
  serializeGeofences,
  syncGeofenceRegistration,
  toLocationRegions,
  validateGeofencePlaceInput,
  type GeofenceNativeDeps,
  type GeofencePlace,
  type GeofenceState,
  type LocationRegionSpec,
} from "../src/device/geofencesLogic";
import { describeTimeZone, filterTimeZones, listIanaTimeZones, normalizeIanaTimeZone } from "../src/state/timezones";
import { findSettings } from "../src/features/settings/search";
import { routeMobileCall } from "../src/state/unified";

const fetcher = fetch as unknown as FetchLike;
const ROOT = resolve(__dirname, "..");

function makeFakeNative(initial: { permission?: "granted" | "denied" | "undetermined"; started?: boolean } = {}) {
  const calls = { start: [] as { task: string; regions: LocationRegionSpec[] }[], stop: [] as string[] };
  let started = initial.started ?? false;
  let permission = initial.permission ?? "granted";
  const deps: GeofenceNativeDeps = {
    async getBackgroundPermissionStatus() {
      return permission;
    },
    async hasStartedGeofencingAsync() {
      return started;
    },
    async startGeofencingAsync(taskName, regions) {
      started = true;
      calls.start.push({ task: taskName, regions });
    },
    async stopGeofencingAsync(taskName) {
      started = false;
      calls.stop.push(taskName);
    },
  };
  return {
    deps,
    calls,
    setPermission(p: "granted" | "denied" | "undetermined") {
      permission = p;
    },
    isStarted: () => started,
  };
}

const samplePlace: GeofencePlace = {
  id: "p1",
  label: "Home",
  latitude: 37.7749,
  longitude: -122.4194,
  radius: 150,
  notifyOnEnter: true,
  notifyOnExit: true,
  enabled: true,
};

test("geofencing is off by default and never registers OS regions unless opted in with boundHostId, permitted, and has enabled places", async () => {
  assert.deepEqual(DEFAULT_GEOFENCE_STATE, { enabled: false, boundHostId: null, places: [] });
  const fake = makeFakeNative({ permission: "granted", started: false });

  // Off by default -> never calls startGeofencingAsync
  const r0 = await syncGeofenceRegistration(DEFAULT_GEOFENCE_STATE, fake.deps);
  assert.deepEqual(r0, { registered: false, reason: "disabled", stopped: false });
  assert.equal(fake.calls.start.length, 0);

  // Enabled without boundHostId fails closed (P1 #7)
  const rUnbound = await syncGeofenceRegistration({ enabled: true, boundHostId: null, places: [samplePlace] }, fake.deps);
  assert.deepEqual(rUnbound, { registered: false, reason: "disabled", stopped: false });
  assert.equal(fake.calls.start.length, 0);

  // Places added while still opted out -> still never calls startGeofencingAsync
  const rOffWithPlace = await syncGeofenceRegistration({ enabled: false, boundHostId: "host-1", places: [samplePlace] }, fake.deps);
  assert.deepEqual(rOffWithPlace, { registered: false, reason: "disabled", stopped: false });
  assert.equal(fake.calls.start.length, 0);

  // Opted in, no places -> never calls startGeofencingAsync
  const rNoPlaces = await syncGeofenceRegistration({ enabled: true, boundHostId: "host-1", places: [] }, fake.deps);
  assert.deepEqual(rNoPlaces, { registered: false, reason: "no_places", stopped: false });
  assert.equal(fake.calls.start.length, 0);

  // Opted in with place, permission denied -> never calls startGeofencingAsync
  fake.setPermission("denied");
  const rDenied = await syncGeofenceRegistration({ enabled: true, boundHostId: "host-1", places: [samplePlace] }, fake.deps);
  assert.deepEqual(rDenied, { registered: false, reason: "permission_required", stopped: false });
  assert.equal(fake.calls.start.length, 0);

  // Opted in + boundHostId + granted + enabled place -> calls startGeofencingAsync with exact bounded region
  fake.setPermission("granted");
  const rOn = await syncGeofenceRegistration({ enabled: true, boundHostId: "host-1", places: [samplePlace] }, fake.deps);
  assert.deepEqual(rOn, { registered: true, count: 1 });
  assert.equal(fake.calls.start.length, 1);
  assert.equal(fake.calls.start[0].task, GEOFENCE_TASK_NAME);
  assert.equal(fake.calls.start[0].regions[0].identifier, "p1");
  assert.equal(fake.isStarted(), true);

  // Deleting the last enabled place calls stopGeofencingAsync
  const rEmpty = await syncGeofenceRegistration({ enabled: true, boundHostId: "host-1", places: [] }, fake.deps);
  assert.deepEqual(rEmpty, { registered: false, reason: "no_places", stopped: true });
  assert.equal(fake.calls.stop.length, 1);
  assert.equal(fake.isStarted(), false);

  // Re-enable and then turn geofences off -> calls stopGeofencingAsync
  await syncGeofenceRegistration({ enabled: true, boundHostId: "host-1", places: [samplePlace] }, fake.deps);
  assert.equal(fake.isStarted(), true);
  const rDisabled = await syncGeofenceRegistration({ enabled: false, boundHostId: null, places: [samplePlace] }, fake.deps);
  assert.deepEqual(rDisabled, { registered: false, reason: "disabled", stopped: true });
  assert.equal(fake.calls.stop.length, 2);
  assert.equal(fake.isStarted(), false);
});

test("place validation enforces 20-place OS cap, finite coords, radius bounds, and non-address labels", () => {
  // Valid place
  const ok = validateGeofencePlaceInput({ label: "  Gym ", latitude: "40.7128", longitude: "-74.006", radius: "200" }, []);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.label, "Gym");
    assert.equal(ok.value.radius, 200);
  }

  // Rejects bad coordinates, out-of-range radius, address-like label, duplicate name, both events off
  assert.equal(validateGeofencePlaceInput({ label: "Home", latitude: 95, longitude: 0 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "Home", latitude: 0, longitude: 200 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "Home", latitude: NaN, longitude: 0 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "Home", latitude: 37, longitude: -122, radius: 10 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "Home", latitude: 37, longitude: -122, radius: 9999 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "742 Evergreen Terrace", latitude: 37, longitude: -122 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "37.7749, -122.4194", latitude: 37, longitude: -122 }, []).ok, false);
  assert.equal(validateGeofencePlaceInput({ label: "home", latitude: 37, longitude: -122 }, [samplePlace]).ok, false);
  assert.equal(
    validateGeofencePlaceInput({ label: "Work", latitude: 37, longitude: -122, notifyOnEnter: false, notifyOnExit: false }, []).ok,
    false,
  );

  // Enforces 20-place iOS OS region cap
  const twenty: GeofencePlace[] = Array.from({ length: MAX_GEOFENCE_PLACES }, (_, i) => ({
    ...samplePlace,
    id: `p-${i}`,
    label: `Place ${i}`,
  }));
  assert.equal(validateGeofencePlaceInput({ label: "Place 21", latitude: 37, longitude: -122 }, twenty).ok, false);
  // Editing an existing place at 20 is still allowed
  assert.equal(validateGeofencePlaceInput({ label: "Place 0", latitude: 37.5, longitude: -122.5 }, twenty, "p-0").ok, true);
  assert.equal(toLocationRegions({ enabled: true, boundHostId: "host-1", places: twenty }).length, MAX_GEOFENCE_PLACES);

  // Round-trip phone-local serialization (boundHostId preserved, unbound cannot stay enabled)
  const state: GeofenceState = { enabled: true, boundHostId: "host-1", places: [samplePlace] };
  assert.deepEqual(parseStoredGeofences(serializeGeofences(state)), state);
  assert.equal(parseStoredGeofences(JSON.stringify({ enabled: true, places: [samplePlace] })).enabled, false);
  assert.equal(placeRowSubtitle(samplePlace), "Arriving and leaving · 150 m");
  assert.equal(locationSettingSummary(state, "America/Chicago"), "Chicago · 1 place active");
});

test("buildGeofenceTransition emits strictly { label, event, at } and never leaks coordinates or radius", () => {
  const enter = buildGeofenceTransition(GEOFENCE_EVENT_ENTER, "p1", [samplePlace], 1_700_000_000_000);
  assert.deepEqual(enter, { label: "Home", event: "enter", at: 1_700_000_000_000 });
  assert.deepEqual(Object.keys(enter!).sort(), ["at", "event", "label"]);

  const exit = buildGeofenceTransition(GEOFENCE_EVENT_EXIT, "p1", [samplePlace], 1_700_000_050_000);
  assert.deepEqual(exit, { label: "Home", event: "exit", at: 1_700_000_050_000 });

  // Respects paused place and per-event switches
  assert.equal(buildGeofenceTransition(GEOFENCE_EVENT_ENTER, "p1", [{ ...samplePlace, enabled: false }], 1000), null);
  assert.equal(buildGeofenceTransition(GEOFENCE_EVENT_EXIT, "p1", [{ ...samplePlace, notifyOnExit: false }], 1000), null);
  assert.equal(buildGeofenceTransition(GEOFENCE_EVENT_ENTER, "unknown", [samplePlace], 1000), null);
});

test("static privacy & battery audits: no continuous GPS APIs, coordinates never enter boot cache/widgets/Watch/settingsSync", () => {
  const geofenceCode = readFileSync(join(ROOT, "src/device/geofences.ts"), "utf8");
  const locationCode = readFileSync(join(ROOT, "src/device/location.ts"), "utf8");
  for (const src of [geofenceCode, locationCode]) {
    const codeOnly = src.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/\bwatchPositionAsync\b/.test(codeOnly), false);
    assert.equal(/\bstartLocationUpdatesAsync\b/.test(codeOnly), false);
  }

  for (const file of ["src/state/bootCacheLogic.ts", "src/state/settingsSync.ts", "src/state/widgetData.ts"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.equal(text.includes("geofence"), false, `${file} must not reference geofences`);
    assert.equal(text.includes("botkins.geofences"), false, `${file} must not store geofence places`);
  }

  // Settings > Location wiring, battery note, permission Open Settings fallback, and delete confirmation
  const settingsTsx = readFileSync(join(ROOT, "src/features/settings/directory.ts"), "utf8");
  assert.match(settingsTsx, /"\/settings\/location"/);
  const locationTsx = readFileSync(join(ROOT, "src/features/settings/Location.tsx"), "utf8");
  assert.match(locationTsx, /Linking\.openSettings/);
  // Both the question before it is turned on and the note under it say what it costs and what leaves the phone.
  assert.equal(locationTsx.match(/without constant GPS/g)?.length, 2);
  assert.equal(locationTsx.match(/stays on this phone/g)?.length, 2);
  assert.match(locationTsx, /computer hears only its name, and that you arrived or left/);
  const placeTsx = readFileSync(join(ROOT, "src/features/settings/LocationPlace.tsx"), "utf8");
  assert.match(placeTsx, /Alert\.alert/);
  assert.match(placeTsx, /Delete place/);

  // Settings search finds Location by location, timezone, and geofence terms
  const rows = [
    {
      title: "This phone",
      rows: [
        { title: "Location", words: "location timezone time zone home work geofence geofences places arrival departure" },
      ],
    },
  ];
  for (const q of ["location", "timezone", "geofence", "places"]) {
    assert.equal(findSettings(rows, q).length, 1);
  }
});

test("shared IANA timezone helpers validate, list, filter, and format cleanly", () => {
  assert.equal(normalizeIanaTimeZone(" America/Chicago "), "America/Chicago");
  assert.equal(normalizeIanaTimeZone("Not/Real"), null);
  assert.equal(normalizeIanaTimeZone("America/Chicago\u0007"), null);
  assert.equal(normalizeIanaTimeZone("A".repeat(65)), null);
  const zones = listIanaTimeZones();
  assert.ok(zones.length >= 20);
  assert.ok(filterTimeZones(zones, "new york").includes("America/New_York"));
  assert.match(describeTimeZone("America/Chicago"), /America\/Chicago/);
  assert.equal(describeTimeZone(null), "Not set");
});

test("Link end-to-end: owner sends timezones, message.tz, and strict geofence transitions; members, gadgets, coordinates, and older hosts are rejected", async (t) => {
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({
    relay: false,
    dir: mkdtempSync(join(tmpdir(), "botkins-geo-")),
    backend,
    port: 0,
    extraHosts: ["127.0.0.1"],
  });
  await link.setEnabled(true);
  t.after(() => link.stop());

  assert.ok(link.meta().capabilities.includes("timezones-v1"));
  assert.ok(link.meta().capabilities.includes("geofences-v1"));

  // Pair owner phone
  const ownerPair = await pair(
    fetcher,
    { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code },
    { name: "Owner iPhone", platform: "ios" },
  );
  const ownerClient = new LinkClient(ownerPair, {
    fetch: fetcher,
    onParts() {},
    onState() {},
  });
  t.after(() => ownerClient.stop());

  // Owner updates home/work timezones and sends a message with client tz
  await ownerClient.call("setPreferences", { timezones: { home: "America/Chicago", work: "America/New_York" } });
  const snap = backend.snapshot();
  assert.deepEqual(snap.settings.timezones, { home: "America/Chicago", work: "America/New_York" });

  const chatId = snap.chats[0].id;
  await ownerClient.call("send", chatId, "Checking time zone tag", { tz: "America/Los_Angeles" });
  const afterSend = backend.snapshot();
  const lastMsg = afterSend.chats[0].messages.findLast((m: { role: string }) => m.role === "user");
  assert.equal(lastMsg.tz, "America/Los_Angeles");

  // Owner phone reports strict geofence transition
  const geoRes = await ownerClient.call("link.device.geofence", { label: "Home", event: "enter", at: 1_700_000_000_000 });
  assert.equal(geoRes.ok, true);
  assert.equal(backend.geofenceEvents.length, 1);
  assert.equal(backend.geofenceEvents[0].label, "Home");
  assert.equal(backend.geofenceEvents[0].event, "enter");

  // Extra fields (coordinates / radius) are REFUSED on the wire
  await assert.rejects(() =>
    ownerClient.call("link.device.geofence", {
      label: "Home",
      event: "enter",
      at: 1_700_000_001_000,
      latitude: 37.7749,
      longitude: -122.4194,
    } as unknown as { label: string; event: "enter" | "exit"; at: number }),
  );

  // Gadget and desktop devices are REFUSED link.device.geofence (only enrolled owner phones permitted)
  const gadgetPair = await pair(
    fetcher,
    { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code },
    { name: "Desk Display", platform: "ios", kind: "gadget" },
  );
  const gadgetClient = new LinkClient(gadgetPair, {
    fetch: fetcher,
    onParts() {},
    onState() {},
  });
  t.after(() => gadgetClient.stop());
  await assert.rejects(() =>
    gadgetClient.call("link.device.geofence", { label: "Home", event: "enter", at: 1_700_000_002_000 }),
  );

  const desktopPair = await pair(
    fetcher,
    { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code },
    { name: "Work Mac", platform: "macos", kind: "desktop" },
  );
  const desktopClient = new LinkClient(desktopPair, {
    fetch: fetcher,
    onParts() {},
    onState() {},
  });
  t.after(() => desktopClient.stop());
  await assert.rejects(() =>
    desktopClient.call("link.device.geofence", { label: "Home", event: "enter", at: 1_700_000_002_500 }),
  );

  // Older host without onGeofence does not advertise geofences-v1 and refuses link.device.geofence
  const oldBackend = new MockBackend({ speed: 0.01 });
  delete oldBackend.onGeofence;
  const oldLink = new LinkHost({
    relay: false,
    dir: mkdtempSync(join(tmpdir(), "botkins-geo-old-")),
    backend: oldBackend,
    port: 0,
    extraHosts: ["127.0.0.1"],
  });
  await oldLink.setEnabled(true);
  t.after(() => oldLink.stop());
  assert.equal(oldLink.meta().capabilities.includes("geofences-v1"), false);
  const oldPair = await pair(
    fetcher,
    { hosts: ["127.0.0.1:" + oldLink.port], code: oldLink.startPairing().code },
    { name: "Owner iPhone", platform: "ios" },
  );
  const oldClient = new LinkClient(oldPair, { fetch: fetcher, onParts() {}, onState() {} });
  t.after(() => oldClient.stop());
  await assert.rejects(() =>
    oldClient.call("link.device.geofence", { label: "Home", event: "enter", at: 1_700_000_003_000 }),
  );
});

test("Round 1 P1-7: top-level background task import, explicit unified routing without scanning label, and strict owner host checks", () => {
  // Top-level synchronous defineTask registration imported from _layout.tsx
  const layoutSrc = readFileSync(join(ROOT, "src/app/_layout.tsx"), "utf8");
  assert.match(layoutSrc, /import "@\/device\/geofences"/);
  const geoSrc = readFileSync(join(ROOT, "src/device/geofences.ts"), "utf8");
  assert.match(geoSrc, /^ensureGeofenceTaskDefined\(\);/m);
  assert.match(geoSrc, /syncForPush\(/);
  assert.match(geoSrc, /view\.parts\.meta\?\.you\?\.kind !== "owner"/);
  assert.match(geoSrc, /callHost\(state\.boundHostId,\s*"link\.device\.geofence"/);

  // Unified routeMobileCall routes link.device.geofence without scanning label for host::id syntax
  const geoRoute = routeMobileCall(
    "link.device.geofence",
    [{ label: "hostB::Home", event: "enter", at: 1_700_000_000_000 }],
    { primaryId: "hostA", settingsHostId: "hostA", poolIds: ["hostA", "hostB"] },
  );
  assert.equal(geoRoute.kind, "single");
  if (geoRoute.kind === "single") {
    assert.equal(geoRoute.hostId, "hostA");
    assert.equal((geoRoute.args[0] as { label: string }).label, "hostB::Home");
  }

  // setPreferences({ timezones }) stays pinned to settingsHostId even when absent from poolIds (fails closed instead of writing primary)
  const tzRoute = routeMobileCall(
    "setPreferences",
    [{ timezones: { home: "America/Chicago" } }],
    { primaryId: "hostA", settingsHostId: "hostB", poolIds: ["hostA"] },
  );
  assert.equal(tzRoute.kind, "single");
  if (tzRoute.kind === "single") {
    assert.equal(tzRoute.hostId, "hostB");
  }

  // Time zone picker uses explicit callHost and fails closed when host is unavailable
  const tzPickerSrc = readFileSync(join(ROOT, "src/features/settings/LocationTimeZone.tsx"), "utf8");
  assert.match(tzPickerSrc, /callHost\(targetHostId,\s*"setPreferences"/);
  assert.match(tzPickerSrc, /if \(!hostReady\)/);
});

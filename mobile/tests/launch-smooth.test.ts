// A cold launch's hand-over from the splash screen, the link banner's grace period, and the first
// tab's wait for its saved bot in unified view (src/state/launch.ts, src/features/home/homeBot.ts).
// How the cover and the cut look is for a device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOME_BOT_WAIT_MS, waitingForHomeBot } from "../src/features/home/homeBot";
import {
  LAUNCH_SLOW_MS,
  LAUNCH_STATUS_DELAY_MS,
  LAUNCH_TIMEOUT_MS,
  LINK_BANNER_GRACE_MS,
  launchCovered,
  launchHolds,
  launchStatus,
  linkBanner,
  linkBannerTone,
  stillThere,
  SPLASH_BACKGROUND,
  SPLASH_BACKGROUND_DARK,
  SPLASH_IMAGE_WIDTH,
} from "../src/state/launch";
import { readFileSync } from "node:fs";
import { CREW_COLORS } from "../../desktop/src/shared/crew";

const cold = { paired: true, hydrated: false, synced: false, link: "connecting" as const, elapsedMs: 0 };

test("the cover is only for a paired launch with nothing cached and nothing live", () => {
  assert.equal(launchCovered(cold), true);
  assert.equal(launchCovered({ ...cold, hydrated: true }), false);
  assert.equal(launchCovered({ ...cold, paired: false }), false);
  assert.equal(launchCovered({ ...cold, synced: true }), false);
});

test("the cover never holds a cached or unpaired launch", () => {
  assert.equal(launchHolds({ ...cold, hydrated: true }), false);
  assert.equal(launchHolds({ ...cold, paired: false }), false);
});

test("the cover holds while connecting, and lets go when the link syncs", () => {
  assert.equal(launchHolds(cold), true);
  assert.equal(launchHolds({ ...cold, elapsedMs: LAUNCH_SLOW_MS }), true);
  assert.equal(launchHolds({ ...cold, synced: true, link: "online" }), false);
  // A sync that arrives while the link still reads connecting (unified, another computer slow) also lets go.
  assert.equal(launchHolds({ ...cold, synced: true }), false);
});

test("the cover lets go at once when the computer can't be reached or removed this phone", () => {
  assert.equal(launchHolds({ ...cold, link: "offline" }), false);
  assert.equal(launchHolds({ ...cold, link: "revoked" }), false);
});

test("an offline launch is never trapped on the cover", () => {
  assert.equal(launchHolds({ ...cold, elapsedMs: LAUNCH_TIMEOUT_MS - 1 }), true);
  assert.equal(launchHolds({ ...cold, elapsedMs: LAUNCH_TIMEOUT_MS }), false);
  assert.ok(LAUNCH_TIMEOUT_MS <= 6000);
});

test("the cover's status line waits, names the computer, then says it is slow", () => {
  assert.equal(launchStatus({ elapsedMs: 0, unified: false, name: "Studio" }), undefined);
  assert.equal(launchStatus({ elapsedMs: LAUNCH_STATUS_DELAY_MS, unified: false, name: "Studio" }), "Connecting to Studio…");
  assert.equal(launchStatus({ elapsedMs: LAUNCH_STATUS_DELAY_MS, unified: true, name: "Studio" }), "Connecting to your computers…");
  assert.equal(launchStatus({ elapsedMs: LAUNCH_STATUS_DELAY_MS, unified: false }), "Connecting to your computers…");
  assert.equal(launchStatus({ elapsedMs: LAUNCH_SLOW_MS, unified: false, name: "Studio" }), "Taking longer than usual…");
});

test("the cover matches the native splash screen", () => {
  const config = readFileSync(new URL("../app.config.ts", import.meta.url), "utf8");
  const splash = config.slice(config.indexOf('"expo-splash-screen"'));
  for (const color of [SPLASH_BACKGROUND, SPLASH_BACKGROUND_DARK]) assert.match(splash, new RegExp('backgroundColor: "' + color + '"'));
  assert.match(splash, new RegExp("imageWidth: " + SPLASH_IMAGE_WIDTH + ","));
  assert.deepEqual([CREW_COLORS.light.page, CREW_COLORS.dark.page], [SPLASH_BACKGROUND, SPLASH_BACKGROUND_DARK]);
  const cover = readFileSync(new URL("../src/ui/LaunchCover.tsx", import.meta.url), "utf8");
  for (const asset of ["assets/images/splash.png", "assets/images/splash-dark.png"]) {
    assert.ok(splash.includes(asset) && cover.includes(asset), asset + " survives the native handoff");
  }
});

test("the link banner says nothing during a normal connect", () => {
  const base = { link: "connecting" as const, synced: false, restarting: false };
  assert.equal(linkBanner({ ...base, connectingForMs: 0 }), "none");
  assert.equal(linkBanner({ ...base, connectingForMs: LINK_BANNER_GRACE_MS - 1 }), "none");
  assert.equal(LINK_BANNER_GRACE_MS, 4000);
  // A reconnect after a sync is never said.
  assert.equal(linkBanner({ ...base, synced: true, connectingForMs: 60_000 }), "none");
  assert.equal(linkBanner({ ...base, link: "online", connectingForMs: 0 }), "none");
});

test("a connect that stalls is said calmly, not as a warning", () => {
  const kind = linkBanner({ link: "connecting", synced: false, restarting: false, connectingForMs: LINK_BANNER_GRACE_MS });
  assert.equal(kind, "connecting");
  assert.equal(linkBannerTone(kind), "calm");
});

test("offline, revoked and a restarting computer are said at once", () => {
  const at = { synced: false, connectingForMs: 0 };
  assert.equal(linkBanner({ ...at, link: "offline", restarting: false }), "offline");
  assert.equal(linkBannerTone("offline"), "warning");
  assert.equal(linkBanner({ ...at, link: "revoked", restarting: false }), "revoked");
  assert.equal(linkBannerTone("revoked"), "danger");
  assert.equal(linkBanner({ ...at, link: "connecting", restarting: true }), "restarting");
  assert.equal(linkBanner({ ...at, link: "offline", restarting: true }), "restarting");
  // A removed phone is said even while a restart was expected.
  assert.equal(linkBanner({ ...at, link: "revoked", restarting: true }), "revoked");
  assert.equal(linkBannerTone("none"), undefined);
});

const hosts = (...states: string[]) => states.map((state, i) => ({ id: "h" + i, included: true, state }));

test("the first tab waits for its saved bot while another computer still connects", () => {
  const facts = { saved: "alfie", shown: [{ id: "gordie" }], unified: true, unifiedHosts: hosts("online", "connecting"), elapsedMs: 0 };
  assert.equal(waitingForHomeBot(facts), true);
  // The saved bot arrives.
  assert.equal(waitingForHomeBot({ ...facts, shown: [{ id: "gordie" }, { id: "alfie" }] }), false);
  // Every computer has settled, one way or the other.
  assert.equal(waitingForHomeBot({ ...facts, unifiedHosts: hosts("online", "offline") }), false);
  assert.equal(waitingForHomeBot({ ...facts, unifiedHosts: hosts("online", "revoked") }), false);
  // Time is up.
  assert.equal(waitingForHomeBot({ ...facts, elapsedMs: HOME_BOT_WAIT_MS }), false);
  assert.equal(waitingForHomeBot({ ...facts, elapsedMs: HOME_BOT_WAIT_MS - 1 }), true);
  // A computer left out of the unified view isn't waited for.
  assert.equal(waitingForHomeBot({ ...facts, unifiedHosts: [{ id: "h0", included: true, state: "online" }, { id: "h1", included: false, state: "connecting" }] }), false);
});

test("the first tab never waits with one computer, with no saved bot, or when it is already there", () => {
  const facts = { saved: "alfie", shown: [{ id: "gordie" }], unified: true, unifiedHosts: hosts("online", "connecting"), elapsedMs: 0 };
  assert.equal(waitingForHomeBot({ ...facts, unified: false }), false);
  assert.equal(waitingForHomeBot({ ...facts, saved: null }), false);
  assert.equal(waitingForHomeBot({ ...facts, saved: undefined }), false);
  assert.equal(waitingForHomeBot({ ...facts, shown: [{ id: "alfie" }] }), false);
});

test("a computer that is slow once isn't called out of reach in a chat", () => {
  assert.deepEqual((["online", "connecting", "offline", "revoked", undefined] as const).map(stillThere), [true, true, false, false, false]);
});

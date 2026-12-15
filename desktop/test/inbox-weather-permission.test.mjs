import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inboxWeatherPermission, WEATHER_URL, NWS_ORIGIN } from "../desktop/inbox-weather.mjs";
import approved from '../desktop/weather-sites.json' with { type: 'json' };
import catalog from '../src/shared/inboxUsStations.json' with { type: 'json' };

test('the Electron host and renderer agree on every public NWS lookup point', () => {
  assert.deepEqual(approved, catalog.us);
  for (const point of approved) {
    assert.match(point, /^-?\d+\.\d{3},-?\d+\.\d{3}$/);
    const [lat, lon] = point.split(',').map(Number);
    assert.ok(Math.abs(lat) <= 90 && Math.abs(lon) <= 180, point);
  }
});
import { weatherRequest } from "../src/shared/inboxWeather.ts";
import { alertAreas } from '../src/shared/inboxAlerts.ts';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "weather-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const htmlUrl = "file:///dist/index.html";
  const mainFrame = { url: htmlUrl };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { webContents, isDestroyed: () => false, isMinimized: () => false, isVisible: () => true };
  const options = { main: () => win, htmlUrl, file: join(dir, "consent"), platform: "darwin", ask: t.mock.fn(async () => true) };
  const sender = { sender: webContents, senderFrame: mainFrame };
  const details = { requestingUrl: htmlUrl, isMainFrame: true };
  return { win, options, sender, details, policy: inboxWeatherPermission(options) };
}

test("only the visible app document can ask, check or use the local grant", async (t) => {
  const { win, options, sender, details, policy } = setup(t);
  const guest = { ...sender.sender };
  assert.equal(policy.allows(sender.sender, details), false);
  assert.equal(await policy.permission(sender, "check"), "idle");
  for (const other of [{ ...sender, sender: guest }, { ...sender, senderFrame: { ...sender.senderFrame } }, {}]) {
    assert.equal(await policy.permission(other, "request"), "denied");
  }
  assert.equal(options.ask.mock.callCount(), 0);
  assert.equal(await policy.permission(sender, "request"), "granted");
  assert.equal(readFileSync(options.file, "utf8"), "nws-brightsky-v1");
  assert.match(options.ask.mock.calls[0].arguments[0].detail, /Bright Sky/);
  assert.match(options.ask.mock.calls[0].arguments[0].detail, /state codes.*zone IDs/);
  assert.equal(await inboxWeatherPermission(options).permission(sender, "check"), "granted");
  assert.equal(options.ask.mock.callCount(), 1);
  assert.equal(policy.allows(sender.sender, details), true);
  assert.equal(policy.allows(guest, details), false);
  for (const altered of [{}, { ...details, isMainFrame: false }, { ...details, requestingUrl: details.requestingUrl + "?mode=quick-chat" }, { ...details, requestingUrl: "botkins-app://frame-abc/" }]) {
    assert.equal(policy.allows(sender.sender, altered), false);
  }
  win.isMinimized = () => true;
  assert.equal(policy.allows(sender.sender, details), false);
  win.isMinimized = () => false;
  assert.equal(await policy.permission(sender, "denied"), "denied");
  assert.equal(policy.allows(sender.sender, details), false);
  assert.notEqual(await inboxWeatherPermission(options).permission(sender, "check"), "granted");
  await policy.permission(sender, "request");
  assert.equal(await policy.permission(sender, "disable"), "idle");
  assert.equal(policy.allows(sender.sender, details), false);
  assert.equal(await inboxWeatherPermission(options).permission(sender, "check"), "idle");
});

test("no grant after a dismissed dialog, navigation during consent, or a network-only location provider", async (t) => {
  const { sender, options, details } = setup(t);
  const linux = inboxWeatherPermission({ ...options, platform: "linux" });
  assert.equal(await linux.permission(sender, "request"), "unavailable");
  assert.equal(options.ask.mock.callCount(), 0);
  const denied = inboxWeatherPermission({ ...options, platform: "win32", ask: async () => false });
  assert.equal(await denied.permission(sender, "request"), "denied");
  assert.equal(denied.allows(sender.sender, details), false);
  const moved = inboxWeatherPermission({ ...options, ask: async () => { sender.senderFrame.url += "?mode=dictation-capture"; return true; } });
  assert.equal(await moved.permission(sender, "request"), "denied");
});

test("Linux only uses the consented portal and drops an in-flight result on withdrawal", async t => {
  const { options, sender, details } = setup(t);
  const read = Promise.withResolvers();
  const portal = t.mock.fn(() => read.promise);
  const policy = inboxWeatherPermission({ ...options, platform: "linux", portal });
  assert.equal(await policy.area(sender), null);
  assert.equal(await policy.permission(sender, "request"), "granted");
  assert.equal(policy.allows(sender.sender, details), false);
  assert.equal(await policy.area({ ...sender, senderFrame: { url: options.htmlUrl } }), null);
  const inflight = policy.area(sender);
  assert.equal(portal.mock.callCount(), 1);
  await policy.permission(sender, "disable");
  assert.ok(portal.mock.calls[0].arguments[0].signal.aborted);
  read.resolve({ latitude: 12, longitude: 24 });
  assert.equal(await inflight, null);
});

test("minimizing during opt-out cannot leave a saved grant or let an earlier prompt restore it", async (t) => {
  const { win, options, sender, policy } = setup(t);
  await policy.permission(sender, "request");
  win.isMinimized = () => true;
  assert.equal(await policy.permission(sender, "disable"), "idle");
  win.isMinimized = () => false;
  const pending = Promise.withResolvers();
  const restarted = inboxWeatherPermission({ ...options, ask: () => pending.promise });
  assert.equal(await restarted.permission(sender, "check"), "idle");
  const asking = restarted.permission(sender, "request");
  await restarted.permission(sender, "disable");
  pending.resolve(true);
  assert.equal(await asking, "denied");
  assert.equal(await restarted.permission(sender, "check"), "idle");
});

test("an old provider grant cannot authorize a different recipient", async (t) => {
  const { sender, options, details } = setup(t);
  writeFileSync(options.file, "allow");
  const policy = inboxWeatherPermission(options);
  assert.equal(await policy.permission(sender, "check"), "idle");
  assert.equal(policy.allows(sender.sender, details), false);
  assert.equal(options.ask.mock.callCount(), 0);
});

test("CSP and network policy restrict station forecasts and regional warnings to the opted-in main document", async (t) => {
  const { sender, policy } = setup(t);
  const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const connect = page.match(/connect-src ([^;]+)/)[1].split(" ");
  const { url } = weatherRequest({ latitude: 51.5, longitude: -0.1 });
  assert.equal(WEATHER_URL, "https://api.brightsky.dev/weather");
  assert.deepEqual(connect.filter((v) => v.startsWith("https:")), ["https://api.giphy.com/v1/gifs/", WEATHER_URL, ...['points/', 'gridpoints/', 'alerts/active',
    'zones/forecast/', 'zones/county/'].map(path => NWS_ORIGIN + path)]);
  const request = { url, method: "GET", resourceType: "xhr", webContents: sender.sender, frame: sender.senderFrame };
  assert.equal(policy.allowsForecast(request), false);
  const alerts = { ...request, url: NWS_ORIGIN + 'alerts/active?area=KS,MO' };
  assert.equal(policy.allowsForecast(alerts), false);
  await policy.permission(sender, "request");
  assert.equal(policy.allowsForecast(request), true);
  for (const path of ['points/39.128,-94.589', 'points/37.62,-122.366', 'gridpoints/EAX/43,52',
    'alerts/active?area=KS,MO', 'zones/forecast/MOZ029', 'zones/county/KSC091']) {
    assert.equal(policy.allowsForecast({ ...request, url: NWS_ORIGIN + path }), true);
  }
  for (const point of approved) {
    const [lat, lon] = point.split(',').map(Number);
    const area = alertAreas({ lat, lon }).join(',');
    if (area) assert.ok(policy.allowsForecast({ ...request, url: NWS_ORIGIN + 'alerts/active?area=' + area }), area);
  }
  for (const path of ['points/39.123,-94.567', 'points/39.128,-94.589?x=1', 'gridpoints/EAX/43,52/anything', 'alerts',
    'alerts/active', 'alerts/active?point=39.1,-94.6', 'alerts/active?area=ZZ', 'alerts/active?area=MO&point=39.1,-94.6',
    'zones/county/MOZ029', 'zones/forecast/MOZ029?point=39.1,-94.6', 'zones/forecast/MOZ029/alerts', 'zones?point=39.1,-94.6']) {
    assert.equal(policy.allowsForecast({ ...request, url: NWS_ORIGIN + path }), false);
  }
  for (const change of [{ method: "POST" }, { resourceType: "subFrame" }, { url: WEATHER_URL + "?lat=0&lon=0" }, { url: url + "&extra=1" },
    { url: url.replace("03779", "not-a-station") }, { url: url.replace("/weather", "/sources") }, { frame: {} }, { webContents: {} }]) {
    assert.equal(policy.allowsForecast({ ...request, ...change }), false);
  }
  assert.equal(policy.allowsForecast({ ...alerts, frame: {} }), false);
  await policy.permission(sender, 'disable');
  assert.equal(policy.allowsForecast(alerts), false);
});

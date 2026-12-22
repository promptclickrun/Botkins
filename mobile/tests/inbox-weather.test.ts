// Phone-specific weather view and lifecycle checks.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { inboxHeader } from "../../desktop/src/shared/inboxSky";
import { weatherCredit, type InboxWeather } from "../../desktop/src/shared/inboxWeather";
import { weekView } from "../../desktop/src/shared/inboxWeek";
import { mount, phoneModule } from "./render-phone";

const theme = phoneModule("../src/ui/theme", {
  "react-native": { Platform: { OS: "ios", select: choices => choices.ios } }, "@/state/prefs": {},
});
const now = Date.UTC(2026, 11, 12, 12);
const weather: InboxWeather = {
  provider: "brightSky", days: [],
  observedAt: now, zone: "UTC", code: 63, cloudPct: 90, precipMm: 2, windKmh: 15, gustKmh: 20,
  windDegrees: 90, tempC: 12, lowC: 6, highC: 16, precipChance: 70, sunrise: null, sunset: null,
};

function daybreak(reading: { status: string; weather: InboxWeather | null }) {
  const device = { watching: false, focused: true, motion: true, dark: false, width: 390, fontScale: 1, textSize: 17 };
  const opened: string[] = [];
  const actions: string[] = [];
  const alerts: { message: string; confirm: () => void }[] = [];
  const useTheme = () => theme.resolveTheme("ink", device.dark, device.textSize, "regular");
  const { Group } = phoneModule("../src/ui/List", {
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 0.5 } }, "lucide-react-native": {},
    "@/state/prefs": { usePrefs: () => false }, "./haptics": {}, "./Tap": {}, "./Text": {}, "./theme": { ...theme, useTheme },
  });
  const { InboxDaybreak } = phoneModule("../src/features/home/InboxDaybreak", {
    "expo-router": { useIsFocused: () => device.focused },
    "expo-linear-gradient": { LinearGradient: "Gradient" },
    "lucide-react-native": { RefreshCw: "Refresh", TriangleAlert: "Warning", CloudRain: "Rain", CloudSun: "Partly", Cloud: "Cloud", CloudFog: "Fog", CloudLightning: "Storm", CloudSnow: "Snow", Sun: "Sun", Moon: "Moon", MapPin: "Pin" },
    "react-native": {
      View: "View", ActivityIndicator: "Progress", Modal: "Modal", StyleSheet: { create: s => s }, useWindowDimensions: () => ({ ...device }),
      Linking: { openURL: async (url: string) => { opened.push(url); }, openSettings: async () => { opened.push("Settings"); } },
      Alert: { alert: (_title, message, choices) => alerts.push({ message, confirm: choices.find(c => c.style === "destructive").onPress }) },
    },
    "@/state/hooks": { usePart: () => undefined },
    "@/state/profile": { useProfile: () => "Alex" },
    "@/state/useAppActive": { useAppActive: enabled => enabled },
    "@/ui": { ...theme, useTheme, Sheet: "Sheet", Group, IconButton: "IconButton", Button: "Button", T: "Text", Tap: "Tap" },
    "@/ui/useMotion": { useMotion: enabled => enabled && device.motion },
    "./InboxCoast": { InboxCoast: "Coast" },
    "./useInboxWeather": { useInboxWeather: (active, visible = true) => {
      device.watching = active && visible;
      return active ? {
        ...reading, refresh: () => { actions.push("refresh"); }, enable: () => { actions.push("enable"); }, disable: () => { actions.push("disable"); },
      } : { weather: null, status: "idle" };
    } },
  });
  const draw = (visible = true) => createElement(InboxDaybreak, { viewport: { visible } });
  return { draw, device, opened, actions, alerts, Group };
}

test("the weather refresh button is separate from the forecast and reports progress", async t => {
  const reading = { status: "ready", weather, refreshing: false, refreshLimited: false };
  const { draw, device, actions } = daybreak(reading);
  const { root, unmount } = await mount(draw());
  t.after(unmount);
  const refresh = () => root.root.findByProps({ accessibilityLabel: "Refresh weather" });
  assert.ok(refresh().findByType("Refresh").props.size <= 18);
  assert.equal(refresh().props.hitSlop, 0);
  assert.ok(refresh().props.style.minWidth >= 44 && refresh().props.style.minHeight >= 44);
  await act(async () => refresh().props.onPress());
  assert.deepEqual(actions, ["refresh"]);
  assert.equal(root.root.findAllByType("Modal").length, 0);
  reading.refreshing = true;
  await act(async () => root.update(draw()));
  assert.equal(refresh().props.disabled, true);
  assert.equal(refresh().props.accessibilityState.busy, true);
  assert.equal(refresh().findAllByType("Progress").length, 1);
  device.motion = false;
  await act(async () => root.update(draw()));
  assert.equal(refresh().findAllByType("Progress").length, 0);
  reading.refreshing = false;
  reading.refreshLimited = true;
  await act(async () => root.update(draw()));
  assert.equal(refresh().props.disabled, true);
  assert.equal(refresh().props.accessibilityState.busy, false);
});

test("the warning opens a separate sheet and pauses the coast until dismissal", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const reading = { status: 'ready', weather, alerts: [{ id: '1', event: 'Hurricane Warning', area: 'Example', expires: now + 3600000, description: 'Example storm' }] };
  const { draw } = daybreak(reading);
  const { root, unmount } = await mount(draw());
  t.after(unmount);
  const warning = root.root.findByProps({ accessibilityLabel: 'Hurricane Warning' });
  await act(async () => warning.props.onPress());
  const sheet = root.root.findByType('Sheet');
  assert.equal(sheet.props.title, 'Weather alerts');
  assert.ok(sheet.findAllByType('Text').some(node => node.children.join('') === 'Example storm'));
  assert.equal(root.root.findByType('Coast').props.active, false);
  await act(async () => sheet.props.onClose());
  assert.equal(root.root.findByType('Coast').props.active, true);
});

test("scrolling past the coast pauses motion without dropping the forecast or repainting the sky", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { draw, device, opened, Group } = daybreak({ status: "ready", weather });
  const { root, unmount } = await mount(draw(true));
  t.after(unmount);
  const coast = () => root.root.findByType("Coast").props;
  const forecast = () => root.root.findByProps({ accessibilityHint: "Opens the 7-day forecast and location controls" }).props;
  const frame = coast().frame;
  const label = forecast().accessibilityLabel;
  assert.match(label, /Rain/);
  for (const visible of [false, true]) {
    t.mock.timers.tick(2000);
    await act(async () => root.update(draw(visible)));
    assert.equal(coast().active, visible);
    assert.equal(device.watching, visible);
    assert.deepEqual(coast().frame, frame);
    assert.equal(forecast().accessibilityLabel, label);
  }
  const credit = () => root.root.findAllByProps({ accessibilityRole: "link" });
  assert.equal(credit().length, 0);
  await act(async () => forecast().onPress());
  const sheet = root.root.findByType("Sheet");
  assert.equal(sheet.props.title, "7-day forecast");
  assert.deepEqual(root.root.findAllByType("Coast").map(c => c.props.active), [false, false]);
  assert.deepEqual(sheet.findByType("Coast").props.frame, frame);
  assert.equal(sheet.findAllByType(Group).length, 0);
  const { temperature } = weekView(weather, now)!;
  assert.ok(sheet.findAllByType("Text").some(node => node.children.join("") === temperature));
  assert.equal(credit().length, 1);
  const source = weatherCredit(weather);
  assert.equal(credit()[0].props.accessibilityLabel, source.label);
  const linkText = credit()[0].findByType("Text");
  assert.equal(linkText.children.join(""), source.short);
  assert.equal(linkText.props.numberOfLines, 1);
  await act(async () => credit()[0].props.onPress());
  assert.deepEqual(opened, [source.url]);
  const modal = root.root.findByType("Modal");
  assert.equal(modal.props.allowSwipeDismissal, true);
  await act(async () => modal.props.onRequestClose());
  assert.equal(root.root.findAllByType("Modal").length, 0);
  assert.equal(coast().active, true);
  device.focused = false;
  await act(async () => root.update(draw(true)));
  assert.equal(forecast().accessibilityLabel, "Local weather");
});

test("the sheet plots each available day on the week scale and reads a missing day without invented values", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const days = [63, 0, 2, 3, 45, 73, 95].map((code, i) => ({
    key: `2026-12-${12 + i}`, code, chance: i === 0 ? 40 : null, lowC: 12 + i, highC: 14 + i,
  }));
  const reading: { status: string; weather: InboxWeather } = { status: "ready", weather: { ...weather, provider: "nws", days } };
  const week = weekView(reading.weather, now)!;
  const { draw, device, actions, Group } = daybreak(reading);
  device.motion = false;
  const { root, unmount } = await mount(draw());
  t.after(unmount);
  await act(async () => root.root.findByProps({ accessibilityHint: "Opens the 7-day forecast and location controls" }).props.onPress());
  assert.equal(root.root.findByType("Modal").props.animationType, "none");
  const sheet = root.root.findByType("Sheet");
  const group = sheet.findByType(Group);
  const rows = () => group.findAllByProps({ accessible: true });
  assert.equal(rows().length, 7);
  assert.deepEqual(rows().map(row => row.props.accessibilityLabel), week.days.map(d => d.description));
  const text = node => node.findAllByType("Text").map(t => t.children.join(""));
  assert.deepEqual(text(sheet).slice(0, 4), [`As of ${week.updated}`, week.temperature, week.condition, week.range]);
  assert.equal(text(sheet).at(-1), weatherCredit(reading.weather).short);
  assert.deepEqual(text(rows()[0]), ["Today", "40%", week.days[0].low, week.days[0].high]);
  assert.deepEqual(text(rows()[1]), [week.days[1].label, week.days[1].low, week.days[1].high]);
  assert.equal(rows()[0].findAllByType("Rain").length, 1);
  assert.equal(rows()[6].findAllByType("Storm").length, 1);
  const style = node => Object.assign({}, ...[node.props.style].flat());
  assert.equal(style(rows()[0]).flexDirection, "row");
  assert.equal(group.findAllByType("View").filter(view => style(view).height === 0.5).length, 6);
  const bars = () => group.findAllByType("Gradient").map(style);
  assert.deepEqual(bars().map(bar => [bar.left, bar.right]), days.map((_, i) => [`${i * 12.5}%`, `${(6 - i) * 12.5}%`]));
  const markers = group.findAllByType("View").filter(view => style(view).backgroundColor === "white");
  assert.deepEqual(markers.map(view => style(view).left), ["0%"]);

  device.width = 320;
  device.fontScale = 1.6;
  device.textSize = 20;
  device.dark = true;
  reading.status = "stale";
  reading.weather = { ...weather, days: days.filter((_, i) => i !== 2) };
  await act(async () => root.update(draw()));
  assert.notEqual(style(rows()[0]).flexDirection, "row");
  assert.ok(text(sheet).includes(`Last known ${week.updated}`));
  assert.equal(text(sheet).at(-1), weatherCredit(reading.weather).short);
  assert.deepEqual(text(rows()[2]), [week.days[2].label, "Not available"]);
  assert.equal(rows()[2].props.accessibilityLabel, weekView(reading.weather, now)!.days[2].description);
  assert.equal(rows()[2].findAllByType("Partly").length, 0);
  assert.equal(bars().length, 6);
  await act(async () => sheet.findByProps({ title: "Try again" }).props.onPress());
  assert.deepEqual(actions, ["enable"]);
});

test("the weather sheet explains the shared location grant and only credits a source after a forecast", async t => {
  const reading = { status: "idle", weather: null };
  const { draw, opened, actions, alerts, Group } = daybreak(reading);
  const { root, unmount } = await mount(draw());
  t.after(unmount);
  for (const [status, title] of [["idle", "Allow location"], ["denied", "Open Settings"], ["unavailable", "Try again"], ["loading", null]] as const) {
    reading.status = status;
    await act(async () => root.update(draw()));
    assert.equal(root.root.findAllByProps({ accessibilityLabel: "Refresh weather" }).length, 0);
    await act(async () => root.root.findByType("Tap").props.onPress());
    const sheet = root.root.findByType("Sheet");
    const notice = inboxHeader(now, undefined, "Alex", null, status).details;
    assert.ok(sheet.findAllByType("Text").some(t => t.children.join("") === notice));
    assert.ok(sheet.findAllByType("Text").some(t => t.children.join("").includes("lets bots")));
    assert.equal(sheet.findAllByType(Group).length, 0);
    assert.equal(sheet.findAllByProps({ accessibilityRole: "link" }).length, 0);
    const off = sheet.findAllByType("Tap").filter(tap => tap.findByType("Text").children.join("") === "Turn off location");
    assert.equal(off.length, status === "idle" ? 0 : 1);
    if (title) await act(async () => { sheet.findByProps({ title }).props.onPress(); sheet.props.onClose(); });
    else {
      assert.equal(sheet.findAllByType("Button").length, 0);
      assert.equal(alerts.length, 0);
      await act(async () => off[0].props.onPress());
      assert.deepEqual(actions, ["enable", "enable"]);
      assert.match(alerts[0].message, /bots/);
      await act(async () => alerts[0].confirm());
    }
  }
  assert.deepEqual(actions, ["enable", "enable", "disable"]);
  assert.deepEqual(opened, ["Settings"]);
});

const key = 'botkins.deviceSources.v1';
async function locationApp(saved: Map<string, string>, grant = true, promptInactive = false) {
  let fail = false;
  const prefs = phoneModule('../src/state/devicePrefs', {
    '@/state/keep': {
      readKept: async name => saved.get(name) ?? null,
      keep: async (name, value) => {
        if (fail && name === key) throw Error('storage busy');
        saved.set(name, value);
      },
      forget: async name => saved.delete(name),
    },
  });
  await prefs.loadDevicePrefs();
  let change: (() => void) | undefined;
  let prompts = 0, reads = 0, stops = 0;
  let granted = grant;
  let canAskAgain = true;
  let signal: AbortSignal | undefined;
  const AppState = {
    currentState: "active",
    addEventListener(_name: string, fn: () => void) { change = fn; return { remove() { change = undefined; } }; },
  };
  const Location = {
    Accuracy: { Balanced: 3 },
    getForegroundPermissionsAsync: async () => ({ granted, status: granted ? 'granted' : canAskAgain ? 'undetermined' : 'denied', canAskAgain }),
    requestForegroundPermissionsAsync: async () => {
      prompts++;
      if (promptInactive) { AppState.currentState = 'inactive'; change?.(); }
      granted = true;
      return { granted };
    },
    hasServicesEnabledAsync: async () => true,
    watchPositionAsync: async (options, emit) => {
      reads++;
      assert.equal(options.accuracy, Location.Accuracy.Balanced);
      assert.equal(options.mayShowUserSettingsDialog, false);
      emit({ coords: { latitude: 51.51876, longitude: -0.11345 }, timestamp: Date.now() });
      return { remove() { stops++; } };
    },
  };
  const { useInboxWeather } = phoneModule("../src/features/home/useInboxWeather", {
    "react-native": { AppState },
    "@/state/devicePrefs": prefs,
    "@/ui/useOnShow": { useOnShow: (active) => active },
    "@/device/native": { locationModule: () => Location },
    "expo/fetch": { fetch: async (url, options) => {
      assert.equal(new URL(url).host, "api.brightsky.dev");
      assert.equal(new URL(url).searchParams.get("wmo_station_id"), "03779");
      assert.doesNotMatch(url, /lat|lon|51\.5/);
      assert.equal(options.body, undefined);
      assert.equal(options.headers["Cache-Control"], "no-store");
      signal = options.signal;
      return new Promise(() => {});
    } },
  });
  let state;
  function Screen({ active, visible = true }) { state = useInboxWeather(active, visible); return null; }
  const { root, unmount } = await mount(createElement(Screen, { active: true }));
  return {
    unmount, status: () => state.status, prefs, fail: (value: boolean) => { fail = value; },
    counts: () => [prompts, reads, stops], signal: () => signal,
    enable: () => act(async () => state.enable()),
    disable: () => act(async () => state.disable()),
    scroll: (visible: boolean) => act(async () => root.update(createElement(Screen, { active: true, visible }))),
    tab: (active: boolean) => act(async () => root.update(createElement(Screen, { active }))),
    location: (level: string) => act(async () => prefs.setSourceLevel('location', level)),
    appState: (value: string) => act(async () => { AppState.currentState = value; change?.(); }),
    revoke: () => { granted = false; canAskAgain = false; },
  };
}

test('scrolling the header away cancels pending weather and keeps location off until visible', async t => {
  const app = await locationApp(new Map([[key, '{"location":"read"}']])); t.after(app.unmount);
  const first = app.signal();
  await app.scroll(false);
  assert.ok(first?.aborted);
  await app.location('off');
  await app.location('read');
  assert.deepEqual(app.counts(), [0, 1, 1]);
  await app.scroll(true);
  assert.deepEqual(app.counts(), [0, 2, 2]);
});

test('Device access grants weather without another prompt; revocation aborts and off-tab changes apply', async t => {
  const app = await locationApp(new Map([[key, '{"location":"read"}']])); t.after(app.unmount);
  assert.deepEqual(app.counts(), [0, 1, 1]);
  const first = app.signal();
  await app.location('off');
  assert.ok(first?.aborted);
  assert.equal(app.status(), 'idle');
  await app.tab(false);
  await app.location('read');
  assert.deepEqual(app.counts(), [0, 1, 1]);
  await app.tab(true);
  assert.deepEqual(app.counts(), [0, 2, 2]);
  await app.appState('background');
  assert.ok(app.signal()?.aborted);
  app.revoke();
  await app.appState('active');
  assert.deepEqual(app.counts(), [0, 2, 2]);
  assert.equal(app.status(), 'denied');
});

test('only an explicit location grant enables bots and one native prompt covers subsequent uses', async t => {
  const disk = new Map([['botkins.inboxWeather.brightsky.v1', 'allow']]);
  const app = await locationApp(disk, false); t.after(app.unmount);
  assert.deepEqual(app.counts(), [0, 0, 0]);
  await app.enable();
  assert.deepEqual(app.counts(), [1, 1, 1]);
  assert.deepEqual(JSON.parse(disk.get(key)!), { location: 'read' });
  await app.disable();
  assert.equal(app.status(), 'idle');
  assert.equal(app.prefs.useDevicePrefs.getState().sources.location, undefined);
  await app.enable();
  assert.deepEqual(app.counts(), [1, 2, 2]);
});

test('iOS saves an Allow response delivered while inactive and waits for foreground before reading', async t => {
  const disk = new Map();
  const app = await locationApp(disk, false, true); t.after(app.unmount);
  await app.enable();
  assert.deepEqual(app.counts(), [1, 0, 0]);
  assert.deepEqual(JSON.parse(disk.get(key)), {location: 'read'});
  await app.appState('active');
  assert.deepEqual(app.counts(), [1, 1, 1]);
});

test('undetermined OS permission never prompts passively and uses the existing device grant', async t => {
  const disk = new Map([[key, '{"location":"read"}']]);
  const app = await locationApp(disk, false); t.after(app.unmount);
  assert.equal(app.status(), 'idle');
  assert.deepEqual(app.counts(), [0,0,0]);
  await app.enable();
  assert.deepEqual(app.counts(), [1,1,1]);
  app.revoke();
  await app.appState('active');
  assert.equal(app.status(), 'denied');
  assert.deepEqual(app.counts(), [1,1,1]);
});

test('Always keeps weather on, and narrowing it to While open never blocks location', async t => {
  const disk = new Map([[key, '{"location":"interact"}']]);
  const app = await locationApp(disk); t.after(app.unmount);
  assert.deepEqual(app.counts(), [0, 1, 1]);
  await app.location('read');
  assert.deepEqual(JSON.parse(disk.get(key)!), { location: 'read' });
  await app.location('interact');
  assert.deepEqual(JSON.parse(disk.get(key)!), { location: 'interact' });
  assert.equal(disk.has('botkins.locationOff.v1'), false);
  assert.equal(app.prefs.useDevicePrefs.getState().sources.location, 'interact');
});

test('OS permission alone or failed storage cannot turn location on; revocation survives a failed switch write', async t => {
  const disk = new Map([[key, '{"contacts":"read"}']]);
  const first = await locationApp(disk);
  first.fail(true);
  await first.enable();
  assert.equal(first.status(), 'idle');
  assert.deepEqual(first.counts(), [0,0,0]);
  first.fail(false);
  await first.enable();
  assert.deepEqual(first.counts(), [0,1,1]);
  first.fail(true);
  await first.disable();
  assert.ok(first.signal()?.aborted);
  await first.unmount();
  const cold = await locationApp(disk); t.after(cold.unmount);
  assert.deepEqual(cold.counts(), [0,0,0]);
  assert.deepEqual(cold.prefs.useDevicePrefs.getState().sources, { contacts: 'read' });
  await cold.enable();
  assert.deepEqual(cold.counts(), [0,1,1]);
});

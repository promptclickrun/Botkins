import assert from "node:assert/strict";
import test from "node:test";
import * as weather from "../src/shared/inboxWeather.ts";

const now = Date.parse("2026-02-12T23:30:00Z");
const minute = 60_000;
const london = { latitude: 51.51876, longitude: -0.11345, accuracy: 5 };
test("only a public station and UTC hours leave the viewing device after coarse local matching", () => {
  const request = weather.weatherRequest(london, now);
  assert.deepEqual(request, weather.weatherRequest({ latitude: 51.5, longitude: -0.1 }, now));
  assert.equal(request.url, "https://api.brightsky.dev/weather?wmo_station_id=03779&date=2026-02-11T22:00Z&last_date=2026-02-20T00:00Z&units=dwd");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.referrerPolicy, "no-referrer");
  assert.equal(request.options.credentials, "omit");
  assert.equal(request.options.cache, "no-store");
  assert.doesNotMatch(JSON.stringify([request.url, request.options]), /lat|lon|accuracy|apikey|address|51\.5|-0\.1|body/i);
  assert.equal(weather.weatherRequest({ latitude: 0, longitude: 0 }), null, "no nearby forecast, no network");
  for (const latitude of [Infinity, 91, -91, null, NaN, "0"]) assert.equal(weather.weatherRequest({ latitude, longitude: 0 }), null);
  assert.equal(weather.weatherRequest({ latitude: 0, longitude: -181 }), null);
});

function timeline(at = now) {
  const epoch = Math.floor(at / 3600000) * 3600000;
  return {
    sources: [{ id: 42, wmo_station_id: "03779", lat: 51, lon: 0, station_name: "private" }],
    weather: Array.from({ length: 24 }, (_, i) => ({
      timestamp: new Date(epoch + i * 3600000).toISOString(), source_id: 42,
      temperature: [1, -2, 4][i] ?? 2, wind_speed: 15, wind_gust_speed: 20, wind_direction: 350,
      cloud_cover: 75, precipitation: 1.2, condition: "rain", icon: "cloudy",
      precipitation_probability: [99, 20, 40, 15, 80][i] ?? null,
    })),
  };
}

test("hourly conditions, local solar times, next-day range and three-hour probability cross midnight", () => {
  const data = timeline();
  const request = weather.weatherRequest(london, now);
  const { sunrise, sunset, ...rest } = weather.readWeather(data, now, request);
  assert.deepEqual(rest, {
    provider: 'brightSky', days: [
      { key: '2026-02-12', lowC: 1, highC: 1, code: 63, chance: 99 },
      { key: '2026-02-13', lowC: -2, highC: 4, code: 63, chance: 80 },
    ],
    observedAt: now - 30 * minute, tempC: 1, highC: 4, lowC: -2, code: 63, windKmh: 15, gustKmh: 20, windDegrees: 350,
    cloudPct: 75, precipMm: 1.2, precipChance: 40, zone: "Europe/London",
  });
  assert.ok(Math.abs(sunrise - Date.parse("2026-02-12T07:20Z")) < 8 * minute);
  assert.ok(Math.abs(sunset - Date.parse("2026-02-12T17:10Z")) < 8 * minute);
  for (const [condition, code] of [["snow", 73], ["thunderstorm", 95], ["fog", 45], ["hail", 96], ["sleet", 66]]) {
    data.weather[0].condition = condition;
    assert.equal(weather.readWeather(data, now, request).code, code);
  }
  assert.match(weather.INBOX_WEATHER_CREDIT.label, /Deutscher Wetterdienst/);
  assert.equal(weather.INBOX_WEATHER_CREDIT.url, "https://creativecommons.org/licenses/by/4.0/");
});

test("missing optional station measurements stay conservative and polar night has no solar events", () => {
  const at = Date.parse("2026-12-20T14:15Z");
  const data = timeline(at);
  const request = weather.weatherRequest({ latitude: 78.2, longitude: 15.5 }, at);
  data.sources[0].wmo_station_id = request.station.id;
  for (const row of data.weather) Object.assign(row, { condition: "dry", precipitation_probability: null, wind_gust_speed: null, precipitation: null });
  const polar = weather.readWeather(data, at, request);
  assert.equal(polar.sunrise, null);
  assert.equal(polar.sunset, null);
  assert.equal(polar.precipChance, null);
  assert.equal(polar.gustKmh, polar.windKmh);
  assert.equal(polar.precipMm, 0);
  assert.equal(polar.code, 2);
});

test("bad observations and malformed provider responses fail closed", () => {
  const data = timeline();
  const request = weather.weatherRequest(london, now);
  for (const value of [null, {}, { ...data, weather: [] }, { ...data, sources: [{ id: 42, wmo_station_id: "99999" }] }, timeline(now - 30 * 3600000), timeline(now + 3600000)]) {
    assert.equal(weather.readWeather(value, now, request), null);
  }
  for (const bad of [{ temperature: null }, { cloud_cover: 101 }, { condition: "unknown" }, { wind_direction: Infinity }, { wind_speed: -1 }, { precipitation: "1" }]) {
    assert.equal(weather.readWeather({ ...data, weather: [{ ...data.weather[0], ...bad }, ...data.weather.slice(1)] }, now, request), null);
  }
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
function setup(t, access = "granted") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const dev = {
    access, front: true, asks: 0, reads: 0, stops: 0, requests: [], status: 200,
    visible: () => dev.front,
    listen(wake) { dev.wake = wake; return () => { dev.wake = null; }; },
    async permission(ask) { if (ask) dev.asks++; return dev.access; },
    async disable() { dev.access = "idle"; },
    watch(done) {
      dev.reads++;
      done(dev.location ?? london);
      return () => dev.stops++;
    },
    controller: () => new AbortController(),
    async fetch(url, options) {
      dev.requests.push({ url, options });
      return { ok: dev.status === 200, status: dev.status, json: async () => timeline(Date.now()) };
    },
  };
  const source = weather.createInboxWeather(dev);
  const off = source.subscribe(() => {});
  t.after(off);
  return { dev, source, off, view: source.getSnapshot, async tick(ms) { t.mock.timers.tick(ms); await settle(); } };
}

const us = { latitude: 39.10765, longitude: -94.5923 };
test('public station coordinates have canonical decimals, grid numbers accept digits only', async () => {
  const { gridFor, nwsForecast } = await import('../src/shared/nwsForecast.ts');
  assert.equal(weather.weatherRequest({ latitude: 37.60, longitude: -122.4 }).url, 'https://api.weather.gov/points/37.62,-122.366');
  const target = gridFor({properties: {...point.properties, gridX: '43', gridY: '52'}});
  const data = grid(now);
  data.properties.gridY = '52';
  assert.equal(nwsForecast(data, now, target).provider, 'nws');
  for (const value of ['52/forecast', ' 52', '52.0', null, 53]) {
    data.properties.gridY = value;
    assert.equal(nwsForecast(data, now, target), null);
  }
});
const point = { properties: { gridId: 'EAX', gridX: 43, gridY: 52, timeZone: 'America/Chicago' } };
function grid(at) {
  const time = new Date(Math.floor(at / 3600000) * 3600000).toISOString();
  const field = (unit, value) => ({ uom: 'wmoUnit:' + unit, values: [{ validTime: time + '/P7DT6H', value }] });
  return { properties: { ...point.properties, windSpeed: field('km_h-1', 16), skyCover: field('percent', 60),
    temperature: field('degC', -4), windDirection: field('degree_(angle)', 180),
    weather: field('', [{ weather: 'snow', intensity: 'light' }]), probabilityOfPrecipitation: field('percent', 65) } };
}

test('NWS routes by local geography, not locale or distant stations, and only sends a public site', () => {
  for (const [latitude, longitude] of [[42.3314,-83.0458],[21.3099,-157.8581],[18.4655,-66.1057],[61.2,-149.9],[44,-101],[13.48,144.75]]) {
    assert.ok(weather.weatherRequest({latitude, longitude}).us);
  }
  for (const [latitude, longitude] of [[42.3149,-83.0364],[49.28,-123.12],[32.51,-117.04],[43.65,-79.38],[51.5,-0.1]]) {
    assert.equal(weather.weatherRequest({latitude, longitude})?.us, null);
  }
  const request = weather.weatherRequest(us, now);
  assert.equal(request.url, 'https://api.weather.gov/points/39.128,-94.589');
  assert.doesNotMatch(JSON.stringify(request), /39\.10765|94\.5923/);
});

test('US uses NWS, caches grid mapping, clears it on revoke, and never queries the backup on success', async t => {
  const { dev, view, tick } = setup(t);
  dev.location = us;
  const urls = [];
  dev.fetch = async url => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => url.includes('points/') && !url.includes('gridpoints/') ? point : grid(Date.now()) };
  };
  await settle();
  assert.equal(view().weather.provider, 'nws');
  assert.equal(view().weather.code, 71);
  assert.equal(view().weather.days.slice(0, 7).length, 7);
  assert.equal(weather.weatherCredit(view().weather).url, 'https://www.weather.gov/');
  assert.deepEqual(urls, ['https://api.weather.gov/points/39.128,-94.589','https://api.weather.gov/gridpoints/EAX/43,52']);
  await tick(15 * minute);
  assert.equal(urls[2], urls[1]);
  dev.access = 'denied'; dev.wake(); await settle();
  dev.access = 'granted'; dev.wake(); await settle();
  assert.equal(urls[3], urls[0]);
});

for (const fault of ['timeout', '503', 'bad-grid', 'malformed', 'offline']) test(`US ${fault} falls back to station ID and credits Bright Sky`, async t => {
  const { dev, view, tick } = setup(t);
  dev.location = us;
  const urls = [];
  dev.fetch = async (url, {signal}) => {
    urls.push(url);
    if (url.includes('brightsky')) {
      const data = timeline(Date.now()); data.sources[0].wmo_station_id = '72446';
      return { ok: true, status: 200, json: async () => data };
    }
    if (fault === 'offline') throw new Error('offline');
    if (fault === 'timeout') return new Promise(() => {});
    if (fault === '503') return {ok: false, status: 503};
    if (fault === 'malformed') return {ok: true, json: async () => ({properties:{...point.properties,gridId:'???'}})};
    return {ok: true, json: async () => point};
  };
  await settle();
  if (fault === 'timeout') await tick(4001);
  assert.equal(view().status, 'ready');
  assert.equal(view().weather.provider, 'brightSky');
  assert.match(weather.weatherCredit(view().weather).short, /Bright Sky/);
  assert.match(urls.at(-1), /wmo_station_id=72446/);
  assert.equal(urls.length, fault === 'bad-grid' ? 3 : 2);
});

test('revocation while resolving a US station stops both the next request and outage fallback', async t => {
  const { dev, view } = setup(t); dev.location = us;
  let calls = 0;
  dev.fetch = async () => { calls++; dev.access = 'denied'; return {ok: false, status: 500}; };
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(view(), {status: 'denied', weather: null});
});

test("only enable prompts, a refusal stays quiet, and revocation discards a fresh sample", async (t) => {
  const { dev, source, view, tick } = setup(t, "idle");
  await settle();
  assert.equal(view().status, "idle");
  assert.equal(dev.asks, 0);
  dev.access = "denied";
  source.enable(); source.enable();
  await settle();
  await tick(60 * minute);
  assert.equal(dev.asks, 1);
  assert.equal(dev.reads, 0);
  assert.deepEqual(view(), { status: "denied", weather: null });
  dev.access = "granted";
  dev.wake();
  await settle();
  assert.equal(view().status, "ready");
  dev.access = "denied";
  dev.wake();
  await settle();
  assert.deepEqual(view(), { status: "denied", weather: null });
  dev.access = "granted";
  dev.wake();
  await settle();
  assert.equal(dev.requests.length, 2, "discarded cache cannot reappear");
});

test("visible subscribers share one fix, pause on hide, and check permission before reusing the cache", async (t) => {
  const { dev, source, view, tick, off } = setup(t);
  const leave = source.subscribe(() => {});
  await settle();
  assert.equal(dev.asks, 0);
  assert.equal(dev.requests.length, 1);
  assert.equal(dev.stops, 1);
  off();
  await tick(14 * minute);
  dev.front = false; dev.wake(); source.enable();
  assert.deepEqual(view(), { status: "idle", weather: null });
  dev.front = true; dev.wake();
  await settle();
  assert.equal(view().status, "ready");
  assert.equal(dev.reads, 1);
  await tick(minute);
  assert.equal(dev.requests.length, 2);
  dev.front = false; dev.wake();
  await tick(20 * minute);
  assert.equal(dev.reads, 2);
  assert.equal(dev.asks, 0);
  dev.access = "denied"; dev.front = true; dev.wake();
  await settle();
  assert.equal(view().weather, null);
  leave();
  assert.equal(dev.wake, null);
});

test("failure marks data stale, backs off across reopens and expires it by observation time", async (t) => {
  const { dev, view, tick } = setup(t);
  await settle();
  dev.status = 429;
  await tick(15 * minute);
  assert.equal(view().status, "stale");
  assert.equal(view().weather.observedAt, now - 30 * minute);
  dev.wake();
  await settle(); // Let the foreground permission check finish before advancing its deadline.
  await tick(4 * minute);
  assert.equal(dev.requests.length, 2);
  await tick(minute);
  await tick(5 * minute);
  assert.equal(dev.requests.length, 3);
  await tick(65 * minute);
  assert.deepEqual(view(), { status: "unavailable", weather: null });
});

test("background cancellation aborts HTTP and drops the late response", async (t) => {
  const { dev, view } = setup(t);
  const pending = Promise.withResolvers();
  let signal;
  dev.fetch = (_, options) => { signal = options.signal; return pending.promise; };
  await settle();
  assert.equal(view().status, "loading");
  dev.front = false; dev.wake();
  assert.ok(signal.aborted);
  pending.resolve({ ok: true, json: async () => timeline() });
  await settle();
  assert.deepEqual(view(), { status: "idle", weather: null });
});

test("a timed-out native subscription is removed even if it registers late", async (t) => {
  const { dev, view, tick } = setup(t);
  const pending = Promise.withResolvers();
  let emit;
  dev.watch = (done) => { emit = done; return pending.promise; };
  await settle();
  await tick(25_000);
  assert.equal(view().status, "unavailable");
  pending.resolve(() => dev.stops++);
  emit(london);
  await settle();
  assert.equal(dev.stops, 1);
  assert.equal(dev.requests.length, 0);
});

test("loss of access between the fix and the request blocks transmission", async (t) => {
  const { dev, view } = setup(t);
  dev.watch = (done) => {
    dev.access = "denied";
    done(london);
    return () => {};
  };
  await settle();
  assert.equal(dev.requests.length, 0);
  assert.deepEqual(view(), { status: "denied", weather: null });
});

test("returning from a native prompt waits for the one outstanding decision", async (t) => {
  const { dev, source, view } = setup(t, "idle");
  await settle();
  const pending = Promise.withResolvers();
  dev.permission = async (ask) => { if (!ask) return dev.access; dev.asks++; return pending.promise; };
  source.enable();
  dev.front = false; dev.wake();
  dev.front = true; dev.wake(); source.enable();
  dev.access = "granted";
  pending.resolve("granted");
  await settle();
  assert.equal(dev.asks, 1);
  assert.equal(dev.requests.length, 1);
  assert.equal(view().status, "ready");
});

test("a late forecast after revocation cannot replace the denied state", async (t) => {
  const { dev, view } = setup(t);
  const pending = Promise.withResolvers();
  dev.fetch = async () => ({ ok: true, json: () => pending.promise });
  await settle();
  dev.access = "denied";
  pending.resolve(timeline());
  await settle();
  assert.deepEqual(view(), { status: "denied", weather: null });
});

test("disable immediately drops the cache, aborts pending work and stops automatic reads", async (t) => {
  const { dev, view, source, tick } = setup(t);
  await settle();
  let signal;
  dev.fetch = (_, options) => { signal = options.signal; return new Promise(() => {}); };
  await tick(15 * minute);
  assert.ok(view().weather);
  source.disable();
  assert.equal(signal.aborted, true);
  assert.deepEqual(view(), { status: "idle", weather: null });
  assert.equal(dev.access, "idle");
  dev.wake();
  await tick(60 * minute);
  assert.equal(dev.reads, 2);
});

test("Try again retries a failed load without allowing a burst or overriding provider throttling", async (t) => {
  const { dev, view, source, tick } = setup(t);
  dev.status = 503;
  await settle();
  assert.equal(view().status, "unavailable");
  dev.status = 429;
  source.enable(); source.enable();
  await settle();
  assert.equal(dev.requests.length, 2);
  await tick(minute);
  source.enable();
  await settle();
  assert.equal(dev.requests.length, 2);
  dev.status = 200;
  dev.front = false; dev.wake();
  await tick(10 * minute);
  dev.front = true;
  source.enable();
  await settle();
  assert.equal(view().status, "ready");
});

test("the first click after focus can supersede a pending passive permission check", async (t) => {
  const { dev, source, view } = setup(t, "idle");
  await settle();
  dev.wake();
  dev.access = "granted";
  source.enable();
  await settle();
  assert.equal(dev.asks, 1);
  assert.equal(view().status, "ready");
});

test("opt-out after the first forecast fails stops retries even without a cached reading", async (t) => {
  const { dev, source, view, tick } = setup(t);
  dev.status = 503;
  await settle();
  assert.deepEqual(view(), { status: "unavailable", weather: null });
  source.disable();
  dev.wake();
  await tick(60 * minute);
  assert.equal(view().status, "idle");
  assert.equal(dev.requests.length, 1);
  assert.equal(dev.reads, 1);
});

test("a visibility change before the native event cannot arm a hidden retry", async (t) => {
  const { dev, view, tick } = setup(t);
  const pending = Promise.withResolvers();
  dev.fetch = () => pending.promise;
  await settle();
  dev.front = false;
  pending.resolve({ ok: false, status: 503 });
  await settle();
  await tick(12_000);
  assert.equal(view().weather, null);
  assert.equal(view().status, "idle");
  dev.front = true;
  await tick(6 * minute);
  assert.equal(dev.reads, 1);
});

test("the solar day follows the station across the international date line", () => {
  const at = Date.parse("2026-06-21T12:15Z");
  const request = weather.weatherRequest({ latitude: -13.2, longitude: -176.2 }, at);
  const data = timeline(at);
  data.sources[0].wmo_station_id = request.station.id;
  const { sunrise, zone } = weather.readWeather(data, at, request);
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "numeric" });
  assert.equal(date.format(sunrise), date.format(at));
  const across = weather.weatherRequest({ latitude: -14.3, longitude: -170.7 }, at);
  assert.equal(across.station.zone, "Pacific/Pago_Pago");
});

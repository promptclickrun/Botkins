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
const areaUrl = 'https://api.weather.gov/alerts/active?area=KS,MO';
const box = (x, y, size = 0.01) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
const local = box(-94.60, 39.10); // Contains the fix, but not the public station.
const polygon = (...coordinates) => ({ type: 'Polygon', coordinates });
const iso = ms => new Date(now + ms).toISOString();
function warning(id, event, fields = {}, geometry = polygon(local)) {
  return { geometry, properties: {
    id, event, status: 'Actual', messageType: 'Alert', severity: 'Severe', effective: iso(-minute), sent: iso(-minute),
    expires: iso(30 * minute), areaDesc: 'Test area', description: 'Official description', ...fields,
  } };
}
function warnings(t, ...features) {
  const app = setup(t);
  const { dev } = app;
  dev.location = us;
  dev.feed = { features };
  dev.fetch = async (url, options) => {
    dev.requests.push({ url, options });
    const data = url.includes('/alerts/') ? dev.feed : url.includes('/zones/') ? dev.zone?.(url) : url.includes('/points/') ? dev.point ?? point : grid(Date.now());
    return { ok: true, status: 200, json: async () => data };
  };
  return app;
}

test('quiet regional checks and quick returns reuse the station until a warning needs a local match', async t => {
  const { dev, view, tick } = warnings(t, warning('watch', 'Tornado Watch'));
  await settle();
  const forecast = view().weather;
  for (let i = 0; i < 10; i++) {
    dev.front = false; dev.wake();
    await tick(5000);
    dev.front = true; dev.wake(); await settle();
    await tick(5000);
    assert.equal(view().weather, forecast);
  }
  assert.equal(dev.reads, 1);
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 2);
  dev.feed = { features: [warning('new', 'Tornado Warning', { expires: iso(2 * minute + 1500) })] };
  await tick(20_000);
  assert.equal(dev.reads, 2);
  assert.deepEqual(view().alerts.map(a => a.id), ['new']);
  await tick(1500);
  assert.deepEqual(view().alerts, []);
  await tick(minute);
  assert.equal(dev.reads, 2, 'an expired warning needs no fix');
  assert.equal(dev.reads, dev.stops);
});

test('a different station at match time replaces the region before showing a warning', async t => {
  const { dev, tick, view } = warnings(t);
  await settle();
  dev.location = { latitude: 37.60, longitude: -122.4 };
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (!url.includes('/alerts/')) return response;
    const id = url === areaUrl ? 'old' : 'new';
    return { ...response, json: async () => ({ features: [
      warning(id, 'Flood Warning', {}, polygon(box(-122.41, 37.59, 0.02))),
    ] }) };
  };
  await tick(minute);
  assert.deepEqual(dev.requests.filter(r => r.url.includes('/alerts/')).slice(-2).map(r => r.url),
    [areaUrl, 'https://api.weather.gov/alerts/active?area=CA']);
  assert.ok(dev.requests.some(r => r.url === 'https://api.weather.gov/points/37.62,-122.366'));
  assert.deepEqual(view().alerts.map(a => a.id), ['new']);
  assert.equal(dev.reads, 2);
});

test('a scrolled-away observer keeps the forecast, suspends requests and rematches active warnings on return', async t => {
  const { dev, source, view, tick, off } = warnings(t, warning('h', 'Hurricane Warning'));
  await settle();
  const release = source.observe(() => {});
  t.after(release);
  const forecast = view().weather;
  off();
  assert.equal(view().weather, forecast);
  assert.deepEqual(view().alerts, []);
  await tick(10_000);
  const pause = source.start();
  await settle();
  assert.deepEqual(view().alerts.map(a => a.id), ['h']);
  assert.equal(dev.reads, 2);
  assert.equal(dev.requests.length, 3);
  pause();
  await tick(20 * minute);
  assert.equal(dev.reads, 2);
  assert.equal(dev.requests.length, 3);
  source.permissionChanged(false);
  assert.deepEqual(view(), weather.inactiveWeather.getSnapshot());
});

test('a quiet region is rechecked after fifteen minutes even with a longer forecast lifetime', async t => {
  const { dev, tick } = warnings(t);
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => ({ ...await fetch(url, options), headers: { get: () => iso(30 * minute) } });
  await settle();
  for (let i = 1; i < 15; i++) await tick(minute);
  assert.equal(dev.reads, 1);
  await tick(minute);
  assert.equal(dev.reads, 2);
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 16);
  assert.equal(dev.requests.filter(r => r.url.includes('/gridpoints/')).length, 1);
});

test('manual forecast refresh cannot bypass a rate-limited warning feed', async t => {
  const { dev, source, tick } = warnings(t);
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => {
    const response = await fetch(url, options);
    return url === areaUrl ? { ...response, ok: false, status: 429 } : response;
  };
  await settle();
  source.refresh(); await settle();
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 1);
  assert.equal(dev.requests.filter(r => r.url.includes('/gridpoints/')).length, 2);
  dev.location = london;
  const data = timeline();
  dev.fetch = async (url, options) => url.includes('brightsky') ? { ok: true, json: () => data } : fetch(url, options);
  source.refresh(); await settle();
  dev.location = us;
  source.refresh(); await settle();
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 1);
  await tick(5 * minute);
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 2);
});

test('manual refresh updates the forecast and warnings once without asking permission or losing the reading', async t => {
  const { dev, source, view } = warnings(t);
  await settle();
  const previous = view().weather;
  dev.feed = { features: [warning('live', 'Flood Warning')] };
  const pending = Promise.withResolvers();
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => {
    const response = await fetch(url, options);
    return url.includes('/gridpoints/') ? { ...response, json: () => pending.promise } : response;
  };
  source.refresh(); source.refresh();
  await settle();
  assert.equal(view().refreshing, true);
  assert.equal(view().weather, previous);
  assert.equal(view().status, 'ready');
  assert.deepEqual(view().alerts.map(a => a.id), ['live']);
  assert.equal(dev.reads, 2);
  assert.equal(dev.requests.length, 5);
  assert.equal(dev.asks, 0);
  pending.resolve(grid(Date.now()));
  await settle();
  assert.ok(!view().refreshing);
  assert.notEqual(view().weather, previous);
  dev.front = false; dev.wake(); source.refresh();
  await settle();
  assert.equal(dev.reads, 2);
  assert.deepEqual(view(), weather.inactiveWeather.getSnapshot());
});

test('manual refresh respects forecast throttling and revocation', async t => {
  const { dev, source, view } = setup(t);
  await settle();
  dev.status = 429;
  source.refresh(); await settle();
  assert.equal(view().status, 'stale');
  assert.equal(view().refreshLimited, true);
  assert.ok(!view().refreshing);
  source.refresh(); await settle();
  assert.equal(dev.requests.length, 2);
  source.permissionChanged(false);
  source.refresh(); await settle();
  assert.equal(dev.reads, 2);
  assert.equal(dev.asks, 0);
  assert.deepEqual(view(), weather.inactiveWeather.getSnapshot());
});

test('the station selects a border region, but only warnings covering this device appear', async t => {
  const tornado = warning('t', 'Tornado Warning', { severity: 'Extreme', instruction: 'Official instruction', headline: 'Headline' });
  const { dev, view } = warnings(t, warning('f', 'Flash Flood Warning'), tornado, tornado,
    warning('s', 'Severe Thunderstorm Warning', {}, polygon(box(-94.59, 39.12))),
    warning('h', 'Hurricane Warning', {}, { type: 'MultiPolygon', coordinates: [[box(-80, 35)], [local]] }),
    warning('hole', 'Flood Warning', {}, polygon(box(-95, 39, 1), local)));
  await settle();
  const feeds = dev.requests.filter(r => r.url.includes('/alerts/'));
  assert.deepEqual(feeds.map(r => r.url), [areaUrl]);
  assert.equal(dev.reads, 1);
  assert.deepEqual(view().alerts.map(a => a.id).sort(), ['f', 'h', 't']);
  assert.deepEqual(view().alerts[0], { id: 't', event: 'Tornado Warning', area: 'Test area', expires: now + 30 * minute,
    instruction: 'Official instruction', headline: 'Headline', description: 'Official description' });
  assert.equal(view().weather.provider, 'nws');
  assert.doesNotMatch(JSON.stringify([dev.requests, view()]), /39\.10765|94\.5923|latitude|longitude|accuracy/);
  assert.deepEqual(feeds[0].options, { ...weather.weatherRequest(us).options, signal: feeds[0].options.signal });
});

test('only current official warnings survive CAP replacements, cancellations and malformed data', async t => {
  const flood = (id, fields) => warning(id, 'Flood Warning', fields);
  const { view } = warnings(t,
    flood('old'), flood('smaller'), flood('cancelled'), flood('test', { status: 'Test' }),
    flood('replacement', { messageType: 'Update', references: [{ identifier: 'old' }], ends: iso(minute) }),
    warning('update', 'Flood Warning', { messageType: 'Update', references: [{ identifier: 'smaller' }] }, polygon(box(-80, 40))),
    warning('cancel', 'Flood Statement', { messageType: 'Cancel', references: [{ identifier: 'cancelled' }] }, null),
    flood('early', { effective: iso(minute) }), flood('ended', { ends: iso(-minute) }), flood('bad', { expires: 'unknown' }),
    flood('stale', { expires: iso(0) }), flood('not-weather', { category: 'Transport' }), flood('low', { severity: 'Minor' }),
    flood('all-clear', { response: 'AllClear' }), flood('unknown', { messageType: 'Ack' }),
    warning('watch', 'Tornado Watch'), warning('advisory', 'Flood Advisory'), null, {},
    warning('unclosed', 'Tornado Warning', {}, polygon(local.slice(0, -1))),
    warning('broken', 'Flood Warning', {}, polygon([null])),
    warning('valid', 'Hurricane Warning', { onset: iso(10 * minute) }));
  await settle();
  assert.deepEqual(view().alerts.map(a => [a.id, a.expires]), [['replacement', now + minute], ['valid', now + 30 * minute]]);
});

test('expiry removes one warning on time and a fresh fix refreshes warnings without reloading the forecast', async t => {
  const { dev, view, tick } = warnings(t, warning('short', 'Tornado Warning', { ends: iso(1500) }), warning('long', 'Flood Warning'));
  await settle();
  const forecast = view().weather;
  assert.equal(view().alerts.length, 2);
  await tick(1500);
  assert.deepEqual(view().alerts.map(a => a.id), ['long']);
  assert.equal(dev.reads, 1);
  dev.location = { ...us, longitude: -94.585 }; // Same public station, outside the polygon.
  await tick(minute - 1500);
  assert.deepEqual(view().alerts, []);
  assert.equal(dev.reads, 2);
  dev.location = us;
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['long']);
  dev.feed = { features: [] }; // Cancellation removed the entry from /active.
  await tick(minute);
  assert.deepEqual(view().alerts, []);
  assert.equal(view().weather, forecast);
  assert.equal(view().status, 'ready');
  assert.equal(dev.requests.filter(r => r.url === areaUrl).length, 4);
  assert.equal(dev.requests.length, 6);
  assert.equal(dev.asks, 0);
});

test('a slow or failed US forecast does not delay warning delivery or stop refresh during backoff', async t => {
  const { dev, view, tick } = warnings(t, warning('now', 'Tornado Warning'));
  const fetch = dev.fetch;
  dev.fetch = (url, options) => url === areaUrl ? fetch(url, options) : new Promise(() => {});
  await settle();
  assert.equal(view().status, 'loading');
  assert.deepEqual(view().alerts.map(a => a.id), ['now']);
  await tick(4001);
  await tick(10001);
  assert.equal(view().status, 'unavailable');
  dev.feed = { features: [warning('new', 'Hurricane Warning')] };
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['new']);
  assert.equal(view().status, 'unavailable');
});

test('an unavailable, stale or stalled feed cannot keep a warning or degrade the forecast', async t => {
  const { dev, view, tick } = warnings(t, warning('old', 'Tornado Warning'));
  await settle();
  const forecast = view().weather;
  assert.ok(forecast);
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => ({ ...await fetch(url, options), headers: { get: () => iso(-10 * minute) } });
  await tick(minute);
  assert.deepEqual(view().alerts, []);
  dev.fetch = fetch;
  await tick(minute);
  assert.equal(view().alerts.length, 1);
  dev.fetch = async () => { throw Error('offline'); };
  await tick(minute);
  assert.deepEqual(view().alerts, []);
  dev.fetch = (url, options) => url === areaUrl ? new Promise(() => {}) : fetch(url, options);
  await tick(12 * minute);
  assert.equal(view().status, 'ready');
  assert.notEqual(view().weather, forecast);
  assert.deepEqual(view().alerts, []);
});

test('foreground permission loss clears warnings and invalidates an in-flight refresh', async t => {
  const { dev, view, source, tick } = warnings(t, warning('active', 'Tornado Warning'));
  await settle();
  assert.equal(view().alerts.length, 1);
  dev.front = false; dev.wake();
  assert.deepEqual(view(), weather.inactiveWeather.getSnapshot());
  await tick(3 * minute);
  assert.equal(dev.reads, 1);
  dev.front = true; dev.wake(); await settle();
  assert.equal(view().alerts.length, 1);
  assert.equal(dev.reads, 2);
  const pending = Promise.withResolvers();
  dev.feed = pending.promise;
  await tick(minute);
  const last = dev.requests.at(-1);
  assert.equal(last.url, areaUrl);
  assert.equal(last.options.signal.aborted, false);
  source.permissionChanged(false);
  assert.equal(last.options.signal.aborted, true);
  pending.resolve({ features: [warning('late', 'Hurricane Warning')] });
  await tick(20 * minute);
  assert.deepEqual(view(), { status: 'idle', weather: null, alerts: [] });
  assert.equal(dev.reads, 3);
});

const zone = 'https://api.weather.gov/zones/forecast/MOZ037';
const county = 'https://api.weather.gov/zones/county/MOC095';
const shape = (url, geometry) => ({ id: url, properties: { id: url.split('/').at(-1) }, geometry });
test('zone-only warnings use actual forecast or county boundaries, never broad matches or arbitrary URLs', async t => {
  const affectedZones = ['https://other.invalid/zones/forecast/MOZ034', zone + '?point=1,2', zone, zone];
  const { dev, view, tick } = warnings(t,
    warning('h', 'Hurricane Warning', { affectedZones }, null),
    warning('s', 'Storm Surge Warning', { affectedZones }, null),
    warning('f', 'Flood Warning', { geocode: { UGC: ['MOC095', 'invalid'] } }, null),
    warning('miss', 'Tornado Warning', { affectedZones }, polygon(box(-94.59, 39.12))),
    warning('none', 'Flood Warning', {}, null),
    warning('broken', 'Flood Warning', { affectedZones }, { type: 'Point', coordinates: [] }));
  dev.zone = url => shape(url, url === zone ? polygon(local) : polygon(box(-94.59, 39.12)));
  await settle();
  const paths = () => dev.requests.filter(r => r.url.includes('/zones/')).map(r => r.url).sort();
  assert.deepEqual(paths(), [county, zone]);
  assert.deepEqual(view().alerts.map(a => a.id), ['h', 's']);
  dev.location = { latitude: 39.128, longitude: -94.589 };
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['miss', 'f']);
  assert.deepEqual(paths(), [county, zone], 'cache public shapes, never a match or the fix');
});

test('polygon warnings do not wait for zone shapes, and late zones never survive hiding', async t => {
  const { dev, view } = warnings(t, warning('h', 'Hurricane Warning', { affectedZones: [zone] }, null), warning('t', 'Tornado Warning'));
  const pending = Promise.withResolvers();
  dev.zone = () => pending.promise;
  await settle();
  assert.deepEqual(view().alerts.map(a => a.id), ['t']);
  const read = dev.requests.find(r => r.url === zone);
  assert.ok(read);
  dev.front = false; dev.wake();
  assert.ok(read.options.signal.aborted);
  pending.resolve(shape(zone, polygon(local)));
  await settle();
  assert.deepEqual(view(), weather.inactiveWeather.getSnapshot());
});

test('a public station zone can narrow a broad warning only after checking the actual fix', async t => {
  const affectedZones = Array.from({ length: 40 }, (_, i) => zone.slice(0, -3) + String(i + 1).padStart(3, '0'));
  const { dev, view, tick } = warnings(t, warning('h', 'Hurricane Warning', { affectedZones }, null));
  dev.point = { properties: { ...point.properties, forecastZone: zone } };
  dev.zone = url => shape(url, url === zone ? polygon(local) : polygon(box(-94.59, 39.12)));
  await settle();
  assert.deepEqual(view().alerts.map(a => a.id), ['h']);
  assert.deepEqual(dev.requests.filter(r => r.url.includes('/zones/')).map(r => r.url), [zone]);
  dev.location = { latitude: 39.128, longitude: -94.589 };
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['h'], 'a different zone still counts');
  assert.ok(dev.requests.filter(r => r.url.includes('/zones/')).length <= 4);
});

test('failed zone lookups give the 19th zone a turn next refresh and remain retryable', async t => {
  const UGC = Array.from({ length: 19 }, (_, i) => `MOZ${101 + i}`);
  const { dev, view, tick } = warnings(t, warning('h', 'Hurricane Warning', { geocode: { UGC } }, null));
  const attempts = [];
  dev.zone = url => {
    const id = url.slice(-6);
    attempts.push(id);
    return id === UGC[18] ? shape(url, polygon(local)) : null;
  };
  await settle();
  assert.deepEqual(attempts, UGC.slice(0, 18));
  assert.deepEqual(view().alerts, []);
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['h']);
  assert.ok(attempts.length <= 36);

  // The provider recovers for a previously failed zone as the warning area changes.
  dev.feed = { features: [warning('updated', 'Hurricane Warning', { geocode: { UGC: [UGC[0]] } }, null)] };
  dev.zone = url => shape(url, polygon(local));
  const before = dev.requests.length;
  await tick(minute);
  assert.deepEqual(dev.requests.slice(before).map(r => r.url), [areaUrl, 'https://api.weather.gov/zones/forecast/MOZ101']);
  assert.deepEqual(view().alerts.map(a => a.id), ['updated']);
});

test('failed boundaries and station hints back off independently while new zones and polygons still work', async t => {
  const { dev, view, tick } = warnings(t, warning('h', 'Hurricane Warning', { affectedZones: [zone, county] }, null));
  dev.point = { properties: { ...point.properties, forecastZone: zone } };
  const good = zone.slice(0, -3) + '038';
  dev.zone = url => url === good ? shape(url, polygon(local)) : null;
  await settle();
  const attempts = url => dev.requests.filter(r => r.url === url).length;
  dev.feed.features.push(warning('new', 'Flood Warning', { affectedZones: [good] }, null), warning('t', 'Tornado Warning'));
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['t', 'new']);
  assert.deepEqual([attempts(zone), attempts(county), attempts(good)], [1, 1, 1]);
  dev.feed.features.splice(1);
  for (let i = 2; i < 6; i++) await tick(minute);
  assert.deepEqual([attempts(zone), attempts(county)], [2, 2]);
  dev.zone = url => shape(url, polygon(local));
  await tick(minute);
  assert.deepEqual(view().alerts.map(a => a.id), ['h']);
  assert.equal(attempts(zone), 3);
});

test('quick foreground return rematches fresh regional data without leaking a previous location or repeating HTTP', async t => {
  const { dev, view } = warnings(t, warning('t', 'Tornado Warning'));
  await settle();
  const count = dev.requests.length;
  for (const [longitude, expected] of [[us.longitude, 1], [-94.585, 0]]) {
    dev.front = false; dev.wake();
    assert.deepEqual(view().alerts, []);
    dev.location = { ...us, longitude };
    dev.front = true; dev.wake(); await settle();
    assert.equal(view().alerts.length, expected);
    assert.equal(dev.requests.length, count);
  }
});

test('zone throttling stops subsequent batches without suspending polygon updates', async t => {
  const affectedZones = Array.from({ length: 12 }, (_, i) => zone.slice(0, -2) + (10 + i));
  const { dev, view, tick } = warnings(t, warning('h', 'Hurricane Warning', { affectedZones }, null), warning('t', 'Tornado Warning'));
  const fetch = dev.fetch;
  let requests = 0;
  dev.fetch = async (url, options) => {
    if (url.includes('/zones/')) { requests++; return { ok: false, status: 429 }; }
    return fetch(url, options);
  };
  await settle();
  assert.deepEqual(view().alerts.map(a => a.id), ['t']);
  assert.ok(requests > 0 && requests <= 3);
  dev.feed = { features: [] };
  await tick(minute);
  assert.deepEqual(view().alerts, []);
});

test('revocation after the area feed prevents all subsequent zone requests', async t => {
  const { dev, view } = warnings(t, warning('h', 'Hurricane Warning', { affectedZones: [zone] }, null));
  await settle();
  const fetch = dev.fetch;
  dev.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (url === areaUrl) dev.access = 'denied';
    return response;
  };
  dev.requests.length = 0;
  t.mock.timers.tick(minute);
  await settle();
  assert.deepEqual(dev.requests.map(r => r.url), [areaUrl]);
  assert.equal(view().status, 'denied');
  assert.deepEqual(view().alerts, []);
});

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
    if (url === areaUrl) return { ok: true, json: async () => ({ features: [] }) };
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
    if (url === areaUrl) return { ok: true, json: async () => ({ features: [] }) };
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
  assert.deepEqual(view(), {status: 'denied', weather: null, alerts: []});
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
  assert.deepEqual(view(), { status: "denied", weather: null, alerts: [] });
  dev.access = "granted";
  dev.wake();
  await settle();
  assert.equal(view().status, "ready");
  dev.access = "denied";
  dev.wake();
  await settle();
  assert.deepEqual(view(), { status: "denied", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "idle", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "unavailable", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "idle", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "denied", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "denied", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "idle", weather: null, alerts: [] });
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
  assert.deepEqual(view(), { status: "unavailable", weather: null, alerts: [] });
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

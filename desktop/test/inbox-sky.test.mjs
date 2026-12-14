import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: [new URL('../src/shared/inboxSky.ts', import.meta.url).pathname],
  write: false, bundle: true, format: 'esm', platform: 'node' });
const { inboxSky, inboxForecast, inboxHeader } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);

const noon = Date.parse('2026-12-12T12:00:00Z');
const hours = 3600000;
const clear = { code: 0, cloudPct: 0, windKmh: 0, gustKmh: 0, windDegrees: 0, precipMm: 0,
  sunrise: noon - 4 * hours, sunset: noon + 4 * hours, zone: 'UTC' };
const sky = (deltaHours, data = clear) => inboxSky(noon + hours * deltaHours, 'UTC', data).frame;

test('current-hour rain uses the interval average, never the probability or full accumulation', async () => {
  const { gridFor, nwsForecast } = await import('../src/shared/nwsForecast.ts');
  const field = (unit, value) => ({ uom: `wmoUnit:${unit}`, values: [{ validTime: '2026-12-12T12:00Z/P1D', value }] });
  const properties = { gridId: 'EAX', gridX: 43, gridY: 52, timeZone: 'UTC', temperature: field('degC', 16),
    windSpeed: field('km_h-1', 5), windDirection: field('degree_(angle)', 90), skyCover: field('percent', 90),
    weather: field('', [{ weather: 'rain', intensity: 'light' }]), probabilityOfPrecipitation: field('percent', 100),
    quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [{ validTime: '2026-12-12T10:00Z/PT6H', value: 18 }] } };
  const reading = () => nwsForecast({ properties }, noon, gridFor({ properties }));
  assert.equal(reading().precipMm, 3);
  assert.equal(sky(0, reading()).rain, 0.5);
  properties.weather = field('', []);
  assert.equal(sky(0, reading()).rain, 0);
});

test('a warning can change the scenery without a fresh forecast and never changes the forecast label', () => {
  for (const [event, hazard] of [['Hurricane Warning', 'hurricane'], ['Flash Flood Warning', 'flood'], ['Tornado Warning', 'tornado']]) {
    const view = inboxHeader(noon, 'UTC', '', null, 'unavailable', [{ event, expires: noon + hours }]);
    assert.equal(view.frame.hazard, hazard);
    assert.equal(view.description, 'Weather unavailable');
  }
});

test('the selected IANA clock determines greeting, date, daylight and horizon even when travelling', () => {
  assert.equal(inboxSky(noon, 'America/Chicago', clear).greeting, 'Good morning');
  assert.equal(inboxSky(noon, 'Asia/Tokyo', clear).frame.daylight, 0);
  assert.equal(inboxSky(noon, 'Pacific/Kiritimati', clear).date, inboxSky(noon + 24 * hours, 'UTC').date);
  assert.equal(inboxSky(noon, 'America/Chicago', clear).frame.daylight, 0.5);
  assert.ok(inboxSky(noon, 'invalid/zone').zone);
  assert.equal(sky(-4).sunY, 1);
  assert.equal(sky(4).daylight, 0.5);
  assert.ok(sky(0).sunY < sky(-1).sunY);
  assert.ok(sky(-1).sunX < sky(0).sunX && sky(0).sunX < sky(1).sunX);
  assert.ok(sky(-5.5).stars > sky(-4).stars && sky(6).stars > sky(4).stars);
});

test('no midnight seam or appearance switch, including a 23-hour and 25-hour day', () => {
  for (const [zone, time] of [['UTC', '2026-12-13T00:00Z'], ['America/Chicago','2026-03-08T08:00Z'], ['America/Chicago','2026-11-01T07:00Z']]) {
    const at = Date.parse(time);
    const a = inboxSky(at - 1000, zone).frame, b = inboxSky(at, zone).frame;
    assert.deepEqual(a.sky, b.sky);
    assert.equal(a.daylight, 0);
    assert.equal(a.stars, b.stars);
    assert.ok(a.sunY > 1 && b.sunY > 1);
  }
});

test('the coast progresses between keyframes, smoothly through every stop', () => {
  const seen = new Set();
  let prev;
  for (let i = -360; i <= 360; i += 2) {
    const f = sky(i / 60);
    const rgb = f.sky.flatMap(c => c.slice(1).match(/../g).map(x => parseInt(x, 16)));
    if (prev) for (const [j, channel] of rgb.entries()) assert.ok(Math.abs(channel - prev[j]) <= 12);
    seen.add(f.sky.join());
    prev = rgb;
  }
  assert.ok(seen.size > 250);
});

test('unknown and stale solar times degrade to the local clock without manufactured weather', () => {
  const none = inboxSky(noon, 'UTC');
  assert.equal(none.conditions, '');
  for (const k of ['rain','storm','hail','wind','fog','snow']) assert.equal(none.frame[k], 0);
  for (const invalid of [null, NaN, noon - hours * 28, noon + hours * 8]) {
    assert.equal(sky(-5, { ...clear, sunrise: invalid }).daylight, 1);
  }
  assert.equal(sky(-5).daylight, 0);
  assert.equal(inboxSky(noon - 10 * hours, 'UTC', clear).conditions, 'Clear');
});

test('current weather drives the layers separately; gusts affect particle movement even without rain', () => {
  const frame = (code, extra = {}) => sky(0, { ...clear, code, ...extra });
  assert.ok(frame(65).rain > frame(61).rain && frame(61).rain > 0);
  assert.ok(frame(99).hail > 0 && frame(99).storm > 0 && frame(99).rain > 0);
  assert.ok(frame(95).storm > 0 && frame(95).hail === 0);
  assert.ok(frame(75).snow > 0 && frame(75).rain === 0);
  assert.ok(frame(48).fog > 0 && frame(48).rain === 0);
  assert.equal(frame(3).cloud, 1);
  assert.equal(frame(2, { precipChance: 99 }).rain, 0);
  assert.equal(frame(0, { gustKmh: 200 }).wind, 1);
  assert.equal(frame(0, { windDegrees: -90 }).direction, 270);
  assert.notDeepEqual(frame(99).sky, frame(0).sky);
});

test('temperatures follow the display locale, including negative zero and missing forecasts', () => {
  const winter = { tempC: -0.1, highC: 5, lowC: -5, precipChance: null };
  assert.equal(inboxForecast(winter, 'en-CA').temperature, '0°C');
  assert.equal(inboxForecast(winter, 'en-US').temperature, '32°F');
  assert.equal(inboxForecast(winter, 'en-GB').chance, '');
  assert.match(inboxForecast({ ...winter, precipChance: 80 }, 'en-GB').chance, /80%/);
});

test('denied, revoked and stale readings do not paint old conditions as current', () => {
  const weather = { ...clear, code: 99, tempC: 4, highC: 6, lowC: 0, observedAt: noon, precipChance: 80 };
  const show = state => inboxHeader(noon, 'UTC', 'Jules Fox', weather, state);
  assert.equal(show('ready').frame.hail, 1);
  assert.equal(show('ready').title, 'Good afternoon, Jules');
  assert.match(show('ready').details, /80%/);
  assert.equal(show('stale').frame.storm, 0);
  assert.match(show('stale').description, /Last known/);
  assert.doesNotMatch(show('stale').details, /80%/);
  assert.equal(show('denied').description, 'Location off');
  assert.equal(show('denied').frame.hail, 0);
  assert.equal(inboxHeader(noon, 'UTC', 'person@example.com', null, 'idle').title, 'Good afternoon');
});

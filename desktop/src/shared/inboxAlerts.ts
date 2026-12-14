import { HOUR, within } from './weatherHours.ts';

export type InboxAlert = {
  id: string; event: string; area: string; expires: number; description: string;
  instruction?: string; headline?: string;
};

type Fix = { latitude: number; longitude: number };
type Geometry = { type?: string; coordinates?: unknown };
type Feature = { geometry?: Geometry | null; properties?: Record<string, unknown> };
const origin = 'https://api.weather.gov';

// Census cb_2024_us_state_5m.shp bounds rounded out to tenths (S, N, W, E).
// Only for selecting feeds. The nearest public station can be across a state line,
// and its forecast grid is neither a warning polygon nor the device's location.
const bounds: Record<string, number[]> = {
  AK: [51.2,71.4,-180,180], AL: [30.2,35.1,-88.5,-84.8], AR: [33,36.5,-94.7,-89.6], AS: [-14.6,-11,-171.1,-168.1],
  AZ: [31.3,37.1,-114.9,-109], CA: [32.5,42.1,-124.5,-114.1], CO: [36.9,41.1,-109.1,-102], CT: [40.9,42.1,-73.8,-71.7],
  DC: [38.7,39,-77.2,-76.9], DE: [38.4,39.9,-75.8,-75], FL: [24.5,31.1,-87.7,-80], GA: [30.3,35.1,-85.7,-80.8],
  GU: [13.2,13.7,144.6,145], HI: [18.9,22.3,-160.3,-154.8], IA: [40.3,43.6,-96.7,-90.1], ID: [41.9,49.1,-117.3,-111],
  IL: [36.9,42.6,-91.6,-87.4], IN: [37.7,41.8,-88.1,-84.7], KS: [36.9,40.1,-102.1,-94.5], KY: [36.4,39.2,-89.6,-81.9],
  LA: [28.9,33.1,-94.1,-88.8], MA: [41.2,42.9,-73.6,-69.9], MD: [37.9,39.8,-79.5,-75], ME: [43,47.5,-71.1,-66.9],
  MI: [41.6,48.2,-90.5,-82.4], MN: [43.4,49.4,-97.3,-89.4], MO: [35.9,40.7,-95.8,-89], MP: [14.1,20.6,144.8,146.1],
  MS: [30.1,35,-91.7,-88], MT: [44.3,49.1,-116.1,-104], NC: [33.8,36.6,-84.4,-75.4], ND: [45.9,49.1,-104.1,-96.5],
  NE: [39.9,43.1,-104.1,-95.3], NH: [42.6,45.4,-72.6,-70.7], NJ: [38.9,41.4,-75.6,-73.8], NM: [31.3,37.1,-109.1,-103],
  NV: [35,42.1,-120.1,-114], NY: [40.4,45.1,-79.8,-71.8], OH: [38.4,42,-84.9,-80.5], OK: [33.6,37.1,-103.1,-94.4],
  OR: [41.9,46.3,-124.6,-116.4], PA: [39.7,42.3,-80.6,-74.6], PR: [17.8,18.6,-68,-65.2], RI: [41.1,42.1,-71.9,-71.1],
  SC: [32,35.3,-83.4,-78.5], SD: [42.4,46,-104.1,-96.4], TN: [34.9,36.7,-90.4,-81.6], TX: [25.8,36.6,-106.7,-93.5],
  UT: [36.9,42.1,-114.1,-109], VA: [36.5,39.5,-83.7,-75.2], VI: [17.6,18.5,-65.1,-64.5], VT: [42.7,45.1,-73.5,-71.4],
  WA: [45.5,49.1,-124.8,-116.9], WI: [42.4,47.1,-92.9,-86.8], WV: [37.2,40.7,-82.7,-77.7], WY: [40.9,45.1,-111.1,-104],
};

export function alertAreas({ lat, lon }: { lat: number; lon: number }) {
  const dy = 0.73; // Covers the full 80 km search radius in usStation.
  const dx = dy / Math.cos(lat * Math.PI / 180);
  return Object.keys(bounds).filter(code => {
    const [south, north, west, east] = bounds[code];
    return lat >= south - dy && lat <= north + dy && lon >= west - dx && lon <= east + dx;
  });
}

// GeoJSON uses longitude first. Include an edge, exclude holes, and reject
// malformed rings rather than treating a broken warning as area-wide.
function inRing(ring: unknown, { longitude: x, latitude: y }: Fix) {
  if (!Array.isArray(ring) || ring.length < 4 || !ring.every(p => Array.isArray(p) &&
      within(p[0], -180, 180) && within(p[1], -90, 90))) return null;
  let [a, b] = ring[0];
  const last = ring[ring.length - 1];
  if (a !== last[0] || b !== last[1]) return null;
  let inside = false;
  for (let i = 1; i < ring.length; i++) {
    const [c, d] = ring[i];
    const cross = (x - a) * (d - b) - (y - b) * (c - a);
    if (cross === 0 && (x - a) * (x - c) <= 0 && (y - b) * (y - d) <= 0) return true;
    if ((b > y) !== (d > y) && (cross < 0) === (d > b)) inside = !inside;
    a = c; b = d;
  }
  return inside;
}

function covers(shape: Geometry | null | undefined, fix: Fix) {
  const rings = shape?.coordinates;
  if (!Array.isArray(rings)) return false;
  const polygon = (p: unknown) => Array.isArray(p) && p.length > 0 && p.every((r, i) => inRing(r, fix) === (i === 0));
  return shape?.type === 'Polygon' ? polygon(rings) : shape?.type === 'MultiPolygon' && rings.some(polygon);
}

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function warnings(features: Feature[], now: number) {
  const replaced = new Set<string>();
  const results = new Map<string, { alert: InboxAlert; feature: Feature; priority: number }>();
  for (const feature of features) {
    const p = feature?.properties;
    if (!p || p.status !== 'Actual' || (p.category != null && p.category !== 'Met')) continue;
    // CAP effective is when the warning applies. Onset can be much later, e.g. landfall.
    if (!(Date.parse(text(p.effective ?? p.sent)) <= now) || (p.sent != null && !(Date.parse(text(p.sent)) <= now))) continue;
    // A cancellation or a smaller replacement can lack geometry at this location.
    if (p.messageType === 'Cancel' || p.messageType === 'Update') {
      if (Array.isArray(p.references)) for (const ref of p.references) replaced.add(text(ref?.identifier));
      if (p.messageType === 'Cancel') { replaced.add(text(p.id)); continue; }
    } else if (p.messageType !== 'Alert') continue;
    const id = text(p.id), event = text(p.event), area = text(p.areaDesc), description = text(p.description);
    const expires = Math.min(Date.parse(text(p.expires)), p.ends == null ? Infinity : Date.parse(text(p.ends)));
    if (!id || !event.endsWith(' Warning') || !(expires > now) || p.response === 'AllClear' ||
        (p.severity !== 'Severe' && p.severity !== 'Extreme')) continue;
    const alert: InboxAlert = { id, event, area, expires, description };
    if (text(p.instruction)) alert.instruction = text(p.instruction);
    if (text(p.headline)) alert.headline = text(p.headline);
    const priority = event === 'Tornado Warning' ? 0 : p.severity === 'Extreme' ? 1 : 2;
    results.set(id, { alert, feature, priority });
  }
  for (const id of replaced) results.delete(id);
  return [...results.values()].sort((a, b) => a.priority - b.priority || a.alert.expires - b.alert.expires);
}

// Never follow a response URL. NWS identifies counties with C and forecast zones with Z.
function zoneUrl(id: string) {
  return `${origin}/zones/${id[2] === 'C' ? 'county' : 'forecast'}/${id}`;
}

function zoneIds(areas: string[], zones: unknown, codes?: unknown) {
  const ids = new Set<string>();
  const valid = (id: string) => /^[A-Z]{2}[CZ]\d{3}$/.test(id) && areas.includes(id.slice(0, 2));
  if (Array.isArray(zones)) for (const url of zones) {
    const id = text(url).slice(-6);
    if (valid(id) && url === zoneUrl(id)) ids.add(id);
  }
  if ((!Array.isArray(zones) || !zones.length) && Array.isArray(codes)) {
    for (const code of codes) if (typeof code === 'string' && valid(code)) ids.add(code);
  }
  return [...ids];
}

type Load = (url: string) => Promise<unknown>;
type Report = (alerts: InboxAlert[]) => Promise<void>;

export function createWarningReader() {
  // Cache public data, never matches. Only live candidates need a fix on return.
  const shapes = new Map<string, { geometry: Geometry; until: number }>();
  const failures = new Map<string, { delay: number; until: number }>();
  const retryable = (id: string) => (failures.get(id)?.until ?? 0) <= Date.now();
  let zoneQueue: string[] = [];
  let feed: { region: string; candidates: ReturnType<typeof warnings> } | undefined;
  const hasCandidates = () => feed?.candidates.some(c => c.alert.expires > Date.now()) ?? false;
  async function refresh(areas: string[], load: Load, signal: AbortSignal) {
    feed = undefined;
    if (!areas.length) return;
    const region = areas.join(',');
    const data = await load(`${origin}/alerts/active?area=${region}`) as { features?: Feature[] } | null;
    if (!signal.aborted && Array.isArray(data?.features)) feed = { region, candidates: warnings(data.features, Date.now()) };
  }
  async function match(areas: string[], fix: Fix, load: Load | null, report: Report, hints: () => unknown[], signal: AbortSignal) {
    if (feed?.region !== areas.join(',')) return report([]);
    const { candidates } = feed;
    const matches = new Set<InboxAlert>();
    const waiting = new Map<string, InboxAlert[]>();
    for (const { alert, feature } of candidates) {
      if (alert.expires <= Date.now()) continue;
      if (feature.geometry != null) {
        // A storm polygon takes precedence over any broader list of counties.
        if (covers(feature.geometry, fix)) matches.add(alert);
        continue;
      }
      const p = feature.properties;
      const codes = (p?.geocode as { UGC?: unknown })?.UGC;
      for (const id of zoneIds(areas, p?.affectedZones, codes)) {
        const shape = shapes.get(id);
        if (shape && shape.until > Date.now()) {
          if (covers(shape.geometry, fix)) matches.add(alert);
        } else {
          if (!waiting.has(id)) waiting.set(id, []);
          waiting.get(id)!.push(alert);
        }
      }
    }
    const publish = () => report(candidates.map(c => c.alert).filter(a => matches.has(a)));
    await publish(); // Never delay a polygon warning while fetching zone boundaries.
    if (!load || !waiting.size) return;
    // NWS bulk zone results can have null geometry even with include_geometry=true.
    // Check the public station's zone first if known. It can rule out distant
    // zones of the same type only when its polygon actually contains the fix.
    const confirmed = new Set<string>();
    const check = async (ids: string[]) => {
      const before = matches.size;
      await Promise.all(ids.map(async id => {
        const alerts = waiting.get(id) ?? [];
        waiting.delete(id);
        let shape = shapes.get(id);
        if (!shape || shape.until <= Date.now()) {
          const zone = await load(zoneUrl(id)) as Feature | null | undefined;
          if (signal.aborted || zone === undefined) return;
          if (zone?.properties?.id !== id || !zone.geometry) {
            // Independent retries leave room for new boundaries even during an outage.
            const delay = Math.min(15 * 60_000, (failures.get(id)?.delay ?? 60_000) * 2);
            if (failures.size >= 256) failures.delete(failures.keys().next().value!);
            failures.set(id, { delay, until: Date.now() + delay });
            return;
          }
          failures.delete(id);
          if (shapes.size >= 256) shapes.delete(shapes.keys().next().value!);
          shape = { geometry: zone.geometry, until: Date.now() + 24 * HOUR };
          shapes.set(id, shape);
        }
        if (!covers(shape.geometry, fix)) return;
        confirmed.add(id[2]);
        for (const alert of alerts) matches.add(alert);
      }));
      if (matches.size > before) await publish();
    };
    const needed = (id: string) => !confirmed.has(id[2]) && waiting.get(id)!.some(a => !matches.has(a));
    const types = new Set([...waiting.keys()].filter(needed).map(id => id[2]));
    await check(zoneIds(areas, hints()).filter(id => types.has(id[2]) && retryable(id)));
    // Keep unresolved public IDs in rotation even when the first batch never returns a shape.
    const eligible = new Set([...waiting.keys()].filter(id => needed(id) && retryable(id)));
    zoneQueue = zoneQueue.filter(id => eligible.delete(id));
    zoneQueue.push(...eligible);
    const pending = zoneQueue.splice(0, 18);
    zoneQueue.push(...pending);
    for (let i = 0; i < pending.length; i += 3) {
      await check(pending.slice(i, i + 3).filter(needed));
    }
  }
  return { refresh, hasCandidates, match };
}

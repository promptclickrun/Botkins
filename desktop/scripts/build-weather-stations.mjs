// Regenerate with `node scripts/build-weather-stations.mjs /path/to/tz.js` from desktop/.
// The argument is @photostructure/tz-lookup 11.8.0 (CC0), used only at generation time.
// A static list lets each app choose a station without sending user coordinates anywhere.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { default: zoneAt } = await import(pathToFileURL(process.argv[2]).href);
const source = "https://www.dwd.de/DE/leistungen/met_verfahren_mosmix/mosmix_stationskatalog.cfg?view=nasPublication&nn=495490";
const response = await fetch(source, { signal: AbortSignal.timeout(20_000) });
if (!response.ok) throw Error("Could not read DWD MOSMIX station index");

// The catalog uses signed degrees.minutes, not decimal degrees. Keep integer arcminutes.
function minutes(text) {
  const [degrees, minutes] = text.split(".").map(Number);
  return degrees * 60 + (text.startsWith("-") ? -minutes : minutes);
}

const rows = (await response.text()).trim().split(/\r?\n/).slice(2);
const groups = new Map();
const ids = new Set();
for (const row of rows) {
  const id = row.slice(0, 5).trim();
  const [lat, lon] = row.trim().split(/\s+/).slice(-3, -1).map(minutes);
  if (!/^[A-Z0-9]{4,5}$/.test(id) || ids.has(id) || !(Math.abs(lat) <= 5400 && Math.abs(lon) <= 10800)) throw Error("Invalid MOSMIX row");
  ids.add(id);
  // The compressed lookup puts Pago Pago airport on the Samoan side of the date line.
  const zone = id === "91765" ? "Pacific/Pago_Pago" : zoneAt(lat / 60, lon / 60);
  if (!groups.has(zone)) groups.set(zone, []);
  groups.get(zone).push(`${id} ${lat} ${lon}`);
}
if (ids.size < 5000) throw Error("Incomplete station catalog");
const lines = [];
for (const [zone, stations] of groups) {
  for (let i = 0; i < stations.length; i += 10) lines.push([zone, ...stations.slice(i, i + 10)].join(" "));
}
const index = {
  source, credit: "Source: Deutscher Wetterdienst. MOSMIX station IDs and arcminutes grouped by estimated time zone.",
  license: "https://creativecommons.org/licenses/by/4.0/", generator: "desktop/scripts/build-weather-stations.mjs", lines,
};
writeFileSync(new URL("../src/shared/inboxWeatherStations.json", import.meta.url), JSON.stringify(index, null, 2) + "\n");

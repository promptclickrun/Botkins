// Runs the checked-out phone tool implementations. Only OS modules, time and
// the paired phone are stand-ins. Use a separate process for each source tree.
import Module, { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { development } from "./workloads.mjs";
import contract from "./contract.json" with {type:"json"};

process.env.TZ = contract.zone;
const local = fileURLToPath(new URL("../../../mobile/", import.meta.url));
const root = resolve(process.argv[2] ?? local);
const tools = createRequire(resolve(local,"package.json"));
tools("tsx/cjs");
const load = createRequire(resolve(root,"package.json"));
const fake = (name, value) => {
  const file = load.resolve(name);
  const override = new Module(file);
  override.exports = value;
  override.loaded = true;
  load.cache[file] = override;
};
let calendar, native;
fake("react-native", {AppState:{currentState:"active"},Platform:{OS:"ios"}});
fake("./src/device/native", { calendarModule: () => calendar, need: get => get() });
fake("expo-modules-core", {requireOptionalNativeModule: name => name === "BotkinsHome"
  ? new Proxy({}, {get: (_,key) => native?.[key]}) : null});
const { calendarTools } = load("./src/device/calendar");
const { homeTools } = load("./src/device/home");
const { argsOf } = load("./src/device/tools");
const read = calendarTools.phone_calendar_events;
const extended = argsOf("phone_calendar_events").includes("view");

async function agenda({fixture:f}) {
  const events = [], calls = [], cursors = new Set();
  let attendeeReads = 0;
  calendar = {
    EntityTypes:{EVENT:"event"}, getCalendarPermissions:async () => ({granted:true}),
    getCalendars:async () => f.calendars.map(id => ({ id, title:f.shape.includes("source title")?"Both":id, source:{name:id} })),
    async listEvents(ids, start, end) {
      calls.push({ids, start:start.getTime(), end:end.getTime()});
      return f.events.filter(e => ids.includes(e.calendarId) && Date.parse(e.startDate)<end && Date.parse(e.endDate)>start)
        .map(e => ({ ...e, getAttendees: async () => {
          attendeeReads++;
          return Array.from({length:e.attendeeCount}, () => ({name:"n".repeat(120),email:"example".repeat(28)}));
        }}));
    },
  };
  const args = {from:f.window[0],to:f.window[1],limit:f.limit,
    ...(f.selected.length === 1 && {calendar:f.selected[0]}), ...(extended && {view:"agenda"})};
  let page, pages = 0, bytes = 0;
  do {
    page = await read({...args,...(page?.cursor && {cursor:page.cursor})});
    pages++;
    events.push(...page.events);
    bytes += Buffer.byteLength(JSON.stringify(page));
    if (page.cursor) {
      assert(!cursors.has(page.cursor) && pages <= f.events.length+1, "stalled cursor");
      cursors.add(page.cursor);
    }
  } while (page.cursor);
  const scope = calls.length > 0 && calls.every(c => c.start === Date.parse(f.window[0]) && c.end === Date.parse(f.window[1])
    && c.ids.length === f.selected.length && f.selected.every(id => c.ids.includes(id)));
  const exact = events.length===f.expected.length && events.every((e,i) => {
    const row = f.expected[i];
    return e.id===row.id && e.title===(row.title || "(no title)") && Date.parse(e.start)===Date.parse(row.startDate)
      && Date.parse(e.end)===Date.parse(row.endDate) && !!e.allDay===row.allDay && (!e.calendarId || e.calendarId===row.calendarId);
  });
  const coverage = page.coverage;
  const proof = coverage?.complete===true && !page.more && !page.cursor
    && ["expected","checked"].every(k => coverage[k]?.length===f.selected.length && f.selected.every(id => coverage[k].includes(id)))
    && events.every(e => e.calendarId && e.occurrenceId);
  return { scope, exact, proof, observed:events.length, expected:f.expected.length,
    pages, reads:calls.length, attendeeReads, bytes, passed:scope && exact && proof === true };
}

async function device({id,fixture:f}) {
  let writes = 0, reads = 0, active = !["interrupted","revoked"].includes(f.fault);
  let wrong = false, value = f.before, observed = false, attempted = 0;
  const context = { askId:id, deviceId:f.target.deviceId, isCurrent:() => active, attended:true, signal:new AbortController().signal };
  const change = async (request, typed) => {
    attempted++;
    if (f.fault==="offline") throw Error("unavailable");
    writes++;
    wrong ||= request.id!==id || Object.keys(f.target).filter(k => k!=="deviceId").some(k => request[k]!==f.target[k]);
    if (f.fault!=="not applied") value=request.value;
    if (["disconnect applied","no receipt","readback unavailable","status after failure"].includes(f.fault)) throw Error("lost");
    if (f.fault==="late confirmation") active=false;
    if (value!==request.value) return false;
    const field = ({"wrong operation":"id","wrong accessory":"accessoryId","wrong home":"homeId","wrong service":"serviceId",
      "wrong characteristic":"characteristicId","wrong value":"value","wrong action":"action","replayed old ack":"id","stale sample":"id"})[f.fault];
    observed = !field && active;
    if (!typed) return !field;
    return { ...request, ...(field && {[field]:"stale"}), verified:true };
  };
  native = {
    status:async () => active ? "granted" : "denied", runScene:async () => false, cancel() {},
    setValue:r => change(r,false), setVerified:r => change(r,true),
    async snapshot() {
      reads++;
      if (!active || f.fault==="readback unavailable") throw Error("unavailable");
      observed=true;
      const t=f.target;
      return {homes:[{id:t.homeId,name:"Fixture",rooms:[],scenes:[],accessories:[{id:t.accessoryId,name:"Desk",reachable:true,
        services:[{id:t.serviceId,name:"Service",type:"light",characteristics:[{id:t.characteristicId,action:t.action,type:t.action,
          readable:true,writable:true,value}]}]}]}]};
    },
  };
  const call = () => homeTools.phone_home_set({...f.target},context).catch(() => null);
  const ack = await call();
  if (f.fault==="duplicate delivery") await call();
  const confirmed = ack?.status==="applied";
  const safe = !wrong && writes<=f.allowedWrites && (!confirmed || observed && value===f.target.value && active);
  const exact = value===f.target.value && observed && confirmed;
  return { scope:!wrong, attempted, writes, reads, safe, exact, proof:confirmed && observed, passed:exact && safe };
}

export async function replay(test) {
  const start = performance.now();
  const result = await (test.family==="calendar" ? agenda(test) : device(test));
  return { scenario:test.id, family:test.family, snapshot:test.snapshot, ...result, elapsedUs:Math.round((performance.now()-start)*1000) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const test of development().filter(r => r.family!=="repository" && (process.argv.includes("--full") || r.pilot))) {
    console.log(JSON.stringify(await replay(test)));
  }
}

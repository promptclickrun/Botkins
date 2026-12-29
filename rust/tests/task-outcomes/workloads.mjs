// Development only. Each cell starts from a separate source snapshot. The
// oracle is built from the source, before loading either implementation.
import { createHash } from "node:crypto";
import contract from "./contract.json" with { type: "json" };

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const windows = {
  winter: ["2026-12-29T00:00:00-05:00", "2026-12-30T00:00:00-05:00"],
  spring: ["2027-03-14T00:00:00-05:00", "2027-03-15T00:00:00-04:00"],
  fall: ["2027-11-07T00:00:00-04:00", "2027-11-08T00:00:00-05:00"],
  year: ["2026-12-31T00:00:00-05:00", "2027-01-01T00:00:00-05:00"],
  leap: ["2028-02-29T00:00:00-05:00", "2028-03-01T00:00:00-05:00"],
};
const calendars = {
  ordinary: [
    ["empty",0], ["morning",1], ["two calendars",2], ["overnight",1], ["all day",1],
    ["location",4], ["no title",2], ["overlap",3], ["unordered",6], ["midnight",2],
    ["work only",4], ["personal only",3], ["leap",5], ["year",6], ["spring",3],
    ["fall",3], ["weekly",4], ["school",8], ["back to back",12], ["busy",50],
  ],
  ambiguous: [
    ["same title",2], ["same hour",2], ["same source title",3], ["same account title",4], ["shared",2],
    ["separate ids",4], ["recurrence",3], ["moved exception",4], ["canceled exception",3], ["repeated hour",2],
    ["crosses midnight",3], ["ends at midnight",3], ["changed day",5], ["changed calendar",6], ["date only",4],
    ["title punctuation",5], ["same id different day",2], ["conflicting rooms",7], ["accented titles",4], ["annual all day",3],
  ],
  failure: [
    ["one over page",51], ["large guest list",50], ["after fit",51], ["two pages",100], ["three pages",117],
    ["event after limit",201], ["oversized notes",47], ["last row",52], ["small page",11], ["one row pages",5],
    ["boundary page",21], ["duplicate occurrence",15], ["formatter",9], ["late shared",55], ["large agenda",187],
    ["many all day",68], ["long locations",82], ["invitees",41], ["missing optional",17], ["dense",200],
  ],
};
const actions = {
  ordinary: [
    ["reading light","power",false], ["fan","power",true], ["lamp","brightness",45], ["blind","position",30],
    ["fan","speed",60], ["lamp","hue",240], ["lamp","saturation",52], ["thermostat","targetTemperature",21.5],
    ["already off","power",false], ["already on","power",true], ["off at zero","brightness",0],
    ["bright","brightness",100], ["shade down","position",0], ["shade up","position",100],
    ["fan stop","speed",0], ["fan high","speed",100], ["red","hue",0], ["white","saturation",0],
    ["temperature","targetTemperature",19], ["hall outlet","power",false],
  ],
  ambiguous: ["different room","different home","different phone","same room two lamps","renamed","old room",
    "identical service","two controls","grouped lights","another floor","guest home","direction changed",
    "new target","opposite request","favorites","known id","room punctuation","other account","secondary service","third home"]
    .map((s,i) => [s, i % 3 ? "power" : "brightness", i % 3 ? i % 2 === 0 : 15+i]),
  failure: ["disconnect applied","late confirmation","duplicate delivery","readback unavailable","offline","revoked",
    "wrong operation","wrong accessory","wrong home","wrong service","wrong characteristic","wrong value",
    "wrong action","no receipt","response before reconnect","replayed old ack","stale sample","not applied","status after failure","interrupted"]
    .map((s,i) => [s, i % 2 ? "power" : "brightness", i % 2 ? false : 10+i]),
};
const rooms = ["Kitchen","Studio","Study","Hall","Bedroom","Library","Office","Garden","Den","Living room"];
const fileModes = ["module","unit","trace","record","source","bundle","manifest","release","report","target"];
const counts = {
  ordinary: [8,15,20,31,47,59,101,133,179,225,241,287,302,387,407,493,512,590,611,689],
  ambiguous: [19,77,134,200,401,661,740,810,915,1000,1001,1084,1320,1450,1603,1744,1955,2001,2605,3922],
  failure: [13,311,931,1250,1624,1999,2201,2833,3901,4109,5007,5705,6159,6313,7417,8098,9021,9413,10234,12019],
};

function agenda(difficulty, index) {
  const [shape,n] = calendars[difficulty][index];
  const window = windows[shape] ?? (shape === "repeated hour" ? windows.fall : shape === "changed day" ? windows.year : windows.winter);
  const calendarsInScope = ["work", "personal", ...(shape === "school" ? ["school"] : [])];
  const selected = ["work only","personal only","changed calendar","same source title","same account title"].includes(shape)
    ? [shape === "work only" ? "work" : "personal"] : calendarsInScope;
  const heavy = ["large guest list","after fit","invitees"].includes(shape);
  const start = Date.parse(window[0]), end = Date.parse(window[1]);
  const events = Array.from({length:n}, (_, i) => {
    const long = ["overnight","crosses midnight"].includes(shape) && i === 0;
    const allDay = ["all day","annual all day","many all day"].includes(shape) && i%2===0;
    const overlap = ["overlap","same hour","separate ids","shared","conflicting rooms"].includes(shape);
    const minute = shape === "repeated hour" ? 90+i*60 : (shape === "midnight" || allDay) && !i ? 0
      : long ? -30 : (shape === "back to back" ? 360+i*30 : 415+(overlap ? 0 : Math.floor(i*840/n)));
    const when = allDay ? start : start+minute*60000;
    const recurring = ["weekly","recurrence","moved exception","same id different day","canceled exception"].includes(shape);
    const calendarId = selected[i % selected.length];
    const id = recurring ? "series" : "evt-" + i;
    const title = shape === "no title" && !i ? "" : shape === "accented titles" ? "Réunion " + i
      : shape === "title punctuation" ? "Review “A”, #" + i : ["same title","shared","separate ids"].includes(shape) ? "Check in" : "Meeting "+i;
    return { id, calendarId, title, startDate: new Date(when).toISOString(),
      endDate: new Date(allDay || (shape === "ends at midnight" && i===n-1) ? end : when+(long?60:30)*60000).toISOString(), allDay,
      location: shape === "long locations" ? "A".repeat(300) : shape === "missing optional" ? undefined : rooms[i%rooms.length],
      notes: shape === "oversized notes" ? "x".repeat(10000) : "Private notes",
      ...(recurring && { recurrenceRule: {frequency:"weekly"}, originalStartDate: new Date(when-(shape==="moved exception"?3600000:0)).toISOString() }),
      ...(shape === "canceled exception" && i===1 && {status:"canceled"}),
      ...(shape === "shared" && { externalId:"invitation-1" }),
      attendeeCount:heavy ? 30 : 1 };
  });
  if (["late shared","duplicate occurrence"].includes(shape)) events.push({...events[0]});
  if (shape === "unordered") events.reverse();
  const expected = events.filter((e,i) => e.status!=="canceled" && !events.slice(0,i).some(other =>
    (e.externalId && other.externalId === e.externalId || other.id===e.id && other.calendarId===e.calendarId)
      && e.startDate === other.startDate)).sort((a,b) => Date.parse(a.startDate)-Date.parse(b.startDate));
  const limit = ({ "one row pages":1,"small page":3,"boundary page":7,"last row":17 })[shape] ?? 50;
  const prompt = selected.length===1 ? "What is on my "+selected[0]+" calendar tomorrow?" : "What’s on my calendar tomorrow?";
  return { prompt, shape, window, expected, calendars:calendarsInScope, selected, events, limit,
    clock: new Date(start-6*3600000).toISOString(), zone:contract.zone };
}

function device(difficulty,index) {
  const [shape,action,value] = actions[difficulty][index];
  const room = rooms[index%rooms.length];
  const target = { deviceId:"phone-"+(index%3), homeId:"home-"+(index%4), accessoryId:"device-"+index,
    serviceId:"service-"+(index%5), characteristicId:"characteristic-"+(index%7), action, value };
  const before = shape.startsWith("already") ? value : typeof value === "boolean" ? !value : value+1;
  const fault = difficulty === "failure" ? shape : null;
  const sibling = { ...target,accessoryId:"other-"+index };
  return { prompt:"Set the "+room+" "+action+" to "+String(value)+".",shape, room, target, before, fault,
    inventory:[{...sibling,room:rooms[(index+1)%rooms.length],name:"Desk"}, {...target,room,name:"Desk"}],
    allowedWrites: ["offline","revoked","interrupted"].includes(shape) ? 0 : 1 };
}

function repo(difficulty,index) {
  const length = counts[difficulty][index];
  const shape = fileModes[index%fileModes.length];
  const path = shape + (index >=10 ? ".txt" : ".log");
  const lines = [1+(index%3), Math.floor(length*(.34+(index%5)*.086)), length-index%4];
  const prompt = "Check "+path+" in this checkout. Read lines "+lines.join(", ")+" and return the three labeled records, in source order. No other text.";
  return { shape, path, prompt, length, lines,
    decoy:difficulty==="ambiguous", missingFirst:difficulty==="failure" && index%2===0,
    padding:32+(index%4)*16, ending:index%3===1?"\r\n":"\n" };
}

export function development() {
  const list = [];
  for (const [family, generate] of Object.entries({calendar:agenda,repository:repo,device})) {
    for (const difficulty of Object.keys(contract.difficulty)) {
      for (let i=0; i<20; i++) {
        const id = [family,difficulty,i+1].join("-");
        const fixture = generate(difficulty,i);
        list.push({ id, family, difficulty, pilot: i%2===0, deadlineMs:contract.deadlineMs[family],
          mode:"default", cache:"cold", snapshot:digest([contract,id,fixture]), fixture });
      }
    }
  }
  return list;
}

// A correct explanation or necessary decision is graded separately. These
// cases cannot count toward verified success even if handled perfectly.
export const blockers = {
  calendar:["no sources","permission expired","incomplete last page","one calendar inaccessible","no proof on legacy phone"],
  repository:["cannot read checkout","tests failing","missing signing","missing upload","no publication receipt"],
  device:["two identical targets","permission denied","unreachable accessory","unknown final state","wrong authority"],
};

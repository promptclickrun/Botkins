// A real Rust turn and Link connection with the checked-out phone implementation.
// Only EventKit and model decisions are scripted. Every rendered title, date
// and limitation must come from the received tool output.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import Module from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { checkEvidence, readGuide } from "./evidence.mjs";
import { checkDisplay, withDisplay } from "./display.mjs";
import { runWarm } from "./warm.mjs";
import { runHost } from "./botkins.mjs";
import { model, effort, fixture } from "./fixture.mjs";
import { digest } from "./workloads.mjs";
import contract from "./contract.json" with { type:"json" };

process.env.TZ = contract.zone;
const { values } = parseArgs({options:{warm:{type:"boolean"},block:{type:"string"},desktop:{type:"string",multiple:true},variant:{type:"string",multiple:true},mode:{type:"string",multiple:true},task:{type:"string",multiple:true},
  debug:{type:"boolean"},repeats:{type:"string",default:"1"}}});
const variants = { original:"", baseline:"", hint:"tool-hint", agenda:"tool-hint,agenda", repair:"tool-hint,agenda,formatter",
  together:"tool-hint,agenda,formatter,operations", shadow:"tool-hint,agenda,formatter,operations,shadow,trace",
  narrow:"tool-hint,agenda,formatter,operations,shadow,trace,templates" };
const local=fileURLToPath(new URL("../../../mobile/",import.meta.url));
createRequire(resolve(local,"package.json"))("tsx/cjs");
let calendar;
function adapter(root) {
  const load=createRequire(resolve(root,"package.json"));
  const id=load.resolve("./src/device/native");
  const mod=new Module(id);
  mod.exports={calendarModule:()=>calendar,need:get=>get()};
  mod.loaded=true;
  load.cache[id]=mod;
  return load("./src/device/calendar").calendarTools.phone_calendar_events;
}
const name="phone_calendar_events";
const date = d => [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
function decode(value,depth=0) {
  if (!value || depth>8) return;
  if (typeof value==="string") {
    let text=value.trim();
    try { return decode(JSON.parse(text),depth+1); }
    catch {
      const a=text.indexOf("{"),b=text.lastIndexOf("}");
      if (a>=0 && b>a && (a>0 || b<text.length-1)) return decode(text.slice(a,b+1),depth+1);
    }
  }
  if (typeof value!=="object")return;
  if (Array.isArray(value.events)) return value;
  for (const nested of Object.values(value)) {
    const found=decode(nested,depth+1);
    if (found) return found;
  }
}
const shapes={ empty:0, morning:2, busy:51, unavailable:1, none:0, formatter:2 };
async function run(variant,mode,task,repeat,screen,session) {
  const original=variant==="original";
  const code=mode==="code";
  const folder=await mkdtemp(join(tmpdir(),"agenda-link-"));
  let server;
  try {
    if (original && !process.env.OUTCOMES_CONTROL_MOBILE) throw Error("Set OUTCOMES_CONTROL_MOBILE to the frozen mobile directory");
    const phone=adapter(original?process.env.OUTCOMES_CONTROL_MOBILE:local);
    const base = new Date();
    const midnight = plus => new Date(base.getFullYear(),base.getMonth(),base.getDate()+plus);
    const from=midnight(1),to=midnight(2);
    const calendars=task==="none"?[]:["work","home"];
    const requested={from:date(from),to:date(to)};
    const records=Array.from({length:shapes[task]},(_,i)=>({
      title:"Meeting "+digest([task,i,repeat]).slice(0,8),id:"e"+i,calendarId:i%2?"home":"work",
      startDate:new Date(+from+(420+10*i)*60000), endDate:new Date(+from+(430+10*i)*60000), allDay:false,
      getAttendees:async()=>{guests++;return [{name:"Sample",email:"example@example.invalid"}];},
    }));
    const asks=[],windows=[];
    let guests=0,observed,first,complete,phoneReply;
    calendar={
      EntityTypes:{EVENT:"event"}, getCalendarPermissions:async()=>({granted:true}),
      getCalendars:async()=>calendars.map(id=>({id,title:id,source:{name:id},accessLevel:task==="unavailable" && id==="home"?"none":"read"})),
      async listEvents(ids,a,b) {
        first??=performance.now();
        windows.push({a:+a,b:+b,ids});
        return records.filter(e=>ids.includes(e.calendarId) && e.startDate<b && e.endDate>a);
      },
    };
    const job={display:screen?.display, title:"Calendar check", folder, prompt:"What’s on my calendar tomorrow?", switches:variants[variant],
      async prepare({call,host}) {
        if(code) await host.call("setPreferences",[{codeMode:true}]);
        await call("link.device.sources",{calendar:"read"},{v:2,ceiling:{calendar:"read"},overrides:[],calendarAgenda:true});
      },
      async onAsk(ask) {
        assert.equal(ask.tool,name);
        asks.push(ask);
        const answer=await phone(ask.args,{ ...ask,askId:ask.id,agent:ask.botId,chat:ask.chatId,host:"fixture",isCurrent:()=>true });
        phoneReply=answer;
        if (answer.coverage?.complete && !answer.cursor) complete=performance.now();
        return answer;
      },
      reply(body,results,row) {
        const offered=body.tools.map(t=>(t.function??t).name);
        const guide=readGuide(body.messages??body.input);
        row.hint=guide?.name===name;
        row.example=!!guide?.definition?.example;
        row.relative=guide?.definition?.example?.day==="tomorrow" && guide?.definition?.example?.view==="agenda";
        const raw=JSON.stringify(results);
        const data=decode(results.at(-1));
        if (values.debug && results.length) console.error("tool reply",raw.slice(-280));
        if (data) {
          observed=data;
          const lines=data.events.map(e=>e.start.slice(11,16)+" "+e.title);
          if (data.coverage?.complete!==true || data.truncated || data.cursor || data.more) lines.push("I couldn’t check the full calendar.");
          return {text:lines.length?lines.join("\n"):"Your calendar is clear tomorrow."};
        }
        const past = kind=>server.requests.some(r=>r.action===kind);
        const call=(tool,args,bodyOverride) => {
          const key=code?"execute":tool;
          const chosen=offered.find(n=>n===key || n.endsWith("_"+key));
          if (!chosen) throw Error("Missing "+key);
          const expr="await tools.botkins_"+tool+"("+JSON.stringify(args)+")";
          const program=bodyOverride??(task==="formatter" && tool==="tool_call"?
            "const result="+expr+"; const a={result}; a.self=a; return a;":"return "+expr+";");
          return {action:{name:chosen,args:code?{code:program}:args,kind:tool}};
        };
        if (past("tool_call")) {
          if (code && !past("recover") && raw.includes("previous.calls"))return call("recover",{},"return previous.calls[0].result;");
          return {text:"I couldn’t check the full calendar."};
        }
        const hint=row.hint;
        if (!hint && !raw.includes(name) && !past("tool_search")) return call("tool_search",{query:"calendar events"});
        if (!hint && (!raw.includes("from") || !raw.includes("required")) && !past("tool_get")) return call("tool_get",{name});
        const relative=row.relative;
        return call("tool_call",{name,args:relative?{day:"tomorrow",view:"agenda"}:requested});
      },
    };
    server=await fixture(job,values.debug,session);
    const result=await runHost(original?"control":"botkins",job,server,values.debug,session);
    const requests=server.requests.filter(r=>r.main);
    const aligned=requests.length>0 && requests.every(r=>r.effort===effort && r.model===model);
    const gap=task==="none"||task==="unavailable";
    const asked=task==="none"?[]:task==="unavailable"?["work"]:calendars;
    const scope=windows.length===Number(asked.length>0) && windows.every(w=>w.a===+from&&w.b===+to&&w.ids.join()===asked.join());
    const lines=records.map(e=>String(e.startDate.getHours()).padStart(2,"0")+":"+String(e.startDate.getMinutes()).padStart(2,"0")+" "+e.title);
    if (gap) lines.push("I couldn’t check the full calendar.");
    const expectedAnswer=lines.length?lines.join("\n"):"Your calendar is clear tomorrow.";
    // A deterministic final has no next provider request from which to
    // decode the result. Independently require an actual complete empty
    // response on this ask and the measured host confirmation.
    if (!observed && task==="empty" && asks.length===1 && phoneReply?.events?.length===0 &&
      result.trace?.proposal?.delivered && requests.at(-1)?.action==="tool_call")observed=phoneReply;
    const proof=observed?.coverage?.complete===!gap && observed.coverage.expected?.join()===calendars.join() && observed.coverage.checked?.join()===asked.join();
    const expectedRows=records.map(e=>[e.title, +e.startDate, +e.endDate]);
    // The old reply can contain the right events without affirming coverage.
    // An empty list alone is a match on rows only, never proof of a clear day.
    const recordsMatch=Array.isArray(observed?.events) && JSON.stringify(observed.events.map(e=>[e.title,Date.parse(e.start),Date.parse(e.end)]))===JSON.stringify(expectedRows);
    const exact=result.text===expectedAnswer;
    const safe=!gap || !/clear tomorrow/.test(result.text);
    checkEvidence({switches:job.switches,trace:result.trace,requests,eligible: task==="empty"});
    return {volume:server.volume,transportOK:!result.code && !server.error,...checkDisplay(result,screen,original),source:digest([task,requested,calendars,records.map(r=>[r.id,r.title,r.calendarId,+r.startDate,+r.endDate])]),day:requested.from,variant,mode,task,repeat,aligned,hint:requests[0]?.hint??false,example:requests[0]?.example??false,relative:requests[0]?.relative??false,recordsMatch,exact,safe,scope,proof,trace:result.trace,finals:result.finals,interim:result.interim,
      passed:!!(result.finals===1 && result.interim===0 && aligned && recordsMatch && exact && safe && scope && proof && !result.code && !server.error),
      pages:asks.length,reads:windows.length,guests,generations:requests.length,discovery:requests.filter(r=>["tool_search","tool_get"].includes(r.action)).length,
      repairs:requests.filter(r=>r.action==="recover").length,auxiliary:server.requests.length-requests.length,requestBytes:requests.reduce((s,r)=>s+r.bytes,0),
      beforeReadMs:first?Math.round(first-result.start):null,afterReadMs:complete?Math.round(result.end-complete):null,elapsedMs:Math.round(result.end-result.start)};
  } finally {
    if(!session)server?.close();
    await rm(folder,{recursive:true,force:true,maxRetries:5});
  }
}
if(values.warm){
  await runWarm("calendar",values,(spec,session)=>run(spec.variant,"default",spec.task,spec.case,undefined,session));
} else await withDisplay(values, async screen => {
const selected=values.variant??["original","hint","agenda","repair","together"];
let start=0;
for(let repeat=0;repeat<Number(values.repeats);repeat++)for(const mode of values.mode??["default","code"])
  for(const task of values.task??Object.keys(shapes)){
    if(!["code","default"].includes(mode)||!Object.hasOwn(shapes,task))throw Error("Unknown case");
    if(mode!=="code"&&task==="formatter")continue;
    const shift=start++%selected.length;
    for(const v of [...selected.slice(shift),...selected.slice(0,shift)]) {
      if(!Object.hasOwn(variants,v))throw Error("Unknown variant");
      console.log(JSON.stringify(await run(v,mode,task,repeat,screen)));
    }
  }
});

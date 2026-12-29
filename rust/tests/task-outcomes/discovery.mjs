// An identical policy for every variant. A missing definition costs one
// discovery round. A script can measure access to that definition, not how
// often a real model would use it or answer the user's question correctly.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readGuide } from "./evidence.mjs";
import { runHost } from "./botkins.mjs";
import { model, effort, fixture } from "./fixture.mjs";
import { prepareCalendar, prompts, realName, dayWindow } from "./calendar-request.mjs";
import contract from "./contract.json" with { type:"json" };
import { digest } from "./workloads.mjs";

process.env.TZ=contract.zone;
const {values} = parseArgs({options:{variant:{type:"string",multiple:true},mode:{type:"string",multiple:true},
  task:{type:"string",multiple:true},debug:{type:"boolean"},repeats:{type:"string",default:"1"}}});
const settings = {original:"",baseline:"",search:"rich-search",hint:"tool-hint",both:"rich-search,tool-hint"};
const {args,time} = dayWindow();
async function run(variant, mode, task, repeat) {
  const folder = await mkdtemp(join(tmpdir(),"calendar-fixture-"));
  let server;
  try {
    const code = mode === "code";
    const prompt = prompts[task];
    const fact = "Meeting " + digest([task,repeat]).slice(0,8);
    const asks = [];
    const job = {
      title:"Calendar check", folder, prompt, switches:settings[variant],
      prepare:prepareCalendar(mode),
      async onAsk(ask) {
        asks.push(ask);
        if (ask.tool!==realName) throw Error("Unexpected phone call");
        return {events:[{id:"event-1",title:fact,calendar:"Work",...time,allDay:false}]};
      },
      reply(body,results,row) {
        const tools = body.tools.map(t=>(t.function??t).name);
        const guide = readGuide(body.messages ?? body.input);
        const data = JSON.stringify(results);
        const call = (tool,input) => {
          const name = tools.find(n=>n===(code?"execute":tool) || n.endsWith("_"+(code?"execute":tool)));
          if (!name) throw Error("Missing "+tool);
          const args = code ? {code:"return await tools.botkins_"+tool+"("+JSON.stringify(input)+");"} : input;
          return {action:{name,args,kind:tool}};
        };
        row.hint=guide?.name===realName;
        row.example=!!guide?.definition?.example;
        row.offered=!!guide;
        if (task==="control") return {text:"Ready"};
        if (data.includes(fact)) return {text:fact};
        if (server.requests.some(r=>r.action==="tool_call")) return {text:"I could not check the calendar."};
        if (!row.hint && !data.includes(realName)) {
          if (results.length) return {text:"The calendar is unavailable."};
          return call("tool_search",{query:"calendar events"});
        }
        if (!row.hint && (!data.includes("from") || !data.includes("required"))) {
          if (server.requests.some(r=>r.action==="tool_get")) return {text:"The definition is unavailable."};
          return call("tool_get",{name:realName});
        }
        return call("tool_call",{name:realName,args});
      },
    };
    server=await fixture(job,values.debug);
    const result=await runHost(variant==="original"?"control":"botkins",job,server,values.debug);
    const requests=server.requests.filter(r=>r.main);
    const correct = task==="control" ? asks.length===0 && result.text==="Ready" :
      asks.length===1 && asks[0].tool===realName && asks[0].args?.from===args.from && asks[0].args?.to===args.to && result.text===fact;
    const offered = requests[0]?.offered===true;
    const classification = !offered ? "none" : task==="control" || !requests[0].hint ? "wrong" : !asks.length ? "ignored" : correct ? "used" : "wrong";
    const aligned=requests.length>0 && requests.every(r=>r.effort===effort && r.model===model);
    if (values.debug) console.error({count:asks.length,error:server.error});
    return {volume:server.volume,transportOK:!result.code && !server.error,variant,mode,task,repeat,day:args.from,aligned,offered,correct,finals:result.finals,interim:result.interim,
      passed:result.finals===1 && result.interim===0 && correct && aligned && !result.code && !server.error,
      hint:requests[0]?.hint??false,example:requests[0]?.example??false,classification,disclosures:asks.length, generations:requests.length, auxiliary:server.requests.length-requests.length,
      discovery:requests.filter(r=>r.action==="tool_search"||r.action==="tool_get").length,
      requestBytes:requests.reduce((s,r)=>s+r.bytes,0),elapsedMs:Math.round(result.end-result.start)};
  } finally {
    server?.close();
    await rm(folder,{recursive:true,force:true,maxRetries:5});
  }
}
const variants=values.variant??Object.keys(settings);
const modes=values.mode??["default","code"];
const tasks=values.task??Object.keys(prompts);
let iteration=0;
for (let repeat=0;repeat<Number(values.repeats);repeat++) for (const mode of modes) for (const task of tasks) {
  if (!["default","code"].includes(mode) || !Object.hasOwn(prompts,task)) throw Error("Unknown case");
  const offset=iteration++%variants.length;
  for (const variant of [...variants.slice(offset),...variants.slice(0,offset)]) {
    if (!Object.hasOwn(settings,variant)) throw Error("Unknown variant");
    const record=await run(variant,mode,task,repeat);
    console.log(JSON.stringify(record));
    if (!record.passed) process.exitCode=1;
  }
}

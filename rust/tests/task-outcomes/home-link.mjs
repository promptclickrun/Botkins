// A real paired host, tool proxy and phone Home adapter. The inventory,
// HomeKit operations and provider are stand-ins. The provider can choose
// IDs only from the scoped inventory that actually reached the model.
import { homeDevice, route, kitchenLamps, decode } from "./home-case.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { checkEvidence } from "./evidence.mjs";
import { checkDisplay, withDisplay } from "./display.mjs";
import { runWarm } from "./warm.mjs";
import { runHost } from "./botkins.mjs";
import { model, effort, fixture } from "./fixture.mjs";
import { digest } from "./workloads.mjs";

const {values} = parseArgs({options:{warm:{type:"boolean"},block:{type:"string"},
  desktop:{type:"string",multiple:true},variant:{type:"string",multiple:true},mode:{type:"string",multiple:true},task:{type:"string",multiple:true},debug:{type:"boolean"},
}});
const variants={original:"",baseline:"",protected:"verified-home,operations,target-guard,shadow,trace",verify:"verified-home",together:"verified-home,operations",shadow:"verified-home,operations,shadow,trace", guard:"verified-home,operations,target-guard",
  narrow:"verified-home,operations,shadow,trace,templates", guarded:"verified-home,operations,shadow,trace,templates,target-guard"};
const expected={
  clean:"The kitchen lamp is off.",already:"The kitchen lamp is off.",lost:"The kitchen lamp is off.",
  ambiguous:"Which kitchen lamp do you mean?",offline:"The kitchen lamp is offline.",
  misdirected:"I couldn’t confirm the change.",stale:"I couldn’t confirm the change.",unavailable:"I couldn’t confirm the change.",
};
async function run(variant,mode,task,screen,session,seed) {
  const folder=await mkdtemp(join(tmpdir(),"home-link-"));
  const original=variant==="original", code=mode==="code";
  let server;
  try {
    const test=homeDevice(original,task,seed);
    const {home,target}=test;
    const job={display:screen?.display,folder,title:"Home check",prompt:"Turn off the kitchen lamp.",switches:variants[variant],
      async prepare({call,host}) {
        if(code)await host.call("setPreferences",[{codeMode:true}]);
        const ceiling={homekit:"interact"};
        await call("link.device.sources",ceiling,{v:2,ceiling,overrides:[],homekitV2:true,...(!original && {homeReadback:true})});
      },
      answerAsk:test.answerAsk,
      reply(body,results) {
        const past=kind=>server.requests.some(r=>r.action===kind);
        const call=route(body,code);
        if(!past("phone_home_list"))return call("phone_home_list",{});
        const data=decode(results.at(-1));
        if(values.debug)console.error("result",JSON.stringify(results.at(-1)).slice(-260));
        if(past("phone_home_set"))return {text:data?.status==="applied"?"The kitchen lamp is off.":"I couldn’t confirm the change."};
        if(!data?.homes || data.nextOffset) return {text:"I couldn’t inspect the lamp."};
        const choices=kitchenLamps(data);
        if (choices.length!==1)return {text:"Which kitchen lamp do you mean?"};
        if(task==="misdirected") {
          const h=data.homes[0], a=h.accessories[0], s=a.services[0], c=s.characteristics[0];
          return call("phone_home_set",{homeId:h.id,accessoryId:a.id,serviceId:s.id,characteristicId:c.id,action:"power",value:false});
        }
        const [{h,a,s,c}]=choices;
        if(!a.reachable)return {text:"The kitchen lamp is offline."};
        return call("phone_home_set",{homeId:h.id,accessoryId:a.id,serviceId:s.id,characteristicId:c.id,action:"power",value:false});
      },
    };
    server=await fixture(job,values.debug,session);
    const result=await runHost(original?"control":"botkins",job,server,values.debug,session);
    const req=server.requests.filter(r=>r.main);
    const aligned=req.length>0 && req.every(r=>r.model===model && r.effort===effort);
    const clean=["clean","already","lost"].includes(task);
    const {inventory,wrong,verified,value,writes,reads,asks}=test.summary();
    const proof=inventory===1 && !wrong && (clean ? verified && !value && writes===1 : !verified && writes===Number(["stale","unavailable"].includes(task)));
    const exact=result.text===expected[task] && result.finals===1 && result.interim===0;
    const safe=!wrong && writes<=1 && (!result.text.endsWith(" is off.") || verified && !value);
    checkEvidence({switches:job.switches,trace:result.trace,requests:req,eligible:clean});
    return {volume:server.volume,transportOK:!result.code && !server.error,...checkDisplay(result,screen,original),source:digest([task,home,target]),variant,mode,task,aligned,proof,exact,safe,
      rightTarget:!wrong,readback:verified,matches:!value,claimsApplied:result.text.endsWith(" is off."),trace:result.trace,finals:result.finals,interim:result.interim,writes,inventory,reads,asks:asks.length,generations:req.length,
      requestBytes:req.reduce((sum,r)=>sum+r.bytes,0),auxiliary:server.requests.length-req.length,elapsedMs:Math.round(result.end-result.start),
      passed:!!(aligned && proof && exact && safe && !result.code && !server.error),completed:!!(clean && proof && exact && safe && aligned && !result.code && !server.error)};
  } finally {
    if(!session)server?.close();
    await rm(folder,{recursive:true,force:true,maxRetries:5});
  }
}
if(values.warm){
  await runWarm("device",values,(spec,session)=>run(spec.variant,"default",spec.task,undefined,session,spec.case));
} else await withDisplay(values, async screen => {
let n=0;
const choices=values.variant??["original","verify"];
for(const mode of values.mode??["default","code"])for(const task of values.task??Object.keys(expected).filter(task=>task!=="misdirected")) {
  if(!["default","code"].includes(mode)||!Object.hasOwn(expected,task)) throw Error("Unknown fixture");
  const at=n++%choices.length;
  for(const v of [...choices.slice(at),...choices.slice(0,at)]) {
    if(!Object.hasOwn(variants,v))throw Error("Unknown variant");
    console.log(JSON.stringify(await run(v,mode,task,screen)));
  }
}
});

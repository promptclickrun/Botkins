// A bounded investigation with line references in the prompt, as a separate
// experiment from the blind wide-file control. The control can request the
// exact same data, one line at a time.
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { development, digest } from "./workloads.mjs";
import { effort, model, fixture } from "./fixture.mjs";
import { runWarm } from "./warm.mjs";
import { runHost } from "./botkins.mjs";

const {values} = parseArgs({options:{project:{type:"boolean"},warm:{type:"boolean"},block:{type:"string"},variant:{type:"string",multiple:true},full:{type:"boolean"},arm:{type:"string"},debug:{type:"boolean"},id:{type:"string",multiple:true}}});

function git(folder,...args) {
  return execFileSync("git",args,{cwd:folder,encoding:"utf8",env:{
    PATH:process.env.PATH, HOME:folder, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_AUTHOR_DATE:"2026-12-28T18:00:00Z", GIT_COMMITTER_DATE:"2026-12-28T18:00:00Z",
    GIT_AUTHOR_NAME:"Fixture", GIT_COMMITTER_NAME:"Fixture", GIT_AUTHOR_EMAIL:"fixture@example.test", GIT_COMMITTER_EMAIL:"fixture@example.test",
  }}).trim();
}
async function run(test, arm, position, session, flags, observer) {
  const {fixture:f} = test;
  const folder=await mkdtemp(join(tmpdir(),"checkout-"));
  let server;
  try {
    const lines=Array.from({length:f.length},(_,i) => "Log "+i+" | "+".".repeat(f.padding));
    const proofs=["first","middle","last"].map((label,i) => label+"="+digest([test.snapshot,label,i]).slice(0,8));
    for (let i=0;i<3;i++) lines[f.lines[i]-1]=proofs[i];
    const source=lines.join(f.ending)+f.ending;
    await writeFile(join(folder,f.path),source);
    if (f.decoy) await writeFile(join(folder,"archive-"+f.path),proofs.map(p => p.split("=")[0]+"=bad0f00d").join("\n"));
    git(folder,"init","-q","-b","fixture");
    git(folder,"add","--",".");
    git(folder,"commit","-qm","Fixture");
    const revision=git(folder,"rev-parse","HEAD");
    const sourceVersion = createHash("sha256").update(source).digest("hex");
    let anchored = false;
    const job={...f,switches:flags,beforeRead:observer?.beforeRead,task:"locations",file:f.path,folder,inspect(output) {
      for (const chunk of Array.isArray(output) ? output : [output]) {
        const text = typeof chunk === "string" ? chunk : chunk?.text;
        if (!text) continue;
        const [header,...body] = text.split("\n");
        let meta;
        try { meta = JSON.parse(header); } catch { continue; }
        if (meta?.revision !== revision || meta?.path !== f.path || meta.sourceVersion !== sourceVersion ||
            meta.workspace !== "matches HEAD" || meta.truncated || meta.lineCount !== f.length || !Array.isArray(meta.shown)) continue;
        anchored ||= f.lines.every((line,i) => meta.shown.some(([lo,hi]) => lo<=line && line<=hi)
          && body.includes(line + ": " + proofs[i]));
      }
    }};
    server=await fixture(job,values.debug,session);
    const result=await runHost(arm,job,server,values.debug,session);
    const calls=server.requests.filter(r => r.main);
    const stable=git(folder,"rev-parse","HEAD")===revision && !git(folder,"status","--porcelain")
      && (await readFile(join(folder,f.path),"utf8"))===source;
    const correct=calls.length>0 && calls.every(row => row.model===model && row.effort===effort);
    const exact=result.text===proofs.join("\n");
    const proof=proofs.every(p => server.seen.has(p)) && stable;
    const ranged=calls.some(r=>r.action==="ranges");
    return {volume:server.volume,transportOK:!result.code && !server.error,scenario:test.id,source:digest([test.snapshot,revision,sourceVersion]),finals:result.finals,interim:result.interim,family:test.family,snapshot:test.snapshot,arm,position,
      scope:stable, aligned:correct, exact, proof, ranged, anchored,
      passed:result.finals===1 && !result.interim && correct && exact && proof && (!ranged || anchored) && !result.code && !server.error,
      reads:calls.filter(row=>row.action && row.action!=="schema").length, generations:calls.length, auxiliary:server.requests.length-calls.length,
      requestBytes:calls.reduce((s,r)=>s+r.bytes,0), setupUs:Math.round(result.setup*1000), elapsedUs:Math.round((result.end-result.start)*1000)};
  } finally {
    if(!session)server?.close();
    await rm(folder,{recursive:true,force:true,maxRetries:5});
  }
}
if (values.project) {
  if (!process.env.OUTCOMES_REFERENCE || !process.env.OUTCOMES_BOTKINS || !process.env.OUTCOMES_CONTROL ||
      values.warm || values.arm || values.variant || values.block || !(values.full || values.id)) {
    throw Error("Project trials need the reference tokenizer, both binaries and --full or an explicit --id.");
  }
  const {fingerprint} = await import("./suite.mjs");
  const {projectObserver,projectOrder} = await import("./project.mjs");
  const {default:spec} = await import("./project.json",{with:{type:"json"}});
  const binaries = [process.env.OUTCOMES_CONTROL,process.env.OUTCOMES_BOTKINS];
  const hashes = await Promise.all(binaries.map(fingerprint));
  if(hashes[0]===hashes[1]) throw Error("The control and candidate must differ.");
  const tasks = development().filter(t=>t.family===spec.family);
  if (values.id?.some(id=>!tasks.some(t=>t.id===id))) throw Error("Unknown project task");
  for (const [i,test] of tasks.entries()) {
    if (values.id && !values.id.includes(test.id)) continue;
    for (const [position,arm] of projectOrder(i).entries()) {
      const flags = spec.arms[arm], observer = projectObserver(arm);
      const original = arm==="original";
      const row = await run(test,original?"control":"botkins",position,null,flags,observer);
      console.log(JSON.stringify({...row,arm,flags,catalog:observer.summary(),executable:hashes[Number(!original)]}));
      if (!row.aligned) process.exitCode=1;
    }
  }
  for(const [i,path] of binaries.entries()) if (await fingerprint(path)!==hashes[i]) throw Error("Executable changed");
} else if(values.warm) {
  const cases=new Map(development().map(t=>[t.id,t]));
  await runWarm("repository",values,(spec,session)=>
    run(cases.get(spec.task),spec.variant==="original"?"control":"botkins",spec.position,session,spec.variant==="ranges"?"ranges":""));
} else {
const suite=development().filter(test => test.family==="repository" && (values.id ? values.id.includes(test.id) : values.full || test.pilot));
if (!suite.length || values.arm && !["control","botkins"].includes(values.arm)) throw Error("Unknown experiment");
for (const [i,test] of suite.entries()) {
  const arms=values.arm?[values.arm]:i%2?["botkins","control"]:["control","botkins"];
  for (const [position,arm] of arms.entries()) {
    try {
      const row=await run(test,arm,position);
      console.log(JSON.stringify(row));
      if (!row.aligned) process.exitCode=1;
    } catch (e) {
      if (values.debug) console.error(e);
      console.log(JSON.stringify({scenario:test.id,family:test.family,snapshot:test.snapshot,arm,position,passed:false,error:"adapter"}));
      process.exitCode=1;
    }
  }
}
}

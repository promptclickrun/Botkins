import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{createWriteStream,existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DiskHealth,describe,disk,failureCode,guardWriteStream,isDiskFull,isWriteFailure,sweepOld} from '../desktop/disk-health.mjs';
import {claudeTurn} from '../desktop/harness/claude.mjs';
import {BotkinsHarnessProvider,hostTmp} from '../desktop/providers/botkins/index.mjs';
import {Gateway} from '../desktop/harness/gateway.mjs';
import {ToolBridge} from '../desktop/providers/toolbridge.mjs';

// What Node gives for a full quota on Linux: libuv has no name for errno 122.
const edquot = () => Object.assign(Error('Unknown system error -122: Unknown system error -122, write'),{errno:-122,code:'Unknown system error -122',syscall:'write'});

test('a full quota, a full disk and an I/O error are write failures; others are not',() => {
  assert.ok(isDiskFull(edquot()));
  assert.equal(failureCode(edquot()),'EDQUOT');
  assert.ok(isDiskFull(Object.assign(Error('ENOSPC: no space left on device, write'),{code:'ENOSPC',errno:-28})));
  assert.ok(isWriteFailure(Object.assign(Error('EIO'),{code:'EIO'})));
  assert.ok(!isWriteFailure(Object.assign(Error('ENOENT'),{code:'ENOENT',errno:-2})));
  assert.ok(!isWriteFailure(null));
});

test('a folder is reported once until it has been quiet for an hour, with its free space',() => {
  let now=1000;const heard=[];
  const health=new DiskHealth({now:()=>now,space:()=>({free:2*1024**3,total:16*1024**3})});
  health.onProblem(p=>heard.push(p));
  health.report(edquot(),'/tmp/pi-bash-1.log');health.report(edquot(),'/tmp/pi-bash-2.log');
  health.report(edquot(),'/data/harness/claude-tmp/');
  assert.equal(heard.length,1,'one notice for the spell, however many folders fail');
  assert.equal(health.problems().length,2);
  for (let i=0;i<50;i++) health.report(edquot(),'/spam/'+i+'/x');
  assert.equal(health.problems().length,32,'folders tracked are capped');
  assert.equal(heard.length,1);
  health.byFolder.clear();health.report(edquot(),'/tmp/pi-bash-1.log');health.report(edquot(),'/tmp/pi-bash-2.log');heard.length=1;assert.equal(heard[0].folder,'/tmp');assert.equal(heard[0].code,'EDQUOT');
  const [problem]=health.problems();
  assert.equal(problem.count,2);
  assert.match(problem.message,/couldn't write to \/tmp: this user's disk quota is full \(EDQUOT\)\. 2\.0 GB of 16 GB free/);
  assert.equal(health.report(Object.assign(Error('x'),{code:'ENOENT'}),'/a/b'),null);
  now+=2*60*60_000;
  assert.deepEqual(health.problems(),[]);
  health.report(edquot(),'/tmp/again.log');
  assert.equal(heard.length,2,'a new spell of failures is a new notice');
});

test('a guarded write stream that fails drops later writes and still finishes',async t => {
  // /dev/full fails every write with ENOSPC on Linux and has no counterpart elsewhere.
  if (!existsSync('/dev/full')) return t.skip('no /dev/full here');
  let failed=null;
  const stream=guardWriteStream(createWriteStream('/dev/full'),e=>{failed=e;});
  stream.write('x'.repeat(64));
  await new Promise(r=>setTimeout(r,50));
  assert.equal(failed?.code,'ENOSPC');
  assert.equal(stream.write('more'),true);
  await new Promise(r=>{stream.once('finish',r);stream.end();});
});

test('an end asked for before the failure arrives still finishes',async () => {
  // Pi ends its spill file as a command ends; the quota error may still be on its way.
  const dir=mkdtempSync(join(tmpdir(),'bk-race-'));
  try {
    const stream=guardWriteStream(createWriteStream(join(dir,'out.log')),()=>{});
    stream.destroy(edquot());
    const how=await Promise.race([new Promise(r=>{stream.once('finish',()=>r('finish'));stream.end();}),new Promise(r=>setTimeout(r,1000,'hung'))]);
    assert.equal(how,'finish');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('the host keeps its temporary files on the data folder and removes ones a day old',() => {
  const dir=mkdtempSync(join(tmpdir(),'bk-hosttmp-'));
  try {
    const tmp=hostTmp(dir);
    assert.equal(tmp,join(dir,'tmp'));
    writeFileSync(join(tmp,'old.log'),'x');writeFileSync(join(tmp,'new.log'),'y');
    const day=new Date(Date.now()-25*60*60_000);utimesSync(join(tmp,'old.log'),day,day);
    hostTmp(dir);
    assert.deepEqual(readdirSync(tmp),['new.log']);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('the harness host survives an EDQUOT on a tool output stream and answers the next turn',async t => {
  const folder=mkdtempSync(join(tmpdir(),'bk-edquot-'));
  const provider=new BotkinsHarnessProvider({dataDir:folder,testFaux:true,testFailWrites:true});
  t.after(async()=>{await provider.stop();rmSync(folder,{recursive:true,force:true});});
  const spec={folder,sessionId:'chat',sourcesOnly:false,coding:true,approval:'all',handlers:{permission:()=>({allow:true})},model:{source:'alpha',model:'one'},inference:{providers:[{name:'alpha',config:{baseUrl:'https://invalid.invalid',apiKey:'test'}}]}};
  const session=await provider.openSession(spec);await session.warm();
  const pid=provider.child.pid;
  // More than Pi keeps in memory (50 KB, 2000 lines): it spills to a file, and that write fails.
  const reply=JSON.parse((await session.send({prompt:'faux-call bash {"command":"seq 1 40000"}'})).text);
  assert.match(reply.tool,/40000/,'the tool still answered with the tail of its output');
  assert.equal(provider.child.pid,pid,'the host did not restart');
  assert.equal(provider.child.exitCode,null);
  const next=JSON.parse((await session.send({prompt:'still there?'})).text);
  assert.equal(next.prompt,'still there?');
  await new Promise(r=>setTimeout(r,50));
  const problem=disk.problems().find(p=>p.folder===join(folder,'tmp'));
  assert.ok(problem,'main heard which folder failed');
  assert.equal(problem.code,'EDQUOT');
});

test('the gateway answers a full quota on its run files with a plain 507 and keeps serving',async t => {
  const dir=mkdtempSync(join(tmpdir(),'bk-gw-full-'));
  const bridge=new ToolBridge();
  const tmp=join(dir,'claude-tmp');
  // The incident: writing a run's system.md failed with EDQUOT, and the log said only "UNKNOWN: unknown error, write".
  const writeFileSync=fs.writeFileSync;
  fs.writeFileSync=(path,...rest)=>{if (String(path).startsWith(tmp)) throw edquot(); return writeFileSync(path,...rest);};
  syncBuiltinESMExports();
  const logged=[];
  const gateway=new Gateway({claude:async()=>({file:process.execPath,env:{PATH:process.env.PATH},cwd:join(dir,'cwd'),tmp,bridge}),waiting:0,log:l=>logged.push(l)});
  t.after(async()=>{fs.writeFileSync=writeFileSync;syncBuiltinESMExports();await gateway.stop();await bridge.stop();rmSync(dir,{recursive:true,force:true});});
  const base=await gateway.start();
  const ask=()=>fetch(base+'/claude/v1/messages',{method:'POST',headers:{authorization:'Bearer '+gateway.secret,'content-type':'application/json'},body:JSON.stringify({model:'claude-test',system:'s',messages:[{role:'user',content:'hi'}]})});
  for (let i=0;i<2;i++) {
    const answer=await ask();
    assert.equal(answer.status,507);
    const body=await answer.json();
    assert.equal(body.type,'error');
    assert.match(body.error.message,/disk quota is full \(EDQUOT\)/);
    assert.match(body.error.message,new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  }
  assert.ok(disk.problems().some(p=>p.folder===tmp));
  assert.ok(logged.every(l=>!/UNKNOWN/.test(l)));
  // The run's folder was removed, not left half-written.
  assert.deepEqual(readdirSync(tmp),[]);
});

test('a Claude Code run and a Pi session write nothing under os.tmpdir()',{skip:process.platform==='win32'&&'The Pi stand-in is a shell script.'},async t => {
  const tmp=mkdtempSync(join(tmpdir(),'bk-no-tmp-'));
  const data=mkdtempSync(join(tmpdir(),'bk-no-tmp-data-'));
  t.after(()=>{rmSync(tmp,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
  const script=fileURLToPath(new URL('./fixtures/no-tmp-runs.mjs',import.meta.url));
  const out=execFileSync(process.execPath,[script,data],{env:{...process.env,TMPDIR:tmp,TMP:tmp,TEMP:tmp},encoding:'utf8',timeout:120_000});
  assert.equal(JSON.parse(out.trim().split('\n').at(-1)).pi,'echo: hello');
  assert.deepEqual(readdirSync(tmp),[],'the temporary folder is left empty');
  // Both stand-ins wrote their spill file, on the data folder's disk.
  assert.equal(readdirSync(join(data,'harness','claude-tmp')).filter(n=>n.startsWith('fake-scratch-')).length,1);
  assert.equal(readdirSync(join(data,'pi','tmp')).filter(n=>n.startsWith('fake-scratch-')).length,1);
  assert.deepEqual(readdirSync(join(data,'harness','claude-tmp')).filter(n=>n.startsWith('botkins-claude-')),[],"the run's own folder is gone when it ends");
});

test("a Claude Code run's folder is removed when the run fails, and leftovers a day old are swept",async () => {
  const dir=mkdtempSync(join(tmpdir(),'bk-claude-fail-'));
  try {
    const tmp=join(dir,'harness','claude-tmp');
    const bridge=new ToolBridge();
    // A program that can't start: the turn fails after the run's files are written.
    await assert.rejects(claudeTurn({model:'m',system:'s',messages:[{role:'user',content:'hi'}]},{file:'claude',env:{PATH:process.env.PATH},cwd:join(dir,'harness','claude'),tmp,bridge,emit:()=>{},relay:false,
      launch:()=>{throw Object.assign(Error('spawn claude ENOENT'),{code:'ENOENT'});}}));
    await bridge.stop();
    assert.deepEqual(readdirSync(tmp),[]);
    mkdirSync(join(tmp,'botkins-claude-old'));mkdirSync(join(tmp,'botkins-claude-new'));
    const day=new Date(Date.now()-25*60*60_000);utimesSync(join(tmp,'botkins-claude-old'),day,day);
    sweepOld(tmp);
    assert.deepEqual(readdirSync(tmp),['botkins-claude-new']);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

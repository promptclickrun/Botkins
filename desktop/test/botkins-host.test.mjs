import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {connect} from '../desktop/providers/botkins/ipc.mjs';
import {BotkinsHarnessProvider} from '../desktop/providers/botkins/index.mjs';

function fixture(t) {
  const folder=mkdtempSync(join(tmpdir(),'bk-host-'));
  const provider=new BotkinsHarnessProvider({dataDir:folder,testFaux:true});
  t.after(async()=>{await provider.stop();rmSync(folder,{recursive:true,force:true});});
  const spec={folder,sessionId:'chat',sourcesOnly:true,model:{source:'alpha',model:'one'},inference:{providers:['alpha','beta'].map(name=>({name,config:{baseUrl:'https://invalid.invalid',apiKey:'test'}}))}};
  return {provider,spec};
}

test('same model id switches connections and a stale claim cannot stop the reopened turn',async t=>{
  const {provider,spec}=fixture(t);
  const a=await provider.openSession(spec); await a.warm(); const pid=provider.child.pid;
  await a.switchModel({source:'beta',model:'one'});
  assert.equal(JSON.parse((await a.send({prompt:'hi'})).text).provider,'beta');
  await a.close();const b=await provider.openSession(spec);
  await a.abort(); await a.close({discard:true});assert.throws(()=>a.send({prompt:'no'}),/no longer open/);
  assert.equal(JSON.parse((await b.send({prompt:'hi'})).text).provider,'alpha');
  assert.equal(provider.child.pid,pid);
});

test('host crash rejects the active send and the restarted host resumes disk history',async t=>{
  const {provider,spec}=fixture(t);const a=await provider.openSession(spec);
  const previous=JSON.parse((await a.send({prompt:'save this turn'})).text);
  const pid=provider.child.pid;
  spec.pluginHooks={handlers:{onUserPromptSubmitted:()=>{provider.child.kill('SIGKILL');}}};
  await a.close();const crash=await provider.openSession(spec);
  await assert.rejects(crash.send({prompt:'interrupted'}),{code:'BOTKINS_SESSION_LOST'});
  const b=await provider.openSession({...spec,pluginHooks:undefined});
  const resumed=JSON.parse((await b.send({prompt:'continue'})).text);
  assert.notEqual(provider.child.pid,pid);assert.ok(resumed.history>previous.history);
});

test('main refuses a tool outside the turn even with the current lease',async t=>{
  const {provider,spec}=fixture(t);let checked=false;
  spec.pluginHooks={handlers:{onUserPromptSubmitted:async()=>{
    const s=provider.live.get(spec.sessionId);
    await assert.rejects(provider.receive(provider.peer,'call',{id:s.id,lease:s.lease,turn:s.turn.lease,args:{toolName:'bogus'}},new AbortController().signal),/unavailable/);checked=true;
  }}};
  const a=await provider.openSession(spec);await a.send({prompt:'hi'});assert.ok(checked);
});

test('malformed and unknown IPC frames disconnect and reject pending requests',async()=>{
  for(const raw of ['{bad json','{"kind":"request","id":4,"method":"unknown","params":{}}']) {
    const input=new PassThrough(),output=new PassThrough();const peer=connect(input,output,'main',()=>assert.fail('unexpected dispatch'));
    const pending=peer.request('warm',{});input.write(raw+'\n');await assert.rejects(pending,{code:'BOTKINS_SESSION_LOST'});
  }
});

test('cold plan reads check the folder',async t=>{
  const {provider,spec}=fixture(t);provider.sessions.set('chat',{folder:'other',plan:{rows:[{id:'private'}]}});
  assert.equal(await (await provider.openSession(spec)).todos(),null);
});

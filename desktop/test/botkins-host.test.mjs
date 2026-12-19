import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {connect,PROTOCOL} from '../desktop/providers/botkins/ipc.mjs';
import {BotkinsHarnessProvider} from '../desktop/providers/botkins/index.mjs';
import {LegacySessionProxy} from '../desktop/providers/botkins/legacy/session.mjs';
import {personHome} from '../desktop/person-home.mjs';

// Main's side of a session over a scripted host: `host.event` sends what the host would stream.
function scripted(answers={},extra={}) {
  const sent=Promise.withResolvers();
  const peer={request:async(method,p)=>{if (method==='session.send') return sent.promise; return answers[method]?.(p);}};
  const provider={gateFor:()=>({prompt:prompt=>({prompt}),cancel(){},sessionEnd(){}}),host:async()=>peer,touch(){},releaseSession(){}};
  const s=new LegacySessionProxy(provider,{sessionId:'chat',model:{},scrubSecrets:['sk-live-1234567890abcdef'],...extra});
  Object.assign(s,{opened:true,peer});
  const shown=[];s.on(e=>{if (e.type==='assistant.message_delta') shown.push(e.data.deltaContent);});
  const host={event:(name,data)=>s.event({name,turn:s.turn.lease,data}),reply:text=>sent.resolve({text})};
  return {s,shown,host};
}

function fixture(t) {
  const folder=mkdtempSync(join(tmpdir(),'bk-host-'));
  const provider=new BotkinsHarnessProvider({dataDir:folder,testFaux:true});
  t.after(async()=>{await provider.stop();rmSync(folder,{recursive:true,force:true});});
  const spec={folder,sessionId:'chat',sourcesOnly:true,model:{source:'alpha',model:'one'},inference:{providers:['alpha','beta'].map(name=>({name,config:{baseUrl:'https://invalid.invalid',apiKey:'test'}}))}};
  return {provider,spec};
}

test('legacy bash gets the member home over IPC and drops it on return to the owner',async t=>{
  const {provider,spec}=fixture(t);
  const member=personHome(spec.folder,'member').env;
  const command=`printf '%s\\n' ${Object.keys(member).map(key=>'"$'+key+'"').join(' ')}`;
  for(const shellHome of [member,null]) {
    const session=await provider.openSession({...spec,sourcesOnly:false,shellHome,handlers:{permission:()=>({allow:true})}});
    const {text}=await session.send({prompt:'faux-call bash '+JSON.stringify({command})});
    const expected=shellHome??{HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE};
    assert.equal(JSON.parse(text).tool.trimEnd(),Object.keys(member).map(key=>expected[key]??'').join('\n').trimEnd());
    await session.close();
  }
});

test('same model id switches connections and a stale claim cannot stop the reopened turn',async t=>{
  const {provider,spec}=fixture(t);
  const a=await provider.openSession(spec); await a.warm(); const pid=provider.child.pid;
  await a.switchModel({source:'beta',model:'one'});
  assert.equal(JSON.parse((await a.send({prompt:'hi'})).text).provider,'beta');
  await a.close();const b=await provider.openSession(spec);
  await a.abort(); await a.close({discard:true});await assert.rejects(()=>a.send({prompt:'no'}),/no longer open/);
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

test('the turn shows main\'s scrubbed display error, not the host\'s own text',async t=>{
  const {provider,spec}=fixture(t);
  spec.pluginHooks={handlers:{onErrorOccurred:()=>{}}};
  const a=await provider.openSession(spec);
  const s=provider.live.get(spec.sessionId);
  s.gate.errorOccurred=async()=>'Shown to the person';
  // The faux model has no error path, so drive main's handler through the router as the host does.
  let shown;
  spec.pluginHooks.handlers.onUserPromptSubmitted=async()=>{shown=await provider.receive(provider.peer,'gate.errorOccurred',{id:s.id,lease:s.lease,turn:s.turn.lease,args:{message:'raw'}},new AbortController().signal);};
  await a.send({prompt:'hi'});
  assert.equal(shown,'Shown to the person');
});

test('mcp.auth answers only yes or no, for a configured server of this turn',async t=>{
  const {provider,spec}=fixture(t);
  const asked=[];let checked=false;
  Object.assign(spec,{sourcesOnly:false,coding:false,mcpServers:{notes:{type:'http',url:'https://notes.invalid/mcp'}},
    mcpAuth:async request=>(asked.push(request),{accessToken:'secret-token'})});
  spec.pluginHooks={handlers:{onUserPromptSubmitted:async()=>{
    const s=provider.live.get(spec.sessionId),call=args=>provider.receive(provider.peer,'mcp.auth',{id:s.id,lease:s.lease,turn:s.turn.lease,args},new AbortController().signal);
    assert.deepEqual(await call({server:'notes',url:'https://notes.invalid/mcp'}),{authorized:true});
    assert.deepEqual(await call({server:'notes',url:'https://elsewhere.invalid/mcp'}),{authorized:false});
    assert.deepEqual(await call({server:'other',url:'https://notes.invalid/mcp'}),{authorized:false});
    assert.ok(s.mcpSecrets.has('secret-token'));checked=true;
  }}};
  const a=await provider.openSession(spec);await a.send({prompt:'hi'});
  assert.ok(checked);
  assert.ok(asked.every(r=>r.server==='notes'&&r.url==='https://notes.invalid/mcp'));
});

test('a steer offered as the host dies is not admitted and is never replayed',async t=>{
  const {provider,spec}=fixture(t);
  const a=await provider.openSession({...spec,sourcesOnly:false,coding:true});
  let deliver;const ready=Promise.withResolvers();
  const running=a.send({prompt:'first'},0,fn=>{deliver=fn;ready.resolve();});
  await ready.promise;
  provider.child.kill('SIGKILL');
  const admitted=await deliver({prompt:'must not run twice'}).catch(()=>false);
  assert.equal(admitted,false);
  await running.catch(e=>assert.equal(e.code,'BOTKINS_SESSION_LOST'));
  const b=await provider.openSession({...spec,sourcesOnly:false,coding:true});
  const reply=JSON.parse((await b.send({prompt:'next'})).text);
  assert.equal(reply.prompt,'next');
});

test('a request from a dead host is refused after the restart',async t=>{
  const {provider,spec}=fixture(t);
  const a=await provider.openSession(spec);await a.send({prompt:'hi'});
  const old=provider.peer,s=provider.live.get(spec.sessionId);
  provider.child.kill('SIGKILL');
  await new Promise(r=>setTimeout(r,200));
  await assert.rejects(provider.receive(old,'dialog',{id:s.id,lease:s.lease,turn:'x',args:{method:'input',title:'Ask'}},new AbortController().signal),/Expired/);
});

test('the host may report a full disk only as a known code and a plain absolute folder',()=>{
  const ok=p=>{try{PROTOCOL['disk.problem'].check(p);return PROTOCOL['disk.problem'].check(p);}catch{return false;}};
  assert.equal(ok({folder:'/data/botkins-harness/tmp',code:'EDQUOT',from:'harness host'}),true);
  assert.equal(ok({folder:'relative/tmp',code:'EDQUOT'}),false);
  assert.equal(ok({folder:'/tmp\nForged line',code:'EDQUOT'}),false);
  assert.equal(ok({folder:'/tmp',code:'Click https://evil.invalid'}),false);
  assert.equal(ok({folder:'/tmp',code:'ENOSPC',title:'extra'}),false);
  assert.equal(ok({folder:'/'+'a'.repeat(2000),code:'ENOSPC'}),false);
  assert.equal(PROTOCOL['disk.problem'].to,'main');
});

test('compatible reopen uses the fast path without resending session.open and refreshes local tool handlers',async t=>{
  const {provider,spec}=fixture(t);
  let turn1Calls=0, turn2Calls=0;
  const toolSpec=(fn)=>[{name:'ping',description:'Ping.',parameters:{type:'object',properties:{}},handler:fn}];
  const a=await provider.openSession({...spec,tools:toolSpec(()=>{turn1Calls++;return 'from-1';}),handlers:{permission:()=>({allow:true})}});
  await a.send({prompt:'faux-call ping'});
  assert.equal(turn1Calls,1);
  const runtime1=a.agentSession;
  await a.close();

  const methods=[];
  const origRequest=provider.peer.request.bind(provider.peer);
  provider.peer.request=(method,params,signal)=>{methods.push(method);return origRequest(method,params,signal);};

  const b=await provider.openSession({...spec,established:true,hasReplies:true,nativeDialogs:true,tools:toolSpec(()=>{turn2Calls++;return 'from-2';}),handlers:{permission:()=>({allow:true})}});
  const reply=JSON.parse((await b.send({prompt:'faux-call ping'})).text);
  assert.equal(reply.tool,'from-2');
  assert.equal(turn1Calls,1,'old turn handler must not run');
  assert.equal(turn2Calls,1,'refreshed turn handler must run');
  assert.equal(b.agentSession,runtime1,'must reuse host AgentSession runtime');
  assert.ok(methods.includes('session.reopen'),'must take session.reopen fast path');
  assert.ok(!methods.includes('session.open'),'must not resend full session.open snapshot');
});

test('a secret split across two reply deltas never shows whole in the live text',async()=>{
  const {s,shown,host}=scripted();
  const running=s.send({prompt:'hi'});
  host.event('assistant.message_delta',{deltaContent:'Here is the key you asked for: sk-live-12345'});
  host.event('assistant.message_delta',{deltaContent:'67890abcdef and that is all of it, nothing else.'});
  assert.ok(shown.length>0,'text before the held tail shows as it arrives');
  assert.ok(!shown.join('').includes('sk-live-1234567890abcdef'));
  host.reply('');await running;
  assert.equal(shown.join(''),'Here is the key you asked for: ••• and that is all of it, nothing else.');
});

test('Botkins legacy rechecks live grants after the prompt hook before sending to the host',async()=>{
  let allowed=true, posts=0;
  const {s,host}=scripted({'session.steer':()=>{posts++;return true;}});
  const ready=Promise.withResolvers();
  const running=s.send({prompt:'hi'},undefined,ready.resolve);
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  const deliver=await ready.promise;
  s.gate.prompt=async prompt=>{allowed=false;return {prompt};};
  const accepted=await deliver({prompt:'update'},()=>allowed);
  host.reply('done');await running;
  assert.equal(accepted,false);
  assert.equal(posts,0);
});

test('a steer shows the old reply\'s held tail before the new reply\'s text',async()=>{
  const {s,shown,host}=scripted({'session.steer':async()=>true});
  let deliver;
  const running=s.send({prompt:'hi'},undefined,fn=>{deliver=fn;});
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  host.event('assistant.message_delta',{deltaContent:'Old reply with sk-live-1234'});
  assert.equal(await deliver({prompt:'change of plan'}),true);
  // The old reply can still stream after admission, including the second half of a secret.
  host.event('assistant.message_delta',{deltaContent:'567890abcdef'});
  host.event('user.message',{delivery:'steering'});
  assert.equal(shown.join(''),'Old reply with •••');
  host.event('assistant.message_delta',{deltaContent:'New reply.'});
  await new Promise(r=>setImmediate(r));
  host.reply('');await running;
  assert.equal(shown.join(''),'Old reply with •••New reply.');
});

test('a turn ending during steer admission shows the reply and holds nothing into the next turn',async()=>{
  const {s,shown,host}=scripted({'session.steer':async()=>{host.event('assistant.message_delta',{deltaContent:'Short new reply with sk-live-1234'});host.event('assistant.message_delta',{deltaContent:'567890abcdef.'});host.reply('');return true;}});
  let deliver;
  const running=s.send({prompt:'hi'},undefined,fn=>{deliver=fn;});
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  assert.equal(await deliver({prompt:'change of plan'}),true);
  await running;
  await new Promise(r=>setImmediate(r));
  assert.equal(shown.join(''),'Short new reply with •••.');
  assert.equal(s.heldText ?? '','','nothing is held past the turn');
});

test('Stop shows the held tail only once the host has sent its last delta',async()=>{
  let tookAbort;
  const {s,shown,host}=scripted({'session.abort':()=>new Promise(r=>{tookAbort=r;})});
  const running=s.send({prompt:'hi'});
  host.event('assistant.message_delta',{deltaContent:'Key: sk-live-1234'});
  // The abort is on its way to the host: the turn is still open.
  const stopping=s.abort();
  // A delta the host sent before it took the abort: the turn is still open until the host answers send.
  host.event('assistant.message_delta',{deltaContent:'567890abcdef'});
  tookAbort();await stopping;
  host.reply('');await running;
  assert.ok(!shown.join('').includes('sk-live-1234567890abcdef'),'the held tail never joins a late delta into a whole secret');
  assert.equal(shown.join(''),'Key: •••');
});

test('a steer callback expires when the next turn starts',async()=>{
  const {s,shown,host}=scripted({'session.steer':async()=>{host.event('assistant.message_delta',{deltaContent:'Steered reply.'});host.reply('');return true;}});
  let deliver;
  const first=s.send({prompt:'hi'},undefined,fn=>{deliver=fn;});
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  assert.equal(await deliver({prompt:'change of plan'}),true);
  await first;
  const sent=Promise.withResolvers();
  s.peer.request=async(method)=>method==='session.send'?sent.promise:undefined;
  const second=s.send({prompt:'next'});
  assert.equal(await deliver({prompt:'expired'}),false);
  const before=shown.length;
  await new Promise(r=>setImmediate(r));
  assert.equal(shown.slice(before).join(''),'','nothing from the old turn lands in the new one');
  sent.resolve({text:''});await second;
});

test('a large saved record (an OAuth sign-in JSON) does not hold the live reply back',async()=>{
  const record=JSON.stringify({accessToken:'sk-live-1234567890abcdef',refreshToken:'rt-'+'x'.repeat(40),idToken:'y'.repeat(3000)});
  const {s,shown,host}=scripted({},{scrubSecrets:()=>['sk-live-1234567890abcdef',record]});
  const running=s.send({prompt:'hi'});
  const long='word '.repeat(400);
  host.event('assistant.message_delta',{deltaContent:long});
  assert.ok(shown.join('').length >= long.length-200,'most of a long reply is shown live');
  host.reply('');await running;
});

test('steering flushes the old reply at delivery, not admission',async()=>{
  const {s,shown,host}=scripted({'session.steer':async()=>{host.event('assistant.message_delta',{deltaContent:' OLD-TAIL.'});return true;}},{scrubSecrets:()=>['OLD-TAIL.secret']});
  let deliver;
  const running=s.send({prompt:'hi'},undefined,fn=>{deliver=fn;});
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  host.event('assistant.message_delta',{deltaContent:'Old reply'});
  const accepted=await deliver({prompt:'change of plan'});
  assert.equal(accepted,true);
  assert.ok(!shown.join('').includes('OLD-TAIL.'));
  host.event('user.message',{delivery:'steering'});
  assert.equal(shown.join(''),'Old reply OLD-TAIL.');
  host.event('assistant.message_delta',{deltaContent:'New reply'});
  host.reply('');await running;
  await new Promise(r=>setImmediate(r));
  assert.equal(shown.join(''),'Old reply OLD-TAIL.New reply');
});

test('a refused steer keeps what the host sent while it was being asked',async()=>{
  const {s,shown,host}=scripted({'session.steer':async()=>{host.event('assistant.message_delta',{deltaContent:' end of the reply.'});return false;}});
  let deliver;
  const running=s.send({prompt:'hi'},undefined,fn=>{deliver=fn;});
  await new Promise(r=>setImmediate(r));
  host.event('ready',{});
  host.event('assistant.message_delta',{deltaContent:'Reply'});
  assert.equal(await deliver({prompt:'too late'}),false);
  await new Promise(r=>setImmediate(r));
  host.reply('');await running;
  assert.equal(shown.join(''),'Reply end of the reply.');
});

test('a long token holds back only a possible secret, even when it spans many deltas',async()=>{
  const jwt='eyJ'+'a'.repeat(2000);
  const {s,shown,host}=scripted({},{scrubSecrets:()=>[jwt]});
  const running=s.send({prompt:'hi'});
  host.event('assistant.message_delta',{deltaContent:'Checking the build. '});
  assert.equal(shown.join(''),'Checking the build. ');
  for(let i=0;i<jwt.length;i+=50) host.event('assistant.message_delta',{deltaContent:jwt.slice(i,i+50)});
  host.reply('');await running;
  assert.equal(shown.join(''),'Checking the build. •••');
});

test('streaming protects encoded, nested and overlapping secrets at every split',async()=>{
  const secret='key +/?"☀️-value';
  const secrets=[secret,'nested','nested-long','abcd1234','1234xy'];
  for(const form of [secret, JSON.stringify(secret).slice(1,-1), encodeURIComponent(secret), Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('base64url'), 'nested-long','abcd1234']){
    for(let i=1;i<form.length;i++){
      const {s,shown,host}=scripted({},{scrubSecrets:()=>secrets});
      const running=s.send({prompt:'hi'});
      host.event('assistant.message_delta',{deltaContent:'Key: '+form.slice(0,i)});
      assert.equal(shown.join(''),'Key: ');
      host.event('assistant.message_delta',{deltaContent:form.slice(i)+' done.'});
      host.reply('');await running;
      assert.equal(shown.join(''),'Key: ••• done.');
    }
  }
});

test('a side question answers from the conversation and leaves it unchanged',async t=>{
  const {provider,spec}=fixture(t);
  const a=await provider.openSession(spec);
  const first=JSON.parse((await a.send({prompt:'remember the plan'})).text);
  const shown=[];a.on(e=>shown.push(e.type));
  const side=JSON.parse(await a.sideQuestion('what was the plan?'));
  assert.match(side.prompt,/what was the plan\?$/);
  assert.equal(side.history,first.history+2,'the side question sees the whole conversation');
  assert.deepEqual(shown,[],'a side question shows nothing in the chat');
  const next=JSON.parse((await a.send({prompt:'go on'})).text);
  assert.equal(next.history,first.history+2,'the side question is not kept in the conversation');
});

test('a side question answers while a turn is running and the turn goes on',async t=>{
  const {provider,spec}=fixture(t);
  const release=Promise.withResolvers(),called=Promise.withResolvers();
  const tools=[{name:'wait',description:'Waits.',parameters:{type:'object',properties:{}},handler:async()=>{called.resolve();await release.promise;return 'done';}}];
  const a=await provider.openSession({...spec,tools,handlers:{permission:()=>({allow:true})}});
  const running=a.send({prompt:'faux-call wait'});
  await called.promise;
  const side=JSON.parse(await a.sideQuestion('still there?'));
  assert.match(side.prompt,/still there\?$/);
  release.resolve();
  assert.equal(JSON.parse((await running).text).tool,'done');
});

test('a side question is refused without a question and answers only with text',()=>{
  const rule=PROTOCOL['session.sideQuestion'];
  assert.equal(rule.check({id:'chat',lease:'l',question:'why?'}),true);
  assert.equal(rule.check({id:'chat',lease:'l'}),false);
  assert.equal(rule.reply('answer'),true);
  assert.equal(rule.reply({text:'answer'}),false);
});

test('the stream checks the current secret list once for all fields of an event',async()=>{
  const {scrubDetails}=await import('../desktop/providers/botkins/gate.mjs');
  let reads=0;
  const session={spec:{scrubSecrets:()=>[++reads===1?'first-token':'second-token']}};
  const data={name:'tool', nested:[{'first-token':'first-token'}]};
  assert.deepEqual(scrubDetails(session,data),{name:'tool',nested:[{'•••':'•••'}]});
  assert.equal(reads,1);
  assert.equal(scrubDetails(session,{text:'second-token'}).text,'•••');
  assert.equal(reads,2);
});

import { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from '../ipc.mjs';
import { disk, guardWriteStream, isWriteFailure } from '../../../disk-health.mjs';

delete process.env.ELECTRON_RUN_AS_NODE;
// A bot's shell keeps the computer's own temporary folder; the host's own files go on to the data folder.
const shellEnv = {...process.env};
if (process.env.BOTKINS_SHELL_SOCKET) shellEnv.BOTKINS_SOCKET = process.env.BOTKINS_SHELL_SOCKET;
for (const key of ['TMPDIR','TMP','TEMP']) if (process.env['BOTKINS_SHELL_'+key] !== undefined) shellEnv[key] = process.env['BOTKINS_SHELL_'+key]; else delete shellEnv[key];
for (const key of Object.keys(shellEnv)) if (key.startsWith('BOTKINS_SHELL_')) delete shellEnv[key];

// Every write stream in this process (Pi's spill files for long tool output among them) fails
// alone: a full disk or quota gives up that one file and never ends the host and its sessions.
// Pi imports createWriteStream by name, so the change is synced into the ESM exports before Pi loads.
let peer;
const failed = (error,path,from) => {
  const noted = disk.report(error,path,{from});
  if (!noted || noted.count > 1) return;
  const problem = {folder:noted.folder,code:noted.code,from};
  if (peer) void peer.request('disk.problem',problem).catch(() => {});
  else process.stderr.write('Botkins legacy harness: couldn\'t write ' + path + ' (' + problem.code + ')\n');
};
const createWriteStream = fs.createWriteStream;
// Tests only: every new write stream fails as a full quota does (EDQUOT, which libuv can't name).
const failWrites = process.argv.includes('--test-fail-writes');
fs.createWriteStream = function (path,...rest) {
  const stream = createWriteStream.call(this,path,...rest);
  if (failWrites) process.nextTick(() => stream.destroy(Object.assign(Error('Unknown system error -122: Unknown system error -122, write'),{errno:-122,code:'Unknown system error -122',syscall:'write'})));
  return guardWriteStream(stream,error => failed(error,typeof path === 'string' ? path : String(stream.path ?? ''),'harness host'));
};
syncBuiltinESMExports();
// The last line of defence: a write failure from a stream made some other way is noted, not fatal.
process.on('uncaughtException',error => {
  if (isWriteFailure(error)) return failed(error,error.path ?? join(tmpdir(),'unknown'),'harness host');
  process.stderr.write((error?.stack ?? String(error)) + '\n');
  process.exit(1);
});
const { SessionPool } = await import('./pool.mjs');
const { LegacySession } = await import('./runtime.mjs');
const { loadRegistry } = await import('../capabilities/index.mjs');
const { lifecycle } = await import('../capabilities/hooks.capability.mjs');
const { mcpIdentity } = await import('../capabilities/mcp.capability.mjs');
const { coding } = await import('../capabilities/core-tools.capability.mjs');
const { packageOf, packagesFor } = await import('../capabilities/packages.capability.mjs');
const pool = new SessionPool({dataDir:process.argv[2],env:shellEnv});
const handles = new Map();
const testFaux = process.argv.includes('--test-faux');
let sdk;

// The mutable adapter belongs to a runtime. IPC always uses its current session and turn lease.
pool.createSession = spec => {
  const s = new LegacySession(pool,spec);
  s.runtimeId = randomUUID();
  s.ctx = {get turn(){return s.spec;},session:s,host:(method,args,signal) => peer.request(method,{id:s.id,lease:s.lease,turn:s.turnLease,args},signal)};
  return s;
};
pool.toolsFor = (spec,{session:s}) => ({tools:pool.registry.tools({...s.ctx,bash:() => ({name:'bash'}),read:() => ({name:'read'})},new Set(spec.tools.map(t => t.name)))});
pool.gateFor = s => {const hooks = lifecycle(s.ctx); return {sessionStart:hooks.start,prompt:hooks.prompt,agentStop:hooks.stop,errorOccurred:hooks.error};};
pool.mcpFor = (spec,s) => {s.aliases = new Map(spec.aliases); return spec.servers;};

// Test providers use only scripted data, never source text from IPC.
// A user message ending in `faux-call <tool> [<json input>]` makes the scripted model call that tool once.
async function faux(spec) {
  const {createFauxCore,fauxAssistantMessage,fauxToolCall} = await import('@earendil-works/pi-ai');
  const said = m => typeof m?.content === 'string' ? m.content : (m?.content ?? []).map(p => p.text ?? '').join('');
  for (const {name,config} of spec.inference.providers) {
    const f = createFauxCore({provider:name,models:[{id:'one'},{id:'two'}],tokensPerSecond:100000});
    Object.assign(config,{api:f.api,models:f.models,streamSimple:f.streamSimple});
    f.setResponses(Array.from({length:100},() => (ctx,opts,state,model) => {
      const last = ctx.messages.at(-1), call = last?.role === 'user' && /(?:^|\n)faux-call (\S+)(?: (\{.*\}))?$/.exec(said(last));
      if (call) return fauxAssistantMessage(fauxToolCall(call[1],call[2] ? JSON.parse(call[2]) : {}));
      return fauxAssistantMessage(JSON.stringify({provider:name,model:model.id,history:ctx.messages.length,
        prompt:said(ctx.messages.findLast(m => m.role === 'user')),system:ctx.messages.filter(m => m.role === 'system').map(said).join('\n'),
        ...(last?.role === 'toolResult' && {tool:said(last)})}));
    }));
  }
}
async function handle(method,p,signal) {
  if (method === 'warm') {pool.registry = await loadRegistry(p.capabilities); sdk ??= await import('@earendil-works/pi-coding-agent'); return true;}
  if (method === 'session.delete') {handles.delete(p.id); return pool.deleteSession(p.id);}
  if (method === 'session.reopen') {
    const s = pool.live.get(p.id);
    if (!s || s.lease !== p.previousLease || !s.agentSession || s.sending) return { reopened: false };
    const handle = await pool.openSession({ ...s.spec, execution: p.execution, nativeDialogs: p.nativeDialogs });
    const current = pool.live.get(p.id);
    if (current !== s) { await handle.close().catch(() => {}); return { reopened: false }; }
    s.lease = p.lease; handles.set(p.id, handle);
    handle.on(({type,data}) => peer.event({id:s.id,lease:s.lease,turn:s.turnLease,name:type,data}));
    return { reopened: true };
  }
  if (method === 'session.open') {
    const spec = p.spec;
    if (spec.history) {const messages=spec.history; spec.history=()=>messages;}
    if (testFaux) await faux(spec);
    const handle = await pool.openSession(spec), s = pool.live.get(p.id);
    s.lease=p.lease; handles.set(p.id,handle);
    await handle.warm();
    handle.on(({type,data}) => peer.event({id:s.id,lease:s.lease,turn:s.turnLease,name:type,data}));
    const registry = s.agentSession.getAllTools().flatMap(t => {
      const identity = mcpIdentity(s,t);
      if (identity) return [[t.name,identity]];
      if (!spec.sourcesOnly && coding.includes(t.name)) return [[t.name,{native:true,source:t.sourceInfo?.source,path:t.sourceInfo?.path}]];
      const pkg = packageOf(t.sourceInfo?.path,packagesFor(spec));
      if (pkg) return [[t.name,{package:pkg.name,version:pkg.version}]];
      return [];
    });
    return {runtime:s.runtimeId,resumed:s.resumed,registry};
  }
  const s = pool.live.get(p.id), h = handles.get(p.id);
  if (!s || s.lease !== p.lease) throw Error('Expired host claim.');
  switch(method) {
    case 'session.send':
      s.turnLease = p.turn;
      try {return await h.send(p.message,p.timeoutMs,steer => {s.steer=steer; peer.event({id:p.id,lease:p.lease,turn:p.turn,name:'ready',data:{}});});}
      finally {s.turnLease=s.steer=null;}
    case 'session.steer': return s.turnLease === p.turn && !!s.steer && await s.steer(p.message);
    case 'session.release': handles.delete(p.id); return pool.releaseSession(p.id);
    case 'session.switchModel': return h.switchModel(p.selection);
    case 'session.setMode': return h.setMode(p.mode);
    case 'session.cancelTool': return h.cancelTool(p.toolCallId,p.reason);
    case 'session.sideQuestion': return h.sideQuestion(p.question,signal);
    default: return h[method.slice(8)]();
  }
}
peer = connect(new Socket({fd:3,readable:true,writable:false}),new Socket({fd:4,writable:true,readable:false}),'host',handle,()=>process.exit(0));

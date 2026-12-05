import { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { connect } from '../ipc.mjs';

delete process.env.ELECTRON_RUN_AS_NODE;
const { SessionPool } = await import('./pool.mjs');
const { BotkinsHarnessSession } = await import('./runtime.mjs');
const { loadRegistry } = await import('../capabilities/index.mjs');
const { lifecycle } = await import('../capabilities/hooks.capability.mjs');
const { mcpIdentity } = await import('../capabilities/mcp.capability.mjs');
const { coding } = await import('../capabilities/core-tools.capability.mjs');
const { packageOf, packagesFor } = await import('../capabilities/packages.capability.mjs');
const pool = new SessionPool({dataDir:process.argv[2]});
const handles = new Map();
const testFaux = process.argv.includes('--test-faux');
let sdk;

// The mutable adapter belongs to a runtime. IPC always uses its current session and turn lease.
pool.createSession = spec => {
  const s = new BotkinsHarnessSession(pool,spec);
  s.runtimeId = randomUUID();
  s.ctx = {get turn(){return s.spec;},session:s,host:(method,args,signal) => peer.request(method,{id:s.id,lease:s.lease,turn:s.turnLease,args},signal)};
  return s;
};
pool.toolsFor = (spec,{session:s}) => ({tools:pool.registry.tools({...s.ctx,bash:() => ({name:'bash'})},new Set(spec.tools.map(t => t.name)))});
pool.gateFor = s => {const hooks = lifecycle(s.ctx); return {sessionStart:hooks.start,prompt:hooks.prompt,agentStop:hooks.stop,errorOccurred:hooks.error};};
pool.mcpFor = (spec,s) => {s.aliases = new Map(spec.aliases); return spec.servers;};

// Test providers use only scripted data, never source text from IPC.
// A user message ending in `faux-call <tool>` makes the scripted model call that tool once.
async function faux(spec) {
  const {createFauxCore,fauxAssistantMessage,fauxToolCall} = await import('@earendil-works/pi-ai');
  const said = m => typeof m?.content === 'string' ? m.content : (m?.content ?? []).map(p => p.text ?? '').join('');
  for (const {name,config} of spec.inference.providers) {
    const f = createFauxCore({provider:name,models:[{id:'one'},{id:'two'}],tokensPerSecond:100000});
    Object.assign(config,{api:f.api,models:f.models,streamSimple:f.streamSimple});
    f.setResponses(Array.from({length:100},() => (ctx,opts,state,model) => {
      const last = ctx.messages.at(-1), call = last?.role === 'user' && /(?:^|\n)faux-call (\S+)$/.exec(said(last));
      if (call) return fauxAssistantMessage(fauxToolCall(call[1],{}));
      return fauxAssistantMessage(JSON.stringify({provider:name,model:model.id,history:ctx.messages.length,
        prompt:said(ctx.messages.findLast(m => m.role === 'user')),system:ctx.messages.filter(m => m.role === 'system').map(said).join('\n'),
        ...(last?.role === 'toolResult' && {tool:said(last)})}));
    }));
  }
}
async function handle(method,p) {
  if (method === 'warm') {pool.registry = await loadRegistry(p.capabilities); sdk ??= await import('@earendil-works/pi-coding-agent'); return true;}
  if (method === 'session.delete') {handles.delete(p.id); return pool.deleteSession(p.id);}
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
    case 'session.sideQuestion': return h.sideQuestion(p.question);
    default: return h[method.slice(8)]();
  }
}
const peer = connect(new Socket({fd:3,readable:true,writable:false}),new Socket({fd:4,writable:true,readable:false}),'host',handle,()=>process.exit(0));

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.length > 0;
const session = p => object(p) && text(p.id) && text(p.lease);
const turn = p => session(p) && text(p.turn);
const message = x => object(x) && typeof x.prompt === 'string' && [x.images,x.attachments].every(a => a === undefined || Array.isArray(a));
const empty = x => x === undefined || x === null;
const toolArgs = a => text(a.toolName) && text(a.toolCallId) && object(a.input);
const result = x => object(x) && Array.isArray(x.content);
const eventNames = new Set(['ready','assistant.message_delta','assistant.reasoning_delta','assistant.usage','session.usage_info','user.message','session.compaction_complete','assistant.intent','tool.execution_start','tool.execution_partial_result','tool.execution_complete','turn.timing']);
// A timing event carries only times, by the names of the phases it has (desktop/turn-timing.mjs), and
// with the first request three counts of its tool schemas (desktop/tool-schema-size.mjs).
const count = n => Number.isInteger(n) && n >= 0;
const schemaSize = x => x === undefined || (object(x) && Object.keys(x).length === 3 && count(x.tools) && count(x.chars) && count(x.tokens));
const timing = d => object(d.phases) && Object.entries(d.phases).every(([k,v]) => ['host','session','request','response'].includes(k) && Number.isFinite(v)) && schemaSize(d.toolSchema);
const diskFolder = x => text(x) && x.length <= 1024 && /^(?:\/|[A-Za-z]:\\)/.test(x) && !/[\u0000-\u001f\u007f]/.test(x);
export const MAX_BYTES = 32 * 1024 * 1024;
export const DIALOG_METHODS = new Set(['select','input','editor','confirm','form']);
// A dialog answer has exactly one of Pi's shapes, so the host can't read anything else from it.
export const dialogAnswer = x => object(x) && Object.keys(x).length === 1 && (x.cancelled === true || typeof x.value === 'string' || typeof x.confirmed === 'boolean' || object(x.data));
const packages = x => x === undefined || (Array.isArray(x) && x.every(p => object(p) && text(p.name) && typeof p.version === 'string' && text(p.path)));

// Each entry names the receiver and validates the request before dispatch.
export const PROTOCOL = Object.freeze(Object.fromEntries([
  ['warm', 'host', p => object(p) && (!p.capabilities || Array.isArray(p.capabilities)), x => x === true],
  ['session.open', 'host', p => session(p) && object(p.spec) && p.spec.sessionId === p.id && object(p.spec.model) && Array.isArray(p.spec.tools) && packages(p.spec.packages), x => object(x) && text(x.runtime) && Array.isArray(x.registry) && x.registry.every(r => Array.isArray(r) && text(r[0]) && object(r[1]))],
  ['session.reopen', 'host', p => session(p) && text(p.previousLease) && typeof p.nativeDialogs === 'boolean', x => object(x) && typeof x.reopened === 'boolean'],
  ...['warm','abort','close','release','delete','compact','inventory','title'].map(k => ['session.' + k, 'host', session]),
  ['session.sideQuestion','host',p => session(p) && text(p.question),x => typeof x === 'string'],
  ...['send','steer'].map(k => ['session.' + k, 'host', p => turn(p) && message(p.message), k === 'send' ? x => object(x) && typeof x.text === 'string' : x => typeof x === 'boolean']),
  ['session.cancelTool','host',p => session(p) && text(p.toolCallId) && typeof p.reason === 'string',x => typeof x === 'boolean'],
  ['session.switchModel','host',p => session(p) && object(p.selection)], ['session.setMode','host',p => session(p) && text(p.mode)],
  ...['call','plan.set'].map(k => [k,'main',p => turn(p) && object(p.args) && toolArgs(p.args),result]),
  ...Object.entries({
    'gate.before': a => toolArgs(a) && (a.sourceInfo === undefined || object(a.sourceInfo)), 'gate.after': a => text(a.toolCallId) && text(a.toolName),
    'gate.prompt': a => typeof a.prompt === 'string', 'gate.sessionStart': a => typeof a.prompt === 'string',
    'gate.agentStop': object,
  }).map(([k,check]) => [k,'main',p => turn(p) && object(p.args) && check(p.args)]),
  ['gate.errorOccurred','main',p => turn(p) && object(p.args) && typeof p.args.message === 'string',x => typeof x === 'string'],
  ['dialog','main',p => turn(p) && object(p.args) && DIALOG_METHODS.has(p.args.method),dialogAnswer],
  // The token stays in the main process: the host learns only whether the server is signed in.
  ['mcp.auth','main',p => turn(p) && object(p.args) && text(p.args.server) && text(p.args.url),x => object(x) && Object.keys(x).length === 1 && typeof x.authorized === 'boolean'],
  // A folder the host couldn't write to (disk or quota full): no session's, so no lease. The host
  // runs Marketplace packages, so this is only a known code and an absolute path of printable text;
  // main measures the space itself and words the notice (desktop/disk-health.mjs).
  ['disk.problem','main',p => object(p) && Object.keys(p).every(k => ['folder','code','from'].includes(k)) && diskFolder(p.folder) && ['ENOSPC','EDQUOT','EIO'].includes(p.code) && (p.from === undefined || p.from === 'harness host'),x => x === true],
  ['event','main',p => session(p) && eventNames.has(p.name) && object(p.data) && (p.name !== 'turn.timing' || timing(p.data)) && (p.name !== 'assistant.intent' || typeof p.data.intent === 'string')],
].map(([name,to,check,reply]) => [name,{to,check,reply:reply ?? (() => true)}])));

// Frame UTF-8 bytes before decoding so split Unicode and overlong lines are handled safely.
export function connect(input, output, side, handle, onDeath = () => {}) {
  const pending = new Map(), running = new Map();
  let serial = 0, dead = false, parts = [], size = 0;
  const lost = () => Object.assign(Error('The Botkins harness host disconnected.'), {code:'BOTKINS_SESSION_LOST'});
  function close() {
    if (dead) return;
    dead = true;
    for (const p of pending.values()) p.reject(lost());
    for (const c of running.values()) c.abort();
    pending.clear(); running.clear(); input.destroy(); output.destroy(); onDeath();
  }
  function send(frame) {
    if (dead) throw lost();
    const b = Buffer.from(JSON.stringify(frame) + '\n');
    if (b.length > MAX_BYTES) throw Error('Harness message is too large.');
    output.write(b);
  }
  function validate(method,p,to) {
    const rule = Object.hasOwn(PROTOCOL,method) && PROTOCOL[method];
    if (!rule || rule.to !== to || !rule.check(p)) throw Error('Invalid harness method or arguments: ' + method);
  }
  async function receive(f) {
    if (!object(f) || !Number.isSafeInteger(f.id) || f.id < 1) throw Error('Invalid frame');
    if (f.kind === 'abort') return running.get(f.id)?.abort();
    if (f.kind === 'reply') {
      if (typeof f.ok !== 'boolean' || (!f.ok && typeof f.error !== 'string')) throw Error('Invalid reply');
      const p = pending.get(f.id); if (!p) return;
      if (f.ok && !PROTOCOL[p.method].reply(f.value)) throw Error('Invalid harness response.');
      pending.delete(f.id); return f.ok ? p.resolve(f.value) : p.reject(Object.assign(Error(f.error), {code:f.code}));
    }
    if (!['request','event'].includes(f.kind) || (f.kind === 'event') !== (f.method === 'event')) throw Error('Invalid frame');
    validate(f.method,f.params,side);
    if (f.kind === 'event') return handle(f.method,f.params);
    if (running.has(f.id)) throw Error('Duplicate request');
    const c = new AbortController(); running.set(f.id,c);
    try { const value = await handle(f.method,f.params,c.signal); if (!PROTOCOL[f.method].reply(value)) throw Error('Invalid harness response.'); send({kind:'reply',id:f.id,ok:true,value}); }
    catch (e) { if (!dead) send({kind:'reply',id:f.id,ok:false,error:String(e.message),code:e.code}); }
    finally { running.delete(f.id); }
  }
  input.on('data', chunk => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10,start), part = chunk.subarray(start,end < 0 ? chunk.length : end);
      size += part.length; if (size > MAX_BYTES) return close(); parts.push(part);
      if (end < 0) break;
      try { void receive(JSON.parse(Buffer.concat(parts,size))).catch(close); } catch { return close(); }
      parts = []; size = 0; start = end + 1;
    }
  });
  input.on('end',close).on('close',close).on('error',close); output.on('error',close);
  const to = side === 'host' ? 'main' : 'host';
  return {close, event(params) { validate('event',params,to); send({kind:'event',method:'event',params,id:++serial}); },
    async request(method,params,signal) {
      validate(method,params,to); signal?.throwIfAborted();
      const id = ++serial, p = {...Promise.withResolvers(),method};
      const abort = () => { if (pending.delete(id)) { if (!dead) send({kind:'abort',id}); p.reject(signal.reason); } };
      send({kind:'request',method,params,id}); pending.set(id,p); signal?.addEventListener('abort',abort,{once:true});
      try { return await p.promise; } finally { signal?.removeEventListener('abort',abort); }
    }};
}

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ProviderSession } from '../provider.mjs';
import { resolvePrompt } from '../commands.mjs';
import { transcriptContext } from '../sessions.mjs';
import { coding } from './capabilities/core-tools.capability.mjs';
import { skillSupport } from '../skills.mjs';
import { PLAN_INSTRUCTIONS,toTodoResult } from '../pi/plan.mjs';
import { scrubText,scrubDetails } from './gate.mjs';
import { closeMcp } from './mcp.mjs';
import { Admission } from './capabilities/steering.capability.mjs';

const facts = ['folder','coding','sourcesOnly','temporary','unattended','autonomous','instructions','context','cacheRetention','compaction','inference','model','sessionId','established','hasReplies','nativeDialogs','packages','maxOutputTokens'];
const declarations = tools => (tools ?? []).map(({name,description,parameters,defer}) => ({name,description,parameters,defer}));

// Owns workspace handlers, grant state and the current claim on a remote AgentSession.
export class BotkinsHarnessSession extends ProviderSession {
  interruptsForSteering = true;
  listeners = new Set();
  constructor(provider,spec) {
    super(); this.provider = provider; this.id = spec.sessionId; this.spec = spec; this.model = {...spec.model};
    this.lease = randomUUID(); this.gate = provider.gateFor(this);
  }
  compatible(spec) {
    return [...facts.filter(k => !['hasReplies','established','nativeDialogs'].includes(k)),'mcpServers','skills','plugins'].every(k => isDeepStrictEqual(spec[k],this.spec[k])) && isDeepStrictEqual(declarations(spec.tools),declarations(this.spec.tools));
  }
  async reopen(spec) {
    const prevLease = this.opened ? this.lease : null;
    const prevPeer = this.peer;
    this.closed = false; this.spec = spec; this.model = {...spec.model}; this.lease = randomUUID();
    this.handlers = spec.handlers;
    // Fast-path reopen: when the session is already open on the current host and compatible()
    // already verified that folder/model/tools/skills/mcp/inference/instructions/context match,
    // refresh local tool handlers and rebind the host lease without re-scanning skills,
    // re-projecting MCP servers, or shipping the full snapshot over IPC.
    if (prevLease && prevPeer && this.provider.peer === prevPeer && this.skills && this.offeredTools) {
      const {tools} = await this.provider.toolsFor(spec, {session:this, skills:this.skills, plan:this});
      this.tools = new Map(tools.map(t => [t.name,t]));
      this.gateSession ??= Object.create(this);
      this.gateSession.spec = {...spec, tools:this.offeredTools};
      this.gate.session = this.gateSession;
      try {
        const res = await this.peer.request('session.reopen', { id:this.id, lease:this.lease, previousLease:prevLease, nativeDialogs:!!spec.nativeDialogs });
        if (res.reopened) {
          this.opened = true;
          if (this.mode) await this.invoke('setMode',{mode:this.mode});
          return;
        }
      } catch {
        // Fall through to full open() on the next warm()/send().
      }
    }
    this.opened = false;
  }
  on(handler) { this.listeners.add(handler); return () => this.listeners.delete(handler); }
  emit(type,data) { for (const fn of this.listeners) fn({type,data}); }
  invoke(method, params = {}) { return this.peer.request('session.'+method,{id:this.id,lease:this.lease,...params}); }
  async warm() { if (!this.opened) await (this.starting ??= this.open().finally(() => {this.starting = null;})); }
  async open() {
    const {provider,spec} = this;
    this.peer = await provider.host();
    const skills = spec.sourcesOnly ? {list:[],instructions:'',tools:[]} : skillSupport(spec);
    this.skills = skills;
    const {tools} = await provider.toolsFor(spec,{session:this,skills,plan:this});
    this.tools = new Map(tools.map(t => [t.name,t]));
    const offered = tools.map(({name,label,parameters,description}) => ({name,label,parameters,description,family: name === 'update_plan' ? 'plan' : name === 'skill_read' ? 'skills' : 'botkins-tools'}));
    this.offeredTools = offered;
    const servers = await provider.mcpFor(spec,this);
    this.gateSession ??= Object.create(this);
    this.gateSession.spec = {...spec,tools:offered};
    this.handlers = spec.handlers;
    this.gate.session = this.gateSession;
    const snapshot = Object.fromEntries(facts.map(k => [k,spec[k]]));
    Object.assign(snapshot,{tools:offered,skillList:skills.list,aliases:[...this.aliases ?? []],servers,unavailable:Object.keys(spec.sourcesOnly ? {} : spec.mcpServers ?? {}).filter(n => ![...this.mcpRecords?.values() ?? []].some(r => isDeepStrictEqual(r,spec.mcpServers[n]))),
      instructions:(spec.instructions ?? '') + (this.tools.has('update_plan') ? '\n\n'+PLAN_INSTRUCTIONS+'\n\n' : '') + skills.instructions,
      historyText:spec.hasReplies && typeof spec.history === 'function' ? transcriptContext(spec) : undefined});
    const result = await this.invoke('open',{spec:snapshot});
    this.agentSession = result.runtime; this.resumed = result.resumed; this.registry = new Map();
    if (!spec.sourcesOnly) for (const [name,entry] of result.registry) {
      if (entry.server && this.mcpRecords?.has(entry.server) && typeof entry.tool === 'string') this.registry.set(name,{server:entry.server,tool:entry.tool});
      else if (coding.includes(name)) this.registry.set(name,{native:true,source:name === 'bash' || name === 'read' ? 'sdk' : 'builtin',path:name === 'bash' || name === 'read' ? `<sdk:${name}>` : 'builtin:'+name});
      // A package tool has no trusted approval metadata, so the gate always asks for it.
      else if ((spec.packages ?? []).some(p => p.name === entry.package && p.version === entry.version) && !this.tools.has(name)) this.registry.set(name,{package:entry.package,version:entry.version,managed:true});
    }
     this.opened = true;
    if (this.mode) await this.invoke('setMode',{mode:this.mode});
  }
  async send(message,timeoutMs,onReady) {
    if (this.sending) throw Error('This conversation is already working.');
    this.sending = true; this.stopRequested = false; this.sendDone = Promise.withResolvers();
    const turn = this.turn = {lease:randomUUID(),controller:new AbortController()};
    this.signal = turn.controller.signal;
    try {
      // The host process is ready once the session is open in it (desktop/turn-timing.mjs).
      await this.provider.host(); this.emit('turn.timing',{phases:{host:Date.now()}});
      await this.warm(); if (this.stopRequested || this.closed) return {text:''};
      turn.toolRegistry = this.registry;
      this.ready = () => onReady?.(async next => {
        if (this.turn !== turn || this.stopRequested || turn.admission) return false;
        const buffer = turn.admission = new Admission();
        this.gate.cancel(); this.dialogs?.stop(); this.spec.handlers?.cancelForSteer?.();
        let accepted = false;
        try { accepted = await this.invoke('steer',{turn:turn.lease,message:next}); return accepted; }
        finally {setImmediate(() => {if (turn.admission === buffer) delete turn.admission; buffer.finish(accepted,e => this.emit(e.name,e.data));});}
      });
      const reply = await this.invoke('send',{turn:turn.lease,message,timeoutMs});
      return {text:scrubText(this,reply.text)};
    } catch(e) {e.message = scrubText(this,e.message); throw e;}
    finally {
      turn.ended = true; this.gate.cancel(); this.dialogs?.stop(); turn.controller.abort(); this.turn = this.ready = null; this.sending = false; this.sendDone.resolve();
      if (this.stale) await this.provider.releaseSession(this.id,{expected:this}); else this.provider.touch(this);
    }
  }
  event(p) {
    if (!this.turn && p.name !== 'session.compaction_complete') return;
    if ((p.turn ?? null) !== (this.turn?.lease ?? null)) return;
    if (p.name === 'ready') return this.ready?.();
    const data = scrubDetails(this,p.data);
    if (this.turn?.admission) this.turn.admission.push({...p,data}); else this.emit(p.name,data);
  }
  async abort() { this.stopRequested = true; this.turn?.controller.abort(); this.gate.cancel(); this.dialogs?.stop(); if (this.opened) await this.invoke('abort'); }
  async close({discard=false} = {}) {
    this.closed = true; this.listeners.clear(); if (this.sending) await this.abort();
    if (discard || this.spec.temporary) await this.provider.releaseSession(this.id,{expected:this,busy:true});
    else if (this.opened) await this.invoke('close');
  }
  async release(reason='user_exit') { this.dialogs?.stop(); await this.starting?.catch(()=>{}); if (this.opened) await this.invoke('release').catch(()=>{}); await this.gate.sessionEnd(reason); await closeMcp(this); }
  async cancelTool(id,reason) { return !!this.turn && this.opened && await this.invoke('cancelTool',{toolCallId:id,reason}); }
  async switchModel(selection) { await this.warm(); await this.invoke('switchModel',{selection}); this.model = {...this.model,...selection}; }
  async currentModel() {return {model:this.model.model,reasoningEffort:this.model.reasoningEffort};}
  async setMode(mode) {this.mode = mode; if (this.opened) await this.invoke('setMode',{mode}); return true;}
  async setPlan(plan) {this.provider.sessions.set(this.id,{folder:this.spec.folder,plan:toTodoResult(plan)}); this.emit('session.todos_changed',{});}
  storedPlan() {const record = this.provider.sessions.get(this.id); return !this.spec.temporary && record?.folder === this.spec.folder ? record?.plan ?? null : null;}
  async todos() {return this.storedPlan();}
  async compact() {await this.warm(); await this.invoke('compact');}
  async inventory() {await this.warm(); return this.invoke('inventory');}
  resolvePrompt(prompt,run,chat,host) {return resolvePrompt(this,prompt,run,chat,host);}
  isAlive() {return !this.closed && (!this.peer || this.provider.peer === this.peer);}
}

import { spawnAgent as spawn } from '../../agent-work.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { electronNodeExecutable } from '../../electron-node.mjs';
import { cliEnv } from '../cli.mjs';
import { SessionPool } from './legacy/pool.mjs';
import { LegacySessionProxy } from './legacy/session.mjs';
import { loadRegistry } from './capabilities/index.mjs';
import { connect } from './ipc.mjs';
import { disk, sweepOld } from '../../disk-health.mjs';
import { tracked } from '../../stall-watch.mjs';
import { SessionStore } from '../sessions.mjs';
import { BRIDGE_PREFIX } from '../opencode/index.mjs';
import { botkinsContexts } from '../../harness/botkins-context.mjs';
import { DEFAULT_HARNESS_ENGINE, normalizeHarnessEngine } from '../../harness/engines.mjs';
export { LegacySessionProxy };
export const BOTKINS_ID = 'botkins';
const entry = fileURLToPath(new URL('./legacy/main.mjs',import.meta.url));

/**
 * The host's own temporary folder, on the data folder's disk: Pi spills long tool output there, and
 * a temporary folder in memory (tmpfs, often with a per-user quota) fills up and failed the host.
 * Files older than a day are removed when the host starts.
 */
export function hostTmp(dataDir, now = Date.now()) {
  const dir = join(dataDir, 'tmp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepOld(dir, { now });
  return dir;
}

/** The selected model's context window, from the session's connections, or undefined. */
function contextWindowOf(spec) {
  const config = spec.inference?.providers?.find(p => p.name === spec.model?.source)?.config;
  const window = config?.models?.find(m => m?.id === spec.model?.model)?.contextWindow;
  return Number.isFinite(window) && window > 0 ? window : undefined;
}

export { HARNESS_ENGINE_VALUES as ENGINES } from '../../harness/engines.mjs';

// The main process owns every handler and approval. Both engines use the same provider ID.
export class BotkinsHarnessProvider extends SessionPool {
  /**
   * @param options.engine  () => "botkins" | "legacy": the engine the person chose (settings.harnessEngine).
   * @param options.mainEngine    The Botkins harness (default/index.mjs BotkinsEngine), when this app has it.
   */
  constructor(options) {
    super({...options,store:'plans.json'});
    this.options = options;
    this.engine = options.engine ?? (() => DEFAULT_HARNESS_ENGINE);
    this.mainEngine = options.mainEngine ?? null;
    // Each Botkins session's settings the gateway fits its requests by, and what it changed in them
    // (harness/botkins-context.mjs). The app's own registry keeps each chat's in the data folder, so
    // a restart sends a conversation as it was last sent; a registry given by a test keeps its own.
    this.contexts = options.contexts ?? botkinsContexts;
    if (!options.contexts && this.mainEngine?.dataRoot) this.contexts.keepIn(join(this.mainEngine.dataRoot,'contexts'));
    // Which engine last ran each conversation: the other one's copy is then out of date.
    this.engines = new SessionStore(options.dataDir ? join(options.dataDir,'engines.json') : undefined);
    // A rename isn't a switch. Normalize before either forkSession or openSession can
    // discard a valid reference. The next SessionStore save persists all rows at once.
    for (const row of Object.values(this.engines.records)) {
      const engine = normalizeHarnessEngine(row?.engine);
      if (engine) row.engine = engine;
    }
    this.warnedPackages = false;
  }
  /**
   * The engine for the next session: "botkins" only when chosen and this app has it. Marketplace Pi
   * packages load only in the Botkins legacy harness's host, so while any is switched on every session
   * runs on Botkins legacy: a bot never silently loses a package's tools or commands. The choice is the
   * same for every chat (not per spec), so the window's own checks (workspace.mjs) agree with it,
   * and a change goes through the engine switch below, which rebuilds the chat from its transcript.
   */
  engineFor() {
    if (normalizeHarnessEngine(this.engine()) !== DEFAULT_HARNESS_ENGINE || !this.mainEngine) return 'legacy';
    if (!this.packagesFor({}).length) { this.warnedPackages = false; return 'botkins'; }
    if (!this.warnedPackages) console.warn('Botkins harness: Marketplace Pi packages are switched on, so sessions run on the Botkins legacy harness.');
    this.warnedPackages = true;
    return 'legacy';
  }
  /** Whether the Botkins harness is wired and downloadable on this platform/arch (sync check). */
  canDownloadBotkins() {
    return !!this.mainEngine?.canDownload?.();
  }
  /** Whether the Botkins harness is wired and either already verified locally or downloadable here. */
  async botkinsAvailable() {
    if (!this.mainEngine) return false;
    if (typeof this.mainEngine.isAvailable === 'function') return !!(await this.mainEngine.isAvailable().catch(() => false));
    return false;
  }
  createSession(spec) { return new LegacySessionProxy(this,spec); }
  /**
   * Marketplace Pi packages run only in the harness host. Their identity, version and folder are
   * part of the session spec, so a warm session restarts when one is switched on, off or updated.
   * A sources-only or restricted turn gets none.
   */
  packagesFor(spec) {
    const source = this.options.packages;
    if (spec.sourcesOnly || !source) return [];
    const active = source.active?.() ?? source.activePaths().map(path => ({name:path,version:'',path}));
    return active.map(({name,version,path}) => ({name,version,path}));
  }
  /**
   * Opens a session on the chosen engine. A conversation the other engine ran last starts its
   * engine's session again from Botkins' own transcript, so no turn is missing from it.
   * An open with no turn (no handlers: a prewarm, the "/" menu) never changes the engine that owns
   * the conversation and drops nothing: only a real turn does.
   */
  async openSession(spec) {
    const engine = this.engineFor();
    if (!spec.temporary && spec.sessionId && spec.handlers) {
      const last = this.engines.get(spec.sessionId)?.engine;
      if (last && last !== engine) {
        // To Botkins: its engine session begins anew, so what was kept for the old one (cleared results, meter lines) names nothing in it.
        if (engine === 'botkins') { await super.releaseSession(spec.sessionId,{busy:true}).catch(()=>{}); await this.mainEngine.releaseSession(spec.sessionId,{busy:true}).catch(()=>{}); this.mainEngine.sessions.delete(spec.sessionId); this.contexts?.delete(this.bridgeOf(spec.sessionId)); }
        // Back to Botkins legacy: its Pi session (plans.json here, sessions.json and the session file in
        // the host) is missing the Botkins turns, so all of it goes and the turn rebuilds from the transcript.
        else { await this.mainEngine?.releaseSession(spec.sessionId,{busy:true}).catch(()=>{}); await super.deleteSession(spec.sessionId); }
      }
      if (last !== engine) this.engines.set(spec.sessionId,{engine});
    }
    if (engine === 'botkins') {
      // The selected model's window sizes the engine's compaction keep and the gateway's micro-compaction.
      const contextWindow = contextWindowOf(spec);
      const session = await this.mainEngine.openSession(contextWindow && spec.compaction ? {...spec,compaction:{...spec.compaction,contextWindow}} : spec);
      if (session?.bridgeName) this.contexts?.set(session.bridgeName,{compaction:spec.compaction,contextWindow,...(spec.temporary && {temporary:true})});
      return session;
    }
    return super.openSession({...spec,packages:this.packagesFor(spec)});
  }
  /** The name a conversation's Botkins session goes by at the gateway (OpenCodeSession.bridgeName). */
  bridgeOf(id) { return BRIDGE_PREFIX + createHash('sha256').update(String(id)).digest('hex').slice(0,16); }
  async deleteSession(id) {
    await super.deleteSession(id);
    await this.mainEngine?.deleteSession(id).catch(()=>{});
    // After the Botkins session is gone: a request or tool result of a turn still ending would
    // otherwise write the deleted chat's kept state again (harness/botkins-context.mjs).
    this.contexts?.delete(this.bridgeOf(id));
    this.engines.delete(id);
  }
  async forkSession(id,options) {
    if (this.engines.get(id)?.engine !== 'botkins' || !this.mainEngine) return super.forkSession(id,options);
    const fork = await this.mainEngine.forkSession(id,options);
    if (fork) this.engines.set(fork,{engine:'botkins'});
    return fork;
  }
  // A release from outside reaches both engines. The pool's own (idle, capacity, stale) name the
  // Pi session they release (`expected`) and stay Pi's.
  async releaseSessions(options) {
    await Promise.all([super.releaseSessions(options),this.mainEngine?.releaseSessions(options)]);
  }
  async releaseSession(id,options={}) {
    if ('expected' in options) return super.releaseSession(id,options);
    await Promise.all([super.releaseSession(id,options),this.mainEngine?.releaseSession(id,options)]);
  }
  async version() { return this.engineFor() === 'botkins' ? this.mainEngine.version() : super.version(); }
  get description() { return 'Botkins runs the conversation and tools. Choose Botkins or Botkins legacy in Settings.'; }
  async locate() {return entry;}
  async host() {return this.peer ?? (this.launching ??= this.launch().finally(()=>{this.launching=null;}));}
  async launch() {
    this.registry ??= await loadRegistry(this.options.capabilities);
    const base = await cliEnv({},this.env);
    const env = Object.fromEntries(Object.entries(base).filter(([key]) => /^(path|home|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|temp|tmp|tmpdir|lang|lc_.*|shell)$/i.test(key)));
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    if (base.BOTKINS_SOCKET) env.BOTKINS_SHELL_SOCKET = base.BOTKINS_SOCKET;
    // A bot's shell keeps the computer's temporary folder; the host itself writes on the data folder's disk.
    for (const key of ['TMPDIR','TMP','TEMP']) if (env[key] !== undefined) env['BOTKINS_SHELL_'+key] = env[key];
    try {
      const tmp = hostTmp(this.options.dataDir);
      for (const key of process.platform === 'win32' ? ['TMP','TEMP'] : ['TMPDIR']) env[key] = tmp;
    } catch (error) {
      // The data folder can't take it either: the host keeps the computer's own folder.
      disk.report(error, join(this.options.dataDir, 'tmp') + '/', { from: 'harness host' });
    }
    const child = this.child = spawn(electronNodeExecutable(),[entry,this.options.dataDir,...(this.options.testFaux ? ['--test-faux'] : []),...(this.options.testFailWrites ? ['--test-fail-writes'] : [])],{env,stdio:['ignore','ignore','inherit','pipe','pipe'],windowsHide:true});
    const peer = connect(child.stdio[4],child.stdio[3],'main',(method,p,signal) => this.receive(peer,method,p,signal),()=>{
      child.kill(); if (this.peer !== peer) return;
      this.peer = null;
      for (const s of [...this.live.values()]) if (s.peer === peer) {
        this.live.delete(s.id); clearTimeout(s.idleTimer); s.closed=true; s.opened=false; s.turn?.controller.abort(); void s.release('complete').catch(()=>{});
      }
      if (!this.stopping) void this.host().catch(()=>{});
    });
    child.on('exit',peer.close).on('error',peer.close);
    try {await peer.request('warm',{capabilities:this.options.capabilities}); this.peer = peer; return peer;} catch(e) {peer.close(); throw e;}
  }
  async receive(peer,method,p,signal) {
    if (method === 'disk.problem') {disk.note({folder:p.folder,code:p.code,from:'harness host'}); return true;}
    const s = this.live.get(p.id);
    if (!s || s.peer !== peer || s.lease !== p.lease || s.closed) {if (method === 'event') return; throw Error('Expired session claim.');}
    if (method === 'event') return s.event(p);
    if (!s.turn || s.turn.lease !== p.turn || s.stopRequested || s.signal.aborted) throw Error('Expired turn.');
    const entry = this.registry.host.get(method);
    if (!entry || (entry.module.applies && !entry.module.applies(s.spec))) throw Error('Capability not available.');
    const args = {...p.args,sessionId:s.id,lease:p.turn};
    if (['call','plan.set','gate.before'].includes(method) && !s.tools.has(args.toolName) && !(method === 'gate.before' && s.registry.has(args.toolName))) throw Error('Tool unavailable in this turn.');
    signal.throwIfAborted();
    // A tool's name only (a fixed string from the registry), never its input: for the stall log.
    return tracked(method === 'call' ? 'tool:' + String(args.toolName).slice(0,60) : method, () => entry.fn(args,s,signal));
  }
  async warm({coding = false} = {}) {
    if (this.engineFor() === 'legacy') await this.host();
    else if (this.engineFor() === 'botkins') await this.mainEngine?.prewarm?.({coding});
  }
  /**
   * Whether a chat's session can be opened ahead of its next message at little cost: the Botkins
   * engine parks an opened session (no program of its own per conversation), and opening one
   * connects the bot's MCP servers in its folder. The workspace then opens the chats used last at launch.
   */
  warmsAhead() { return this.engineFor() === 'botkins'; }
  async deleteRemote(id) {await (await this.host()).request('session.delete',{id,lease:randomUUID()});}
  async stop() {this.stopping=true; try {await Promise.all([super.stop(),this.mainEngine?.stop()]); await this.launching?.catch(()=>{}); this.peer?.close();} finally {this.stopping=false;}}
}

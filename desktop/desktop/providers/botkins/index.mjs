import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { electronNodeExecutable } from '../../electron-node.mjs';
import { cliEnv } from '../cli.mjs';
import { SessionPool } from './host/pool.mjs';
import { BotkinsHarnessSession } from './session.mjs';
import { loadRegistry } from './capabilities/index.mjs';
import { connect } from './ipc.mjs';
import { disk } from '../../disk-health.mjs';
export { BotkinsHarnessSession };
export const BOTKINS_ID = 'botkins';
const entry = fileURLToPath(new URL('./host/main.mjs',import.meta.url));
const TMP_KEEP_MS = 24 * 60 * 60_000;

/**
 * The host's own temporary folder, on the data folder's disk: Pi spills long tool output there, and
 * a temporary folder in memory (tmpfs, often with a per-user quota) fills up and failed the host.
 * Files older than a day are removed when the host starts.
 */
export function hostTmp(dataDir, now = Date.now()) {
  const dir = join(dataDir, 'tmp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    try {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > TMP_KEEP_MS) rmSync(path, { recursive: true, force: true });
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return dir;
}

// One host owns SDK sessions. The main process owns every handler and approval.
export class BotkinsHarnessProvider extends SessionPool {
  constructor(options) { super({...options,store:'plans.json'}); this.options = options; }
  createSession(spec) { return new BotkinsHarnessSession(this,spec); }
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
  openSession(spec) { return super.openSession({...spec,packages:this.packagesFor(spec)}); }
  async locate() {return entry;}
  async host() {return this.peer ?? (this.launching ??= this.launch().finally(()=>{this.launching=null;}));}
  async launch() {
    this.registry ??= await loadRegistry(this.options.capabilities);
    const base = await cliEnv({},this.env);
    const env = Object.fromEntries(Object.entries(base).filter(([key]) => /^(path|home|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|temp|tmp|tmpdir|lang|lc_.*|shell)$/i.test(key)));
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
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
    return entry.fn(args,s,signal);
  }
  async warm() {await this.host();}
  async deleteRemote(id) {await (await this.host()).request('session.delete',{id,lease:randomUUID()});}
  async stop() {this.stopping=true; try {await super.stop(); await this.launching?.catch(()=>{}); this.peer?.close();} finally {this.stopping=false;}}
}

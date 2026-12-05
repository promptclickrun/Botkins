import { sep } from 'node:path';
import { defineCapability } from './index.mjs';

/**
 * Marketplace Pi packages. Main passes the reviewed packages that are switched on (name, version
 * and folder, from PiPackages.active()) in the session spec, and they are part of the warm key.
 * The host loads each folder as a Pi extension source, as Pi's `-e` does, so their code runs only
 * in the harness host. A sources-only or restricted turn gets none.
 */
export const packagesFor = spec => spec.sourcesOnly || !Array.isArray(spec.packages) ? [] : spec.packages;

/** The package a resource came from, by its path. Nothing outside a reviewed folder counts. */
export function packageOf(path, packages) {
  if (typeof path !== 'string') return null;
  return packages.find(p => path === p.path || path.startsWith(p.path.endsWith(sep) ? p.path : p.path + sep)) ?? null;
}

/** The tools the loaded packages registered, so the session can offer them. */
export function packageTools(loader, packages) {
  return loader.getExtensions().extensions.filter(e => packageOf(e.path, packages)).flatMap(e => [...e.tools.keys()]);
}

/** The "/" entries of what really loaded: package commands, prompt templates and skills. */
export function packageCommands(session) {
  const packages = packagesFor(session.spec);
  const agent = session.agentSession;
  if (!packages.length || !agent) return [];
  const own = info => !!packageOf(info?.path, packages);
  return [
    ...agent.extensionRunner.getRegisteredCommands().filter(c => own(c.sourceInfo)).map(c => ({ name: c.invocationName, description: c.description, kind: 'Command' })),
    ...agent.promptTemplates.filter(t => own(t.sourceInfo)).map(t => ({ name: t.name, description: t.description, kind: 'Command' })),
    ...agent.resourceLoader.getSkills().skills.filter(s => own(s.sourceInfo)).map(s => ({ name: 'skill:' + s.name, description: s.description, kind: 'Skill' })),
  ].filter(c => typeof c.name === 'string' && c.name);
}

/** Whether a prompt starts with a package's own command, so only then does Pi expand it. */
export function isPackageCommand(session, prompt) {
  const typed = /^\/(\S+)/.exec(prompt)?.[1];
  return !!typed && packageCommands(session).some(c => c.name === typed);
}

/** Adds package entries after Botkins' own, so a package can never take over a Botkins command. */
export function addPackageChoices(inventory, session) {
  const taken = new Set(inventory.choices.flatMap(c => [c.command, ...(c.aliases ?? [])]));
  for (const c of packageCommands(session)) {
    if (taken.has(c.name)) continue;
    taken.add(c.name);
    inventory.choices.push({ name: c.name, command: c.name, aliases: [], kind: c.kind, source: session.provider.name,
      description: String(c.description ?? '').split('\n')[0].slice(0, 300), duringTurn: false, native: true });
  }
  return inventory;
}

export default defineCapability({ id: 'packages', applies: t => !t.sourcesOnly });

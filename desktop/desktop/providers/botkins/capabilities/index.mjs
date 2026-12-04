/**
 * Agent contributions receive ctx.turn (serializable turn facts), ctx.session (the SDK
 * adapter), and ctx.host(method, args, signal?) returning a Promise for a main-side reply.
 * Main handlers receive (args, session), where session is the authoritative lease with
 * spec, handlers, gate and signal. Never use agent input as authority for these values.
 * tools(ctx) returns Pi tool definitions. extension(pi, ctx) installs SDK hooks.
 * events[name](event, ctx) returns Botkins events. inventory(ctx) returns menu entries.
 * applies(turn) can disable a module, never authorize a tool outside the turn allowlist.
 */
export function defineCapability(declaration) {
  if (!/^[a-z][a-z0-9-]*$/.test(declaration.id)) throw Error('Invalid capability id');
  return Object.freeze(declaration);
}

// Resolve only names supplied by the application, never project resources.
export const shipped = Object.freeze(['core-tools', 'botkins-tools', 'skills', 'plan', 'dialogs', 'mcp', 'packages', 'hooks', 'images', 'usage', 'steering', 'compaction', 'prompt']);
export async function loadRegistry(names = shipped) {
  if (names.some(name => !shipped.includes(name))) throw Error('Unknown capability');
  const modules = await Promise.all(names.map(async name => {
    const url = new URL(`./${name}.capability.mjs`,import.meta.url);
    try { return (await import(url)).default; }
    catch (error) {
      if (['dialogs','packages'].includes(name) && error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return null;
      throw error;
    }
  }));
  return createRegistry(modules.filter(Boolean));
}

export function createRegistry(modules) {
  const ids = new Set(), host = new Map(), events = new Map();
  function unique(map, key) { if (map.has(key)) throw Error(`Duplicate contribution: ${key}`); }
  for (const module of modules) {
    unique(ids, module.id); ids.add(module.id);
    for (const [map, contributions] of [[host, module.host], [events, module.events]]) {
      for (const [name, fn] of Object.entries(contributions || {})) {
        unique(map, name); map.set(name, { module, fn });
      }
    }
  }
  const active = turn => modules.filter(m => !m.applies || m.applies(turn));
  return { host, events, active, tools(ctx, allowed) {
    const tools = new Map();
    for (const m of active(ctx.turn)) for (const tool of m.tools?.(ctx) || []) {
      unique(tools, tool.name); tools.set(tool.name, tool);
    }
    return [...tools.values()].filter(tool => allowed.has(tool.name));
  } };
}

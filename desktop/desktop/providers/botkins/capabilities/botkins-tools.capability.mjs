import { defineCapability } from './index.mjs';

// The caller cannot substitute a different tool or arguments after approval.
export async function dispatch(args, session) {
  if (!session.gate.takeCall(args)) throw Error('No active tool grant.');
  const tool = session.tools.get(args.toolName);
  if (!tool) throw Error('Tool unavailable in this turn.');
  return tool.execute(args.toolCallId, args.input, session.signal);
}

export function remoteTools(ctx, family) {
  return ctx.turn.tools.filter(t => (t.family ?? 'botkins-tools') === family).map(t => ({ ...t,
    execute: (toolCallId,input,signal) => ctx.host(family === 'plan' ? 'plan.set' : 'call', { toolName:t.name,toolCallId,input },signal) }));
}
export default defineCapability({ id:'botkins-tools', tools:ctx => remoteTools(ctx,'botkins-tools'), host:{call:dispatch} });

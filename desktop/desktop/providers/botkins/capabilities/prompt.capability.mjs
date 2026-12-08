import { defineCapability } from './index.mjs';
import { botkinsHarnessPrompt } from '../prompt.mjs';

export function promptOptionsFor(session) {
  const spec = session?.spec ?? {};
  const model = session?.model ?? spec.model;
  return {
    model,
    coding: spec.coding,
    sourcesOnly: spec.sourcesOnly,
    unattended: Boolean(spec.unattended),
    autonomous: Boolean(spec.autonomous),
  };
}

export default defineCapability({
  id: 'prompt',
  extension(pi, ctx) {
    pi.on('before_agent_start', e => ({
      systemPrompt: botkinsHarnessPrompt(e.systemPrompt, ctx.session.instructions, promptOptionsFor(ctx.session)),
    }));
  },
});

import { defineCapability } from './index.mjs';
import { projectContext, sessionPrompt } from '../session-prompt.mjs';
import { restorePiPrompt } from '../../../harness/request-prompt.mjs';

/** Botkins legacy's SDK can add system content both before a turn and while encoding a request. */
export function promptHooks(pi, session) {
  let prompt;
  pi.on('before_agent_start', async () => {
    const spec = session.spec;
    const project = await projectContext(spec, session.provider?.agentDir).catch(() => "");
    prompt = sessionPrompt(spec, {
      legacy: true,
      model: session.model ?? spec.model,
      instructions: session.instructions,
      bridgeTools: session.tools?.values() ?? [],
      project,
    });
    return { systemPrompt: prompt };
  });
  pi.on('before_provider_request', (event, ctx) => restorePiPrompt(event, ctx, prompt, session.spec.outputSchema));
}

export default defineCapability({
  id: 'prompt',
  extension(pi, ctx) { promptHooks(pi, ctx.session); },
});

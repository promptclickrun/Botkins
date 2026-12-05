import { defineCapability } from './index.mjs';
import { botkinsHarnessPrompt } from '../prompt.mjs';
export default defineCapability({id:'prompt', extension(pi,ctx) { pi.on('before_agent_start',e => ({systemPrompt:botkinsHarnessPrompt(e.systemPrompt,ctx.session.instructions)})); }});

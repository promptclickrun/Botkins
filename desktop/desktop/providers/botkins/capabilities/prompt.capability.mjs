import { defineCapability } from './index.mjs';
import { botkinsPrompt } from '../../pi/extension-shared.mjs';
export default defineCapability({id:'prompt', extension(pi,ctx) { pi.on('before_agent_start',e => ({systemPrompt:botkinsPrompt(e.systemPrompt,ctx.session.instructions)})); }});

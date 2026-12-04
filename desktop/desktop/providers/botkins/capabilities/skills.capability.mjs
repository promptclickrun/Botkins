import { defineCapability } from './index.mjs';
import { remoteTools } from './botkins-tools.capability.mjs';
import { skillChoices } from '../../skills.mjs';
export default defineCapability({id:'skills', applies:t => !t.sourcesOnly, tools:ctx => remoteTools(ctx,'skills'), inventory:ctx => skillChoices(ctx.turn.skillList ?? [])});

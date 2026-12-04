import { defineCapability } from './index.mjs';
import { dispatch, remoteTools } from './botkins-tools.capability.mjs';
export default defineCapability({id:'plan', applies:t => !t.temporary && !t.sourcesOnly, tools:ctx => remoteTools(ctx,'plan'), host:{'plan.set':(args,s) => {
  if (args.toolName !== 'update_plan') throw Error('Invalid plan grant.');
  return dispatch(args,s);
}}});

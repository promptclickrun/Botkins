import { defineCapability } from './index.mjs';
export default defineCapability({id:'compaction', events:{compaction_end:() => [{type:'session.compaction_complete',data:{}}]}});

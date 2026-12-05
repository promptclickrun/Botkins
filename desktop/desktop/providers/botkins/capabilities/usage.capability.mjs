import { defineCapability } from './index.mjs';
import { usageData } from '../../provider.mjs';
export function usageEvents(usage, session) {
  const turn = session.turn;
  const data = usageData({...Object.fromEntries(['input','output','cacheRead','cacheWrite'].map(k => [k,usage[k] ?? 0])),model:session.model.model});
  if (!turn.reportedUsage && turn.firstTokenMs != null) data.firstTokenMs = turn.firstTokenMs;
  turn.reportedUsage = true;
  const currentTokens = usage.contextTokens ?? data.inputTokens + data.outputTokens + data.cacheReadTokens + data.cacheWriteTokens;
  const tokenLimit = session.agentSession.model?.contextWindow;
  return [{type:'assistant.usage',data}, ...(tokenLimit ? [{type:'session.usage_info',data:{currentTokens,tokenLimit}}] : [])];
}
export default defineCapability({id:'usage', events:{message_end:(e,ctx) => ctx.session.turn && e.message.role === 'assistant' && e.message.usage ? usageEvents(e.message.usage,ctx.session) : []}});

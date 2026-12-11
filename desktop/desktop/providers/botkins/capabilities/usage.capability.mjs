import { defineCapability } from './index.mjs';
import { usageData } from '../../provider.mjs';
import { resolveContextBreakdown } from '../../../tool-schema-size.mjs';
// One message_end is one model request: pricing/index.mjs prices each, with its 1-hour cache writes and the model that answered.
export function usageEvents(usage, session, message = {}) {
  const turn = session.turn;
  const data = usageData({...Object.fromEntries(['input','output','cacheRead','cacheWrite'].map(k => [k,usage[k] ?? 0])),...(usage.cacheWrite1h > 0 && {cacheWrite1h:usage.cacheWrite1h}),...(usage.cacheWrite5m > 0 && {cacheWrite5m:usage.cacheWrite5m}),model:session.model.model,...(message.responseModel && {resolvedModel:message.responseModel}),at:Date.now()});
  if (!turn.reportedUsage && turn.firstTokenMs != null) data.firstTokenMs = turn.firstTokenMs;
  turn.reportedUsage = true;
  const currentTokens = usage.contextTokens ?? data.inputTokens + data.outputTokens + data.cacheReadTokens + data.cacheWriteTokens;
  const tokenLimit = session.agentSession.model?.contextWindow;
  const breakdown = turn.contextBreakdown ? resolveContextBreakdown({ currentTokens, ...turn.contextBreakdown }) : null;
  const contextData = {
    currentTokens,
    tokenLimit,
    ...(breakdown && {
      systemTokens: breakdown.system,
      toolDefinitionsTokens: breakdown.tools,
      subagentDefinitionsTokens: breakdown.subagents,
      conversationTokens: breakdown.conversation,
      ...(breakdown.toolCount !== undefined && { toolCount: breakdown.toolCount }),
      ...(breakdown.subagentCount !== undefined && { subagentCount: breakdown.subagentCount }),
      ...(breakdown.messagesLength !== undefined && { messagesLength: breakdown.messagesLength }),
    }),
  };
  return [{type:'assistant.usage',data}, ...(tokenLimit ? [{type:'session.usage_info',data:contextData}] : [])];
}
export default defineCapability({id:'usage', events:{message_end:(e,ctx) => ctx.session.turn && e.message.role === 'assistant' && e.message.usage ? usageEvents(e.message.usage,ctx.session,e.message) : []}});

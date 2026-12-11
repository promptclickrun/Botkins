import { defineCapability } from './index.mjs';
import { payloadTools, requestContextBreakdown, requestToolSchema } from '../../../tool-schema-size.mjs';

/**
 * Tells the workspace when a turn's first model request went out and when its response began
 * (desktop/turn-timing.mjs), as a `turn.timing` event. Only the first of each per turn: a tool
 * call's follow-up request is part of the reply, not the wait before it. With the first request it
 * also tells the size of the tool schemas that request carries in full (desktop/tool-schema-size.mjs),
 * and on every request records the 4-way context breakdown estimate for `session.usage_info`.
 */
export function timingHooks(pi, session) {
  const mark = phase => {
    const turn = session.turn;
    if (!turn) return;
    turn.timed ??= new Set();
    if (turn.timed.has(phase)) return;
    turn.timed.add(phase);
    session.emit('turn.timing', { phases: { [phase]: Date.now() } });
  };
  pi.on('before_provider_request', event => {
    const first = session.turn && !session.turn.timed?.has('request');
    mark('request');
    const breakdown = requestContextBreakdown(event?.payload);
    if (breakdown && session.turn) session.turn.contextBreakdown = breakdown;
    // The tool schemas of the turn's first request as it is really sent ("prompt-size-v1").
    if (!first) return;
    const toolSchema = requestToolSchema(payloadTools(event?.payload));
    if (toolSchema) session.emit('turn.timing', { phases: {}, toolSchema });
  });
  pi.on('after_provider_response', () => { mark('response'); });
}
export default defineCapability({ id:'timing', extension(pi,ctx) { timingHooks(pi,ctx.session); } });

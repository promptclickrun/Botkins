import { defineCapability } from './index.mjs';

/**
 * Tells the workspace when a turn's first model request went out and when its response began
 * (desktop/turn-timing.mjs), as a `turn.timing` event. Only the first of each per turn: a tool
 * call's follow-up request is part of the reply, not the wait before it.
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
  pi.on('before_provider_request', () => { mark('request'); });
  pi.on('after_provider_response', () => { mark('response'); });
}
export default defineCapability({ id:'timing', extension(pi,ctx) { timingHooks(pi,ctx.session); } });

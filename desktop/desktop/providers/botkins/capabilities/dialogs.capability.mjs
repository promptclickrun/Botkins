import { randomUUID } from 'node:crypto';
import { defineCapability } from './index.mjs';
import { DIALOG_METHODS, dialogAnswer } from '../ipc.mjs';

const cancelled = { cancelled: true };
const text = value => typeof value === 'string' && value.length <= 64000;

/** The fields of a dialog request that main reads. Anything else the host sends is dropped. */
export function dialogRequest(args) {
  if (!args || !DIALOG_METHODS.has(args.method)) return null;
  const request = { method: args.method };
  for (const key of ['title', 'message', 'placeholder', 'prefill', 'html']) if (text(args[key])) request[key] = args[key];
  if (Array.isArray(args.options)) request.options = args.options.slice(0, 101).map(option => text(option) ? option : '');
  if (args.secret === true) request.secret = true;
  if (typeof args.selectionMarker === 'string') request.selectionMarker = args.selectionMarker;
  return request;
}

/**
 * Main side. The router has already checked the session lease and that the request belongs to
 * the current turn. The id is made here, never taken from the host. The answer goes back only
 * while that same turn is the session's turn, and an aborted request (the host gave up, the SDK
 * signal fired, or the host died) cancels the person's card.
 */
export async function answerDialog(args, session, signal) {
  const request = dialogRequest(args);
  if (!request) return cancelled;
  // The dialog core reads the chat's interaction modules, which only the main process needs.
  const { DialogRequests } = await import('../../dialog-core.mjs');
  const dialogs = session.dialogs ??= new DialogRequests();
  const id = randomUUID();
  const turn = session.turn;
  let answer = cancelled;
  const stop = () => dialogs.cancel(id);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await dialogs.run(session, { ...request, id }, reply => { answer = reply; }, () => session.turn === turn && !signal?.aborted);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  return answer;
}

/**
 * Agent side. The SDK UI context the host binds for every Botkins session. Its select, input,
 * editor, confirm and form send a `dialog` request to main and resolve with Pi's own answer
 * shapes. Everything a terminal draws (status, widgets, themes) does nothing, as in Pi's RPC mode.
 */
export function dialogContext(ctx, base) {
  const ui = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base));
  const ask = async (request, opts, read, fallback) => {
    const controller = new AbortController();
    const pending = ctx.session.uiRequests ??= new Set();
    const abort = () => controller.abort();
    const timer = opts?.timeout > 0 ? setTimeout(abort, opts.timeout) : null;
    if (opts?.signal?.aborted) return fallback;
    opts?.signal?.addEventListener('abort', abort, { once: true });
    pending.add(controller);
    try {
      const answer = await ctx.host('dialog', request, controller.signal);
      return controller.signal.aborted || answer?.cancelled ? fallback : read(answer);
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', abort);
      pending.delete(controller);
    }
  };
  return Object.assign(ui, {
    select: (title, options, opts) => ask({ method: 'select', title, options }, opts, a => a.value, undefined),
    input: (title, placeholder, opts) => ask({ method: 'input', title, ...(placeholder && { placeholder }), ...(opts?.secret === true && { secret: true }) }, opts, a => a.value, undefined),
    editor: (title, prefill) => ask({ method: 'editor', title, ...(prefill && { prefill }) }, undefined, a => a.value, undefined),
    confirm: (title, message, opts) => ask({ method: 'confirm', title, message }, opts, a => a.confirmed === true, false),
    formDialog: (html, opts) => ask({ method: 'form', html }, opts, a => a.data ? { data: a.data } : undefined, undefined),
  });
}

/** Ends every dialog the host is waiting on for a session: Stop, a steer, the end of a turn, disposal. */
export function stopDialogs(session) {
  for (const controller of session.uiRequests ?? []) controller.abort();
  session.uiRequests?.clear();
}

export default defineCapability({
  id: 'dialogs',
  binding: (ctx, base) => ({ uiContext: dialogContext(ctx, base), mode: 'rpc' }),
  host: { dialog: answerDialog },
});

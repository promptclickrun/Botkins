// What the generators share: a call that records its answer or its refusal, as JSON.
export const here = new URL("../../../../../desktop/desktop/", import.meta.url).href;
export const load = (path) => import(here + path);

/** The clock every generated answer is made at. */
export const NOW = 1_700_000_000_000;
Date.now = () => NOW;

/** Runs `work`; the answer is `{ ok }` or `{ err }`. A thrown text that isn't an Error is kept as it is. */
export function record(work) {
  try {
    const value = work();
    return value === undefined ? { ok: null, undefined: true } : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { err: String(error?.message ?? error) };
  }
}

export async function recordAsync(work) {
  try {
    const value = await work();
    return value === undefined ? { ok: null, undefined: true } : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { err: String(error?.message ?? error) };
  }
}

/** A small deterministic random source, so a vector is the same every run. */
export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Whether a value holds half of a surrogate pair, which JSON written by Rust can't hold: JSON.stringify writes such a half as an escape. */
export const lone = (value) => /\\ud[89a-f][0-9a-f]{2}/i.test(JSON.stringify(value) ?? "");

import vm from "node:vm";
/** Runs a function of the JavaScript modules, giving up after a short time: `{ loops: true }` when it never ends. */
export function guarded(fn, ...args) {
  const context = vm.createContext({ fn, args });
  try {
    const value = new vm.Script("fn(...args)").runInContext(context, { timeout: 150 });
    return value === undefined ? { ok: null, undefined: true } : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    if (/timed out/.test(String(error?.message))) return { loops: true };
    return { err: String(error?.message ?? error) };
  }
}

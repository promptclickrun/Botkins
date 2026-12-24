// What the generators share: a call that records its answer or its refusal, as JSON.
export const here = new URL("../../../../../desktop/desktop/", import.meta.url).href;
export const load = (path) => import(here + path);

/** Runs `work`; the answer is `{ ok }` (left out when undefined) or `{ err }`. */
export function record(work) {
  try {
    const value = work();
    return value === undefined ? { ok: null, undefined: true } : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { err: String(error?.message ?? error) };
  }
}

export const ms = (text) => Date.parse(text);

// The state the windows show, as the shell holds it (rust/crates/bk-proto/src/shell.rs, STATE).
//
// The shell validates the patch and keeps a numbered base for new pages. Existing pages receive
// only the changes, over the same ordered channel as the live text. A patch
// is only taken on the state it was made for: one on any other base is refused, with the code BASE,
// so the host sends the whole again. The held state is never left half changed.
//
// This file imports nothing of Electron.
import { RpcError } from "./ipc.mjs";
import { applyList } from "../../shared/windowLists.mjs";

/** The code of the refusal of a patch that builds on a state the shell does not hold. */
export const BASE_GONE = "BASE";

const baseGone = (why) => new RpcError(`The window's state does not match: ${why}.`, BASE_GONE);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class ShellState {
  constructor() {
    this.state = null;
  }

  /** The number of the state held, or 0. */
  get seq() {
    return this.state?.seq ?? 0;
  }

  get held() {
    return this.state !== null;
  }

  /** Forgets everything: what the host builds on is no longer here. */
  clear() {
    this.state = null;
  }

  /**
   * Takes a patch. Throws a refusal with the code BASE, and changes nothing, when it builds on a
   * state the shell does not hold or a list it cannot complete.
   * @param patch { seq, base, set, gone, lists }
   * @returns the whole state now held.
   */
  apply(patch) {
    if (!isObject(patch) || !Number.isSafeInteger(patch.seq)) throw new RpcError("A state patch needs its number.", "INVALID");
    const base = patch.base ?? 0;
    if (base === 0 && !isObject(patch.set)) throw new RpcError("A whole state is an object.", "INVALID");
    if (base !== 0 && this.state?.seq !== base) throw baseGone(`it builds on ${base} and this holds ${this.seq}`);
    // Built beside the held state, and taken only when all of it worked. On no base it is all there is.
    const next = base === 0 ? {} : { ...this.state };
    for (const [name, value] of Object.entries(patch.set ?? {})) next[name] = value;
    for (const name of patch.gone ?? []) delete next[name];
    for (const [name, list] of Object.entries(patch.lists ?? {})) {
      if (!isObject(list) || ((base === 0 || list.order !== undefined) && !Array.isArray(list.order))) throw new RpcError(`The list ${name} needs its order.`, "INVALID");
      const items = applyList(next[name], list);
      if (!items) throw baseGone(`the list ${name} is incomplete`);
      next[name] = items;
    }
    next.seq = patch.seq;
    this.state = next;
    return next;
  }

  /** The whole state for a page: a new object, so a page holding an earlier one is not changed under it. */
  whole() {
    return this.state ? { ...this.state } : null;
  }
}

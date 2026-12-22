// What the golden generator shares: the contexts a call is made in, how a call is run and written down, and the search for good arguments.
// Every answer comes from the JavaScript in mobile/link-host, run as it is.
import { readFileSync } from "node:fs";
import { REMOTE_METHODS, remoteArgs } from "../../../../mobile/link-host/methods.mjs";
import { Failure } from "../../../../mobile/link-host/tools.mjs";

export const STATE = {
  tasks: [{ id: "t1", status: "later", attachments: [{ name: "old.png", path: "/uploads/dev1/old.png" }] }],
  bots: [{ id: "bot1", name: "Ada" }],
  team: { members: [{ id: "m1", name: "Mia" }], people: [{ id: "p1", name: "Pat" }] },
};
const uploads = { ownFile: (deviceId, path) => (deviceId === "dev1" && typeof path === "string" && path.startsWith("/uploads/dev1/") ? "/real" + path : undefined) };
const owner = { kind: "owner" };
const member = { kind: "member", memberId: "m1", name: "Mia" };
/** The contexts a call is made in. The Rust test builds the same ones from `contexts` in the golden file. */
export const CONTEXTS = {
  none: {},
  owner: { deviceId: "dev1", uploads, principal: owner, deviceKind: "phone", state: STATE },
  member: { deviceId: "dev1", uploads, principal: member, deviceKind: "phone", state: STATE },
  gadget: { deviceId: "dev1", uploads, principal: owner, deviceKind: "gadget", gadget: true, state: STATE },
  browser: { deviceId: "dev1", uploads, principal: owner, deviceKind: "browser", browser: true, state: STATE },
  stranger: { deviceId: "dev2", uploads, principal: owner, deviceKind: "desktop", state: STATE },
};
export const CONTEXT_NAMES = Object.keys(CONTEXTS);
export const contextsFile = () => ({ state: STATE, principals: { owner, member } });

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** One call, answered: `{ r }` with what it gives back (nothing for `undefined`), or `{ e }` with the sentence that refuses it (`f` when the JavaScript throws a Failure). */
export function run(target, args, context = "owner") {
  try {
    const out = target.call(clone(args), CONTEXTS[context]);
    // An answer that holds the time it was given has no one answer to replay.
    if (/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.test(JSON.stringify(out) ?? "") && !/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.test(JSON.stringify(args) ?? "")) return { t: 1 };
    return out === undefined ? { r: null, u: 1 } : { r: JSON.parse(JSON.stringify(out)) };
  } catch (error) {
    return error instanceof Failure ? { e: String(error.message), f: 1 } : { e: String(error?.message ?? error) };
  }
}
export const isError = (out) => out.e !== undefined || out.t === 1;
export const sign = (out) => (out.t ? "time" : isError(out) ? out.e + (out.f ? "\u0000f" : "") : "ok");
/** A call of the link by its wire name. */
export const wire = (method) => ({
  name: method,
  call: (args, context) => {
    // The link refuses what it does not carry before it reads a single argument (server.mjs).
    if (!REMOTE_METHODS.has(method)) throw new Error("That can't be done from a phone.");
    return remoteArgs(method, args, context);
  },
});

// ---------- the search for arguments a call accepts ----------

const NAMED = [
  [/(^|[a-z])Ids?$|^ids?$/, (n) => (/s$/.test(n) ? ["id1"] : "id1")],
  [/^(path|file|dir|folder|cwd|root|workspace|home)$|Path$|Dir$/, () => "/tmp/work"],
  [/url|uri|href|link$/i, () => "https://example.com/a"],
  [/^(enabled|on|allow\w*|is[A-Z]\w*|has[A-Z]\w*|force|replace|all|silent|pinned|archived|muted)$/, () => true],
  [/^(limit|count|max\w*|min\w*|size|days|hours|minutes|seconds|timeout\w*|ms|index|offset|page|n|from|to|since|until|at|ts|time\w*)$/i, () => 3],
  [/email/i, () => "a@b.co"],
  [/^(name|title|label|text|message|prompt|query|description|note|reason|content|summary|body|value|goal|objective|topic)$/, () => "hello"],
];
export const guess = (name) => {
  for (const [pattern, make] of NAMED) if (pattern.test(name)) return make(name);
  return /[a-z]s$/.test(name) && !/(ss|us|is)$/.test(name) ? [] : "x";
};
const CANDIDATES = (name) => [guess(name), "id1", "bot1", "123e4567-e89b-42d3-a456-426614174000", "hello", "x", "/tmp/work", "https://example.com/a", "/uploads/dev1/a.png", 3, 0, true, false, [], ["id1"], [{}], {}, { id: "id1" }, ["x"], null, "owner", "all", "1"];

/** Every short word the call's own source quotes: the choices a field may take. */
const POOL = [...new Set([...readFileSync(new URL("../../../../mobile/link-host/methods.mjs", import.meta.url), "utf8").matchAll(/["']([A-Za-z][\w.-]{0,23})["']/g)].map((m) => m[1]))];

const isObject = (v) => v !== null && typeof v === "object";
/** Wraps a value so every field read is logged by path. */
function watch(value, path, log) {
  if (!isObject(value)) return value;
  return new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === "string" && key !== "length" && key !== "constructor" && key !== "toJSON") {
        const next = path ? `${path}.${key}` : key;
        if (Object.hasOwn(target, key) || !(key in target) || target === value) log.add(next);
        return watch(Reflect.get(target, key, receiver), next, log);
      }
      return Reflect.get(target, key, receiver);
    },
  });
}
export function reads(target, args, context = "owner") {
  const log = new Set();
  try {
    target.call(watch(clone(args), "", log), CONTEXTS[context]);
  } catch {
    /* a refusal still read what it read */
  }
  return [...log].filter((p) => !/\.(\d+)\.(\d+)$/.test(p));
}

export const getAt = (root, path) => path.split(".").reduce((v, k) => (isObject(v) ? v[k] : undefined), root);
export function setAt(root, path, value) {
  const out = clone(root) ?? [];
  const keys = path.split(".");
  let at = out;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isObject(at[keys[i]])) at[keys[i]] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    at = at[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (value === undefined) {
    if (Array.isArray(at)) at.splice(Number(last), 1);
    else delete at[last];
  } else at[last] = value;
  return clone(out);
}

/** Looks for arguments the call accepts, collecting every distinct answer on the way. */
export function search(target, start, context, see) {
  let base = clone(start);
  const seen = new Set();
  const note = (args, out) => {
    see(args, out);
    return sign(out);
  };
  let out = run(target, base, context);
  seen.add(note(base, out));
  for (let round = 0; round < 40 && isError(out); round++) {
    let moved = false;
    const slots = base.length < 5 ? [String(base.length)] : [];
    for (const path of [...new Set([...reads(target, base, context), ...slots])]) {
      const name = path.split(".").pop();
      for (const candidate of [...CANDIDATES(name), ...(round < 30 ? POOL : [])]) {
        if (JSON.stringify(getAt(base, path)) === JSON.stringify(candidate)) continue;
        const trial = setAt(base, path, candidate);
        const result = run(target, trial, context);
        const key = note(trial, result);
        if (!isError(result) || !seen.has(key)) {
          seen.add(key);
          base = trial;
          out = result;
          moved = true;
          break;
        }
      }
      if (moved) break;
    }
    if (!moved) break;
  }
  return { base, out };
}

/** Fills in the fields a call reads and the arguments left out, each with the first guess that keeps it answering, so the limits of every optional field can be tried. */
export function fatten(target, start, context) {
  let base = clone(start);
  for (let round = 0; round < 6; round++) {
    let grew = false;
    for (const path of reads(target, base, context)) {
      const keys = path.split(".");
      const parent = keys.length > 1 ? getAt(base, keys.slice(0, -1).join(".")) : base;
      if (getAt(base, path) !== undefined || !isObject(parent) || Array.isArray(parent) || keys.at(-1) === "__proto__") continue;
      for (const candidate of CANDIDATES(keys.at(-1))) {
        const trial = setAt(base, path, candidate);
        if (!isError(run(target, trial, context))) {
          base = trial;
          grew = true;
          break;
        }
      }
    }
    if (!grew) break;
  }
  return base;
}

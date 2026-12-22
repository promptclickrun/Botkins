// Helpers of the golden generators.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(join(host, name));
export const hostDir = host;

/** What a call answered: its value, or the sentence of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: call() };
  } catch (error) {
    out = { err: String(error?.message ?? error), ...(error?.code && { code: error.code }) };
  }
  list.push({ f, a: args, ...out });
}

/** Like `record`, for a call that waits. */
export async function recordAsync(list, f, args, call) {
  let out;
  try {
    out = { r: await call() };
  } catch (error) {
    out = { err: String(error?.message ?? error), ...(error?.code && { code: error.code }) };
  }
  list.push({ f, a: args, ...out });
}

// Many cases of one function say little more than a few well spread ones, so each function keeps an even sample.
const PER_FUNCTION = 80;
function thin(list, per = PER_FUNCTION) {
  const by = new Map();
  for (const item of list) by.set(item.f, [...(by.get(item.f) ?? []), item]);
  return [...by.values()].flatMap((cases) => (cases.length <= per ? cases : Array.from({ length: per }, (_, at) => cases[Math.floor((at * cases.length) / per)])));
}

export function save(name, cases, per = PER_FUNCTION) {
  const list = cases.every((item) => typeof item.f === "string") ? thin(cases, per) : cases;
  mkdirSync(join(here, "golden"), { recursive: true });
  const text = JSON.stringify(list);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, list.length, "cases", text.length, "bytes");
}

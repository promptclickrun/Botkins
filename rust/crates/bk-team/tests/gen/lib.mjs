// The way each golden file is made: a case is [function, arguments, what the JavaScript answered].
// What it answered is `{ v }` for a value, `{ e }` for a thrown error's message, and `{}` for undefined.
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** What a function answered, as JSON can hold it. */
export function answer(run, args) {
  try {
    const result = run(...clone(args));
    if (result === undefined) return {};
    const text = JSON.stringify(result);
    return { v: text === undefined ? null : JSON.parse(text) };
  } catch (error) {
    return { e: String(error?.message ?? error) };
  }
}

/**
 * Big values that many cases share are written once, as `refs`, and named in the cases: `{ "$w": name }`.
 * A long run of one character is written as `{ "$rep": [prefix, character, count] }`.
 */
export const refs = {};
const byText = new Map();
export function resetRefs() {
  for (const name of Object.keys(refs)) delete refs[name];
  byText.clear();
}
export function share(name, value) {
  refs[name] = intern(clone(value));
  byText.set(JSON.stringify(value), name);
}
export function intern(value) {
  if (value === null || typeof value !== "object") {
    const run = typeof value === "string" && value.length > 2000 ? /^(.*?)(.)\2{1999,}$/s.exec(value) : null;
    if (run) {
      const count = value.length - run[1].length;
      return { $rep: [run[1], run[2], count] };
    }
    return value;
  }
  const text = JSON.stringify(value);
  if (text.length > 100 && byText.has(text)) return { $w: byText.get(text) };
  return Array.isArray(value) ? value.map(intern) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, intern(inner)]));
}

/**
 * A long list of alike items, written once: `bulk(n, template)` stands for `n` copies of `template`, in which
 * the text "$i" is the item's number. The golden keeps it as `{ $list: [template, n] }` and the Rust tests expand it.
 */
export const bulk = (n, template) => ({ $list: [template, n] });
const subst = (template, i) => (typeof template === "string" ? template.replaceAll("$i", String(i)) : Array.isArray(template) ? template.map((item) => subst(item, i)) : template && typeof template === "object" ? Object.fromEntries(Object.entries(template).map(([key, item]) => [key, subst(item, i)])) : template);
export function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$list") return Array.from({ length: value.$list[1] }, (_, i) => subst(value.$list[0], i));
    return Object.fromEntries(keys.map((key) => [key, expand(value[key])]));
  }
  return value;
}

/** Collects the cases of one file. `registry` maps a name to the function that runs it on JSON arguments. */
export function recorder(registry) {
  const cases = [];
  return {
    cases,
    add(name, ...argLists) {
      if (!registry[name]) throw new Error("No function named " + name);
      for (const raw of argLists) {
        // A trailing `undefined` is an argument left out, as the JavaScript's own defaults see it.
        const args = [...raw];
        while (args.length && args.at(-1) === undefined) args.pop();
        cases.push([name, intern(clone(args)), answer(registry[name], expand(clone(args)))]);
      }
    },
  };
}

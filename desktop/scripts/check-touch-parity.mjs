#!/usr/bin/env node
// The hover parity gate. A control that a style sheet in src/ shows only on :hover (opacity,
// visibility or display) can't be reached on a touch screen or with the keyboard. So each such
// rule needs
//   - touch: the same reveal under `@media (hover: none)` or `(pointer: coarse)`, or the hover
//     rule itself kept to `@media (hover: hover)`, and
//   - focus: the same selector with :focus-visible or :focus-within in place of :hover.
// The rules that lack one today are in scripts/gates/baselines/touch-parity.json, and that list
// may only shrink: a new one fails the check.
//
//   node scripts/check-touch-parity.mjs            checks
//   node scripts/check-touch-parity.mjs --update   writes the baseline from what is missing today
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cssFiles, parseCss } from "./gates/css.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
export const BASELINE = join(here, "gates/baselines/touch-parity.json");

const TOUCH_MEDIA = /\(\s*(any-)?hover\s*:\s*none\s*\)|\(\s*(any-)?pointer\s*:\s*coarse\s*\)/i;
const HOVER_ONLY_MEDIA = /\(\s*(any-)?hover\s*:\s*hover\s*\)|\(\s*(any-)?pointer\s*:\s*fine\s*\)/i;
const FOCUS = /:focus-visible|:focus-within/;

/** A declaration that shows something: opacity above 0, visibility visible, display other than none. */
export function reveals({ prop, value }) {
  const v = value.trim().toLowerCase();
  if (prop === "opacity") return parseFloat(v) > 0 || v.startsWith("var(");
  if (prop === "visibility") return v === "visible";
  if (prop === "display") return v !== "none";
  return false;
}

/** A declaration that hides something. */
export function hides({ prop, value }) {
  const v = value.trim().toLowerCase();
  if (prop === "opacity") return parseFloat(v) === 0;
  if (prop === "visibility") return v === "hidden";
  if (prop === "display") return v === "none";
  return false;
}

/** The selector with :hover, :focus-visible and :focus-within taken out, to compare reveals by. */
export const bare = (selector) =>
  selector
    .replace(/:(hover|focus-visible|focus-within)\b/g, "")
    .replace(/:is\(\s*\)|:where\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The last compound of a selector (its subject). */
const subject = (selector) => selector.split(/\s*[\s>+~]\s*/).filter(Boolean).at(-1) ?? "";

/**
 * Hover reveals in `rules` and what each lacks: [{ file, selector, line, missing: ["touch", "focus"] }].
 * A hover reveal is a :hover selector (outside a touch @media) that sets a revealing property and
 * either shows a descendant or sibling (`.row:hover .menu`) or shows the element itself when a
 * rule elsewhere hides it.
 */
export function findViolations(rules) {
  const hidden = new Set();
  for (const rule of rules) if (rule.decls.some(hides)) for (const s of rule.selectors) if (!s.includes(":hover")) hidden.add(bare(s));

  const touchReveals = new Set();
  const focusSelectors = new Set();
  for (const rule of rules) {
    const touch = rule.atRules.some((a) => TOUCH_MEDIA.test(a));
    for (const s of rule.selectors) {
      if (touch && rule.decls.some(reveals)) touchReveals.add(bare(s));
      if (FOCUS.test(s)) focusSelectors.add(s.replace(/\s+/g, " "));
    }
  }

  const out = new Map();
  for (const rule of rules) {
    if (rule.atRules.some((a) => TOUCH_MEDIA.test(a))) continue;
    const revealing = rule.decls.filter(reveals);
    if (!revealing.length) continue;
    const hoverOnlyMedia = rule.atRules.some((a) => HOVER_ONLY_MEDIA.test(a));
    for (const raw of rule.selectors) {
      const selector = raw.replace(/\s+/g, " ");
      if (!selector.includes(":hover")) continue;
      const onSubject = subject(selector).includes(":hover");
      const key = bare(selector);
      // The element shows itself on hover only when something hides it first.
      if (onSubject && !hidden.has(key)) continue;
      const missing = [];
      const touchOk = hoverOnlyMedia || touchReveals.has(key) || rule.selectors.some((s) => s !== raw && !s.includes(":hover") && !FOCUS.test(s) && bare(s) === key);
      if (!touchOk) missing.push("touch");
      const focusOk =
        FOCUS.test(selector) ||
        rule.selectors.some((s) => FOCUS.test(s)) ||
        [":focus-visible", ":focus-within"].some((f) => focusSelectors.has(selector.replaceAll(":hover", f)));
      if (!focusOk) missing.push("focus");
      if (!missing.length) continue;
      const id = `${rule.file} ${selector}`;
      const prior = out.get(id);
      if (prior) prior.missing = [...new Set([...prior.missing, ...missing])].filter((m) => prior.missing.includes(m) && missing.includes(m));
      else out.set(id, { id, file: rule.file, selector, line: rule.line, missing });
    }
  }
  return [...out.values()].filter((v) => v.missing.length);
}

export function scan(dir = join(root, "src")) {
  const rules = cssFiles(dir).flatMap((path) => parseCss(readFileSync(path, "utf8")).map((rule) => ({ ...rule, file: relative(root, path) })));
  return findViolations(rules);
}

export function check(baselinePath = BASELINE, dir) {
  const found = scan(dir);
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { violations: {} };
  const allowed = baseline.violations ?? {};
  const added = [];
  for (const v of found) {
    const known = allowed[v.id];
    const worse = known ? v.missing.filter((m) => !known.includes(m)) : v.missing;
    if (worse.length) added.push({ ...v, missing: worse });
  }
  const ids = new Map(found.map((v) => [v.id, v]));
  const fixed = Object.entries(allowed).filter(([id, missing]) => !ids.has(id) || missing.some((m) => !ids.get(id).missing.includes(m))).map(([id]) => id);
  return { found, added, fixed };
}

export function baselineFor(found) {
  return {
    note: "Hover reveals in src/**/*.css with no touch (`@media (hover: none)` / `(pointer: coarse)`) or no :focus-visible/:focus-within equivalent today. Written by `node scripts/check-touch-parity.mjs --update`. This list may only shrink.",
    violations: Object.fromEntries(found.map((v) => [v.id, v.missing]).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function main() {
  const result = check();
  if (process.argv.includes("--update")) {
    writeFileSync(BASELINE, JSON.stringify(baselineFor(result.found), null, 2) + "\n");
    console.log(`touch parity: wrote ${result.found.length} known hover reveals to ${BASELINE}`);
    return;
  }
  const touch = result.found.filter((v) => v.missing.includes("touch")).length;
  const focus = result.found.filter((v) => v.missing.includes("focus")).length;
  console.log(`touch parity: ${result.found.length} hover reveals lack a twin (${touch} no touch, ${focus} no focus)`);
  if (result.fixed.length) console.log(`touch parity: ${result.fixed.length} baseline entries are fixed. Run \`node scripts/check-touch-parity.mjs --update\` to lower the baseline.`);
  if (result.added.length) {
    console.error("touch parity: new hover-only reveals. Add the same reveal under `@media (hover: none)` and a :focus-visible or :focus-within selector:");
    for (const v of result.added) console.error(`  ${v.file}:${v.line}  ${v.selector}  (no ${v.missing.join(", no ")})`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

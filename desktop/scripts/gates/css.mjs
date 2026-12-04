// A small CSS reader for the CI gates: it turns a style sheet into flat rules, each with its
// selectors, its declarations and the at-rules (@media, @supports, @layer, @container) around it.
// It is enough for the app's own style sheets and is not a full CSS parser.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every .css file under `dir`, sorted. */
export function cssFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...cssFiles(path));
    else if (name.endsWith(".css")) out.push(path);
  }
  return out.sort();
}

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

/** Top-level commas of a selector list, keeping :is(a, b) and friends whole. */
function splitSelectors(text) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function parseDeclarations(body) {
  const decls = [];
  for (const piece of body.split(/;(?![^(]*\))/)) {
    const i = piece.indexOf(":");
    if (i < 0) continue;
    const prop = piece.slice(0, i).trim().toLowerCase();
    const value = piece.slice(i + 1).trim().replace(/\s*!important$/i, "");
    if (prop) decls.push({ prop, value });
  }
  return decls;
}

/**
 * The rules of a style sheet: [{ selectors, decls: [{ prop, value }], atRules: ["@media (hover: none)"], line }].
 * Nested CSS (a rule inside a rule) is flattened with `&` replaced by the parent's selector.
 */
export function parseCss(source) {
  const text = stripComments(source);
  const rules = [];
  let i = 0;
  const lineAt = (pos) => text.slice(0, pos).split("\n").length;

  // Returns the declarations written directly in this block, without its nested blocks.
  function block(atRules, parents) {
    let start = i;
    let own = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const end = text.indexOf(ch, i + 1);
        i = end < 0 ? text.length : end + 1;
        continue;
      }
      if (ch === "(") {
        // Skip url(...) and similar, which may hold ; or {.
        let depth = 1;
        i++;
        while (i < text.length && depth > 0) {
          if (text[i] === "(") depth++;
          else if (text[i] === ")") depth--;
          i++;
        }
        continue;
      }
      if (ch === ";") {
        own += text.slice(start, i + 1);
        start = i + 1;
        i++;
        continue;
      }
      if (ch === "}") {
        own += text.slice(start, i);
        i++;
        return own;
      }
      if (ch === "{") {
        const prelude = text.slice(start, i).trim();
        const preludeAt = start;
        i++;
        if (prelude.startsWith("@")) {
          const keyword = prelude.split(/[\s(]/)[0].toLowerCase();
          if (["@media", "@supports", "@layer", "@container", "@scope"].includes(keyword)) block([...atRules, prelude.replace(/\s+/g, " ")], parents);
          else skipBlock();
        } else {
          const own = splitSelectors(prelude);
          const selectors = parents.length
            ? parents.flatMap((p) => own.map((s) => (s.includes("&") ? s.replaceAll("&", p) : `${p} ${s}`)))
            : own;
          const rule = { selectors, decls: [], atRules, line: lineAt(preludeAt + Math.max(0, text.slice(preludeAt).search(/\S/))) };
          rules.push(rule);
          rule.decls = parseDeclarations(block(atRules, selectors));
        }
        start = i;
        continue;
      }
      i++;
    }
    return text.slice(start, i);
  }

  function skipBlock() {
    let depth = 1;
    while (i < text.length && depth > 0) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
      i++;
    }
  }

  while (i < text.length) block([], []);
  return rules;
}

/** Parses a file and tags each rule with it. */
export function readRules(path, label = path) {
  return parseCss(readFileSync(path, "utf8")).map((rule) => ({ ...rule, file: label }));
}

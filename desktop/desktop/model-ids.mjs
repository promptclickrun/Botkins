// One id per model. A provider can name a model by a family alias ("opus", "sonnet", or
// "claude/opus" through the Copilot runtime) that stands for whichever generation is current, and
// its catalog says which one that is (Claude Code lists `opus` with resolvedModel
// `claude-opus-5-5`). Usage, names and prompt profiles go by the model itself, so every alias is
// read as the concrete id it stands for: from what a provider's catalog said (noteModelAlias, fed by
// desktop/providers/index.mjs), else the rate table's `claude-<family>-latest` alias
// (desktop/pricing/prices.json), else the bare family name, so the alias's spellings still agree.
//
// Pure: the window and the phone's shared code may import it. The aliases a provider reported
// live in this process only.

const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];
const ALIAS = new RegExp("^(?:claude-)?(" + FAMILIES.join("|") + ")(?:-latest)?$");
const CONCRETE = new RegExp("^claude-(" + FAMILIES.join("|") + ")-\\d|^claude-\\d+(?:-\\d+)?-(" + FAMILIES.join("|") + ")\\b");

/** What the provider catalogs said each family alias stands for: family → concrete id. */
const reported = new Map();

const lower = (id) => String(id ?? "").trim().toLowerCase();
// The id without a provider prefix ("claude/", "anthropic/", a Copilot plan) or a route's bracket ("[1m]").
const bare = (id) => {
  const text = lower(id).replace(/\[[^\]]*\]$/, "");
  return text.slice(text.lastIndexOf("/") + 1);
};

/** The family of a bare alias ("opus", "claude/opus", "claude-opus-latest" → "opus"), else null. */
export function aliasFamily(id) {
  return ALIAS.exec(bare(id))?.[1] ?? null;
}

/** True for an id that names a family but no generation: "opus", "claude/sonnet", "claude-haiku-latest". */
export const isFamilyAlias = (id) => aliasFamily(id) !== null;

/** The Claude family of an alias or a concrete id ("claude-opus-5-5", "claude-3-5-sonnet"), else null. */
export function modelFamily(id) {
  const name = bare(id);
  const alias = ALIAS.exec(name);
  if (alias) return alias[1];
  const match = CONCRETE.exec(name);
  return match ? (match[1] ?? match[2]) : null;
}

/**
 * A concrete Claude id written one way: no provider prefix, bracket or date stamp, dashes between
 * version digits ("anthropic/claude-opus-5.5[1m]" → "claude-opus-5-5"). Any other id is returned
 * trimmed and otherwise untouched.
 */
function tidy(id) {
  const text = String(id ?? "").trim();
  const name = bare(text);
  if (!CONCRETE.test(name)) return text;
  return name.replace(/(\d)\.(\d)/g, "$1-$2").replace(/-20\d{6}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

/**
 * Notes what a provider's catalog said an alias stands for (Claude Code's resolvedModel). Only a
 * family alias with a concrete answer is kept; the latest answer wins.
 */
export function noteModelAlias(alias, resolved) {
  const family = aliasFamily(alias);
  if (!family || !resolved || isFamilyAlias(resolved)) return;
  const id = tidy(resolved);
  if (modelFamily(id) === family) reported.set(family, id);
}

/** Forgets the reported aliases (tests). */
export function clearModelAliases() {
  reported.clear();
}

/**
 * The concrete id a family alias stands for, or null when nothing says: a provider's catalog
 * first, then the rate table's `claude-<family>-latest` alias (`table.aliases`, pricing/index.mjs).
 */
export function resolveAlias(id, { table } = {}) {
  const family = aliasFamily(id);
  if (!family) return null;
  if (reported.has(family)) return reported.get(family);
  const latest = table?.aliases?.get?.("claude-" + family + "-latest");
  return latest && !isFamilyAlias(latest) ? tidy(latest) : null;
}

/**
 * The one id a recorded or chosen model goes by. `resolved` is what the provider said really ran
 * (an event's resolvedModel), `catalog` a provider catalog whose entries may carry `resolvedModel`,
 * `table` a rate table with `aliases`. An alias nothing resolves stays its bare family name, so
 * "opus" and "claude/opus" still agree.
 *   canonicalModelId("claude/opus")                              → "claude-opus-5-5" (once known)
 *   canonicalModelId("opus", { resolved: "claude-opus-5-5" })    → "claude-opus-5-5"
 *   canonicalModelId("claude-haiku-4-5-20251001")                → "claude-haiku-4-5"
 *   canonicalModelId("gpt-6.2-sol")                              → "gpt-6.2-sol"
 */
export function canonicalModelId(id, { resolved, catalog, table } = {}) {
  if (resolved && !isFamilyAlias(resolved)) return tidy(resolved);
  const text = String(id ?? "").trim();
  if (!text) return resolved ? canonicalModelId(resolved, { catalog, table }) : "";
  const family = aliasFamily(text);
  if (!family) return tidy(text);
  if (Array.isArray(catalog)) {
    const name = bare(text);
    const entry = catalog.find((m) => m?.resolvedModel && !isFamilyAlias(m.resolvedModel) && (lower(m.id) === lower(text) || bare(m.id) === name));
    if (entry) return tidy(entry.resolvedModel);
  }
  return resolveAlias(text, { table }) ?? family;
}

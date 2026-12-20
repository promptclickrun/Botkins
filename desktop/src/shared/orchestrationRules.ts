// Orchestration rules ("orchestration-rules-v1"): the owner's lasting guidance for the model and
// thinking level that delegated work runs on (subagents, teammate asks, tasks, pipeline stages).
// They live in `settings.orchestrationRules` and the computer applies them at dispatch
// (desktop/orchestration.mjs). This file is what the computer's Settings, the phone and the command
// line share: the checks, the edits and the words. It never resolves a dispatch; the preview asks
// the computer. Plain logic, no React.

export const ORCHESTRATION_RULES_CAP = "orchestration-rules-v1";
export const MAX_RULES = 64;
export const MAX_EFFORTS = 32;
const MAX_ID = 160;
const MAX_EFFORT = 20;

/** The kinds of delegated work a rule can be limited to. The main chat is never one of them. */
export const RULE_ROLES = ["subagent", "teammate", "task", "pipeline", "draft", "review", "revise", "escalate"] as const;
export type RuleRole = (typeof RULE_ROLES)[number];
export const ROLE_LABELS: Record<RuleRole, string> = {
  subagent: "Subagents",
  teammate: "Teammate asks",
  task: "Tasks",
  pipeline: "Pipeline stages",
  draft: "Router drafts",
  review: "Router reviews",
  revise: "Router revisions",
  escalate: "Router escalations",
};

/** The bot that saved a rule with its own tool, stamped by the computer. The owner's rules have none. Clients never set it. */
export type RuleAuthor = { kind: "person" | "bot"; id: string; name?: string };

export type OrchestrationRule = {
  id: string;
  /** Missing means on. */
  enabled?: boolean;
  /** Which work it covers. Each is a narrowing; a missing one matches everything. */
  provider?: string;
  /** An exact raw model id. Exclusive of `family`. */
  model?: string;
  /** A case-insensitive model id prefix that ends at a separator ("model-a" covers "model-a-mini"). */
  family?: string;
  role?: RuleRole;
  /** A pipeline stage key, or a tool's optional work_type. */
  workType?: string;
  /** The bot the work is handed to. */
  botId?: string;
  /** What it prefers, at least one. */
  preferredModel?: string;
  defaultEffort?: string;
  allowedEfforts?: string[];
  by?: RuleAuthor;
  updatedAt?: number;
};

export type OrchestrationPreviewInput = {
  botId?: string; role?: RuleRole; workType?: string; provider?: string; model?: string; effort?: string;
  /** Unsaved rules to preview instead of the saved ones. */
  rules?: OrchestrationRule[];
};
export type OrchestrationPreview = {
  provider?: string; model?: string; effort?: string;
  /** Ids of the rules that applied, most specific last. */
  matched: string[];
  /** Why a disallowed choice fell back, in plain words. */
  fallback?: string;
};

type ModelLike = { id: string; name: string; provider?: string; providerName?: string; efforts: readonly string[]; available?: boolean; resolvedModel?: string; api?: string };
type BotLike = { id: string; name: string };
export type RuleNames = { models: readonly ModelLike[]; bots?: readonly BotLike[] };

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_WORDS: Record<string, string> = { xhigh: "Extra high", max: "Max", none: "None", minimal: "Minimal" };
export const effortWord = (effort: string) => EFFORT_WORDS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);

// The same identifiers the computer takes (desktop/orchestration.mjs): ASCII letters, digits and _./:@+~-.
const ident = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= MAX_ID && /^[a-zA-Z0-9_./:@+~-]+$/.test(value);
const effortId = (value: unknown) => ident(value) && (value as string).length <= MAX_EFFORT;
const IDENT_FIELDS = [["provider", "Provider"], ["model", "Model"], ["family", "Family"], ["workType", "Stage"], ["botId", "Bot"], ["preferredModel", "Preferred model"], ["defaultEffort", "Default thinking level"]] as const;
const IDENT_WORDS = " must be 1 to 160 letters, digits or _ . / : @ + ~ -";

/** What is wrong with one rule, in plain words, or null. */
export function ruleProblem(rule: OrchestrationRule): string | null {
  if (!ident(rule.id)) return "Give the rule an id of 1 to 160 characters.";
  for (const [field, label] of IDENT_FIELDS) {
    if (rule[field] !== undefined && !ident(rule[field])) return label + IDENT_WORDS + ".";
  }
  if (rule.defaultEffort !== undefined && !effortId(rule.defaultEffort)) return "A thinking level is at most " + MAX_EFFORT + " characters.";
  if (rule.model !== undefined && rule.family !== undefined) return "Match a model or a family, not both.";
  if (rule.role !== undefined && !RULE_ROLES.includes(rule.role)) return "Choose a kind of work Botkins knows.";
  if (rule.preferredModel !== undefined && !/^[^/]+\/.+$/.test(rule.preferredModel)) return "Name the preferred model as provider/model.";
  const allowed = rule.allowedEfforts;
  if (allowed !== undefined) {
    if (!Array.isArray(allowed) || !allowed.length) return "Allow at least one thinking level, or leave them all allowed.";
    if (allowed.length > MAX_EFFORTS) return "Allow at most " + MAX_EFFORTS + " thinking levels.";
    if (new Set(allowed).size !== allowed.length) return 'Choose each thinking level only once.';
    if (!allowed.every(effortId)) return "Thinking levels must be 1 to " + MAX_EFFORT + " letters, digits or _ . / : @ + ~ -.";
  }
  if (rule.preferredModel === undefined && rule.defaultEffort === undefined && allowed === undefined)
    return "Give the rule a preferred model, a default thinking level or allowed levels.";
  if (rule.defaultEffort !== undefined && allowed && !allowed.includes(rule.defaultEffort)) return "The default thinking level must be one of the allowed levels.";
  return null;
}

// An empty field in an explicitly selected scope must not become “any”.
export function editorProblem(target: 'any' | 'model' | 'family', rule: OrchestrationRule) {
  if (target === 'model' && !rule.model) return 'Choose a model or switch to Any model.';
  if (target === 'family' && !rule.family) return 'Enter a family or switch to Any model.';
  return ruleProblem(rule);
}

/** What is wrong with a whole list, or null. */
export function rulesProblem(list: readonly OrchestrationRule[]): string | null {
  if (list.length > MAX_RULES) return "Keep at most " + MAX_RULES + " rules.";
  if (new Set(list.map((rule) => rule.id)).size !== list.length) return "Two rules have the same id.";
  for (const rule of list) {
    const problem = ruleProblem(rule);
    if (problem) return problem;
  }
  return null;
}

/** An editor's draft as the computer takes it: trimmed, unconstrained fields left out, `enabled` only when off. */
export function cleanRule(draft: Partial<OrchestrationRule> & { id: string }): OrchestrationRule {
  const out: OrchestrationRule = { id: draft.id };
  if (draft.enabled === false) out.enabled = false;
  for (const [field] of IDENT_FIELDS) {
    const value = typeof draft[field] === "string" ? (draft[field] as string).trim() : "";
    if (value) (out as Record<string, unknown>)[field] = value;
  }
  if (draft.role) out.role = draft.role;
  const allowed = [...new Set((draft.allowedEfforts ?? []).map((e) => e.trim()).filter(Boolean))];
  if (allowed.length) out.allowedEfforts = allowed;
  return out;
}

/** A fresh id for a new rule. */
export const newRuleId = () => "or_" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);

/** The list with `rule` added or put in place of the one with its id. The edited rule loses its old stamp; the others keep theirs. */
export function upsertRule(list: readonly OrchestrationRule[], rule: OrchestrationRule): OrchestrationRule[] {
  const { by: _by, updatedAt: _at, ...fresh } = rule;
  return list.some((item) => item.id === rule.id) ? list.map((item) => (item.id === rule.id ? fresh : item)) : [...list, fresh];
}

export const removeRule = (list: readonly OrchestrationRule[], id: string) => list.filter((item) => item.id !== id);

/** Whether a model id falls in a family: a case-insensitive prefix that ends at the id's end or a separator. */
export function inFamily(modelId: string, family: string) {
  const id = modelId.toLowerCase(), prefix = family.toLowerCase();
  return id.startsWith(prefix) && (id.length === prefix.length || /[-._/:@]/.test(id[prefix.length]));
}

export const canDelegate = (m: ModelLike) => m.available !== false && m.provider !== 'botkins-router' && m.api !== 'decisions' && !/decision/i.test(m.id);

const byEffortOrder = (a: string, b: string) => {
  const i = EFFORT_ORDER.indexOf(a), j = EFFORT_ORDER.indexOf(b);
  return (i < 0 ? 99 : i) - (j < 0 ? 99 : j);
};

/** The catalog entries a rule's target covers. */
export function matchedModels(rule: Pick<OrchestrationRule, "provider" | "model" | "family" | "preferredModel">, models: readonly ModelLike[]): ModelLike[] {
  if (rule.preferredModel) {
    const at = rule.preferredModel.indexOf("/");
    const provider = rule.preferredModel.slice(0, at), id = rule.preferredModel.slice(at + 1);
    return models.filter((m) => canDelegate(m) && m.provider === provider && m.id === id);
  }
  return models.filter((m) => canDelegate(m) && (!rule.provider || m.provider === rule.provider) &&
    (!rule.model || m.id === rule.model || m.resolvedModel === rule.model) &&
    (!rule.family || inFamily(m.id, rule.family) || (!!m.resolvedModel && inFamily(m.resolvedModel, rule.family))));
}

/** The thinking levels a rule can name: the preferred model's, else every level its matched models take, lowest first. */
export function effortOptions(rule: Pick<OrchestrationRule, "provider" | "model" | "family" | "preferredModel">, models: readonly ModelLike[]): string[] {
  return [...new Set(matchedModels(rule, models).flatMap((m) => m.efforts))].sort(byEffortOrder);
}

const providerWord = (id: string, models: readonly ModelLike[]) => models.find((m) => m.provider === id)?.providerName ?? id;
const modelWord = (provider: string | undefined, id: string, models: readonly ModelLike[]) =>
  models.find((m) => m.id === id && (!provider || m.provider === provider))?.name ?? id;

/** What a rule covers, in words: "Subagents for Glory · Claude Opus 5.5", or "All delegated work". */
export function ruleScope(rule: OrchestrationRule, names: RuleNames): string {
  const { models, bots = [] } = names;
  const who = [
    rule.role ? ROLE_LABELS[rule.role] : '',
    rule.workType ? (rule.role && rule.role !== 'pipeline' ? rule.workType : 'Stage ' + rule.workType) : '',
    rule.botId ? (rule.role || rule.workType ? "for " : "Work for ") + (bots.find((b) => b.id === rule.botId)?.name ?? rule.botId) : "",
  ].filter(Boolean).join(" ");
  const what = rule.model
    ? [rule.provider && providerWord(rule.provider, models), modelWord(rule.provider, rule.model, models)].filter(Boolean).join(" ")
    : rule.family
      ? [rule.provider && providerWord(rule.provider, models), (models.find((m) => m.id.toLowerCase() === rule.family!.toLowerCase())?.name ?? rule.family) + " family"].filter(Boolean).join(" ")
      : rule.provider ? providerWord(rule.provider, models) + " models" : "";
  return [who, what].filter(Boolean).join(" · ") || "All delegated work";
}

/** What a rule asks for, in words. */
export function rulePreference(rule: OrchestrationRule, names: RuleNames): string[] {
  const out: string[] = [];
  if (rule.preferredModel) {
    const at = rule.preferredModel.indexOf("/");
    const provider = rule.preferredModel.slice(0, at);
    out.push("Use " + providerWord(provider, names.models) + " " + modelWord(provider, rule.preferredModel.slice(at + 1), names.models));
  }
  if (rule.defaultEffort) out.push(effortWord(rule.defaultEffort) + " by default");
  if (rule.allowedEfforts?.length) out.push("Allows " + rule.allowedEfforts.slice().sort(byEffortOrder).map(effortWord).join(", "));
  return out;
}

/** One line for a rule in a list. */
export function ruleSummary(rule: OrchestrationRule, names: RuleNames): string {
  return [ruleScope(rule, names), ...rulePreference(rule, names), rule.enabled === false ? "Off" : ""].filter(Boolean).join(" · ");
}

/** Who saved it, when it was a bot: "Saved by Glory". */
export function ruleAuthor(rule: OrchestrationRule): string | undefined {
  return rule.by?.kind === "bot" ? "Saved by " + (rule.by.name ?? rule.by.id) : undefined;
}

/** The computer's preview of a dispatch, in one line. */
export function previewLine(preview: OrchestrationPreview, names: RuleNames): string {
  if (!preview.matched.length) return "No rule applies: it follows the usual model defaults" + (preview.fallback ? " · " + preview.fallback : "");
  const model = preview.model ? [preview.provider && providerWord(preview.provider, names.models), modelWord(preview.provider, preview.model, names.models)].filter(Boolean).join(" ") : "the usual model";
  const count = preview.matched.length + (preview.matched.length === 1 ? " rule applies" : " rules apply");
  return ["Runs on " + model, preview.effort ? effortWord(preview.effort) : "", count, preview.fallback ?? ""].filter(Boolean).join(" · ");
}

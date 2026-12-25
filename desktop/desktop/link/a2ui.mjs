// A2UI 1.0 protocol validation, multi-catalog registry, surface state management,
// data-binding / function evaluation, renderer-to-agent envelopes, and plain-text fallback extraction.
//
// Spec: https://a2ui.org/specification/v1.0-a2ui/
// Basic Catalog: https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json
// Botkins Catalog: https://botkins.app/a2ui/catalog/v1.json
//
// Kept pure & dependency-free so the host, desktop renderer, mobile renderer, and tests share
// identical validation, JSON Pointer resolution, catalog checks, function return-type checks,
// and fallback semantics.

import { AVATAR_EXPRESSIONS, normalizeAvatarState } from "./avatar-activity.mjs";
import { applyA2uiUrlPolicy, a2uiUrlIssue, checkA2uiOpenUrl, reportA2uiUrlIssue, resolveCatalogUrls, validateUrlAnnotations } from "./a2ui-url.mjs";
export { applyA2uiUrlPolicy, checkA2uiOpenUrl, createA2uiUrlPolicy, isSafeA2uiMediaUrl, isSafeA2uiUrl, parseSpaceDeepLink, recipeUrlPolicy, redactA2uiUrl } from "./a2ui-url.mjs";

export const A2UI_VERSION = "1.0";
export const A2UI_BOTKINS_CATALOG_VERSION = 3;
export const PLAN_DOCUMENT_BYTES = 128 * 1024;
export const A2UI_BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const A2UI_BOTKINS_CATALOG_ID = "https://botkins.app/a2ui/catalog/v1.json";

export const A2UI_LIMITS = {
  maxMessagesPerCall: 32,
  maxSurfacesPerMessage: 4,
  maxSurfacesPerTurn: 4,
  maxComponents: 150,
  maxComponentIdLength: 128,
  maxSurfaceIdLength: 128,
  maxPayloadBytes: 96 * 1024,
  maxDataModelBytes: 48 * 1024,
  maxDataModelDepth: 12,
  maxStringLength: 8000,
  maxArrayLength: 100,
  maxActionContextBytes: 16 * 1024,
  maxActedRecords: 64,
  maxFunctionCallsPerSurface: 64,
  maxInlineCatalogs: 8,
  maxInlineCatalogBytes: 32 * 1024,
  defaultFunctionTimeoutMs: 15_000,
  maxFunctionTimeoutMs: 60_000,
};

export const A2UI_BASIC_COMPONENTS = new Set([
  "Text",
  "Image",
  "Icon",
  "Video",
  "AudioPlayer",
  "Row",
  "Column",
  "List",
  "Card",
  "Tabs",
  "Modal",
  "Divider",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
]);

export const A2UI_BOTKINS_COMPONENTS = new Set([
  "BotAvatar",
  "Badge",
  "StatusBadge",
  "Metric",
  "Progress",
  "Chart",
  "Table",
  "TaskCard",
  "ApprovalCard",
  "NutritionFacts",
  "ScheduleStrip",
  "Checklist",
  "ActionRow",
  "PipelineStepper",
  "TriageList",
  "ControlGrid",
  "CompareCards",
  "SlotGrid",
  "CardDeck",
  "HeroArtifact",
  "OptionList",
  "Collapsible",
  "Banner",
  "QuestionCard",
]);

export const A2UI_TEXT_VARIANTS = new Set([
  "caption",
  "body",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "eyebrow",
  "meta",
  "tabular",
]);

export const A2UI_BANNER_TONES = new Set([
  "dawn",
  "day",
  "dusk",
  "night",
  "clear",
  "cloudy",
  "rain",
  "lavender",
  "sage",
  "peach",
  "slate",
]);

export const A2UI_BANNER_SEGMENT_TONES = new Set([
  "work",
  "accent",
  "warning",
  "negative",
  "muted",
]);

export const A2UI_COLLAPSIBLE_VARIANTS = new Set([
  "subtle",
  "row",
  "card",
]);

export const A2UI_HERO_VARIANTS = new Set([
  "calendar",
  "weather",
  "alert",
  "receipt",
  "bill",
  "pr-checks",
  "home-scene",
  "habit-rings",
  "bot-team",
  "metric-hero",
]);

export const A2UI_HERO_TONES = new Set([
  "lavender",
  "sage",
  "peach",
  "blue",
  "neutral",
]);

const CARD_DECK_RESOLVED_STATUSES = new Set([
  "done",
  "completed",
  "confirmed",
  "approved",
  "resolved",
  "skipped",
  "dismissed",
]);

export function isCardDeckStepResolved(status) {
  if (typeof status !== "string") return false;
  return CARD_DECK_RESOLVED_STATUSES.has(status.trim().toLowerCase());
}

export function findNextPendingCardDeckIndex(statuses, fromIndex = 0) {
  if (!Array.isArray(statuses) || statuses.length === 0) return -1;
  const n = statuses.length;
  const start = Math.max(0, Math.min(n - 1, Math.trunc(Number(fromIndex) || 0)));
  for (let offset = 1; offset <= n; offset++) {
    const idx = (start + offset) % n;
    if (!isCardDeckStepResolved(statuses[idx])) return idx;
  }
  return -1;
}

export const A2UI_BASIC_ICONS = new Set([
  "accountCircle", "add", "arrowBack", "arrowForward", "attachFile", "calendarToday",
  "call", "camera", "check", "close", "delete", "download", "edit", "event", "error",
  "fastForward", "favorite", "favoriteOff", "folder", "help", "home", "info",
  "locationOn", "lock", "lockOpen", "mail", "menu", "moreVert", "moreHoriz",
  "notificationsOff", "notifications", "pause", "payment", "person", "phone", "photo",
  "play", "print", "refresh", "rewind", "search", "send", "settings", "share",
  "shoppingCart", "skipNext", "skipPrevious", "star", "starHalf", "starOff", "stop",
  "upload", "visibility", "visibilityOff", "volumeDown", "volumeMute", "volumeOff",
  "volumeUp", "warning",
]);

export const A2UI_BASIC_FUNCTION_DEFS = Object.freeze({
  required: { returnType: "validationResult", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  regex: { returnType: "validationResult", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  length: { returnType: "validationResult", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  numeric: { returnType: "validationResult", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  email: { returnType: "validationResult", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  formatString: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  formatNumber: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  formatCurrency: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  formatDate: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  pluralize: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  openUrl: { returnType: "void", allowedCallers: "rendererOrAgent", requiresUserActivation: true, sideEffecting: true },
  and: { returnType: "boolean", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  or: { returnType: "boolean", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  not: { returnType: "boolean", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  "@index": { returnType: "number", allowedCallers: "rendererOnly", requiresUserActivation: false },
});

export const A2UI_BOTKINS_FUNCTION_DEFS = Object.freeze({
  copyToClipboard: { returnType: "boolean", allowedCallers: "rendererOnly", requiresUserActivation: true, sideEffecting: true },
  openSpace: { returnType: "void", allowedCallers: "rendererOnly", requiresUserActivation: true, sideEffecting: true },
  getThemeMode: { returnType: "string", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
  computeSummary: { returnType: "object", allowedCallers: "rendererOrAgent", requiresUserActivation: false },
});

export const A2UI_BASIC_FUNCTIONS = new Set(Object.keys(A2UI_BASIC_FUNCTION_DEFS));
export const A2UI_BOTKINS_FUNCTIONS = new Set(Object.keys(A2UI_BOTKINS_FUNCTION_DEFS));

export const A2UI_SUPPORTED_CATALOG_IDS = Object.freeze([
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
]);

/** Standard A2UI v1.0 renderer capabilities object advertised to agents and over Link. */
export function getA2uiRendererCapabilities(extraCatalogIds = [], inlineCatalogs = []) {
  const supportedCatalogIds = [...new Set([...A2UI_SUPPORTED_CATALOG_IDS, ...extraCatalogIds.filter((s) => typeof s === "string" && s.trim())])];
  return {
    "1.0": {
      supportedCatalogIds,
      catalogVersion: A2UI_BOTKINS_CATALOG_VERSION,
      ...(Array.isArray(inlineCatalogs) && inlineCatalogs.length ? { inlineCatalogs } : {}),
    },
  };
}

const BUILTIN_ACTION_NAMES = new Set(["dispatch", "dismiss"]);
const UAX31_IDENT_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// v1.0 common_types.json#/$defs/ComponentId. IDs are exact keys, not display text.
// Never trim or normalize: two distinct keys could otherwise select the same action.
function componentIdError(id, where, legacyIds) {
  if (typeof id !== "string" || !id.trim() || id.length > A2UI_LIMITS.maxComponentIdLength) {
    return `${where} must be a non-empty string (max ${A2UI_LIMITS.maxComponentIdLength} chars).`;
  }
  if (!UAX31_IDENT_RE.test(id) && !legacyIds?.has(id)) {
    return `${where} must be a UAX #31 component ID (XID_Start or _, then XID_Continue). Use names like item_1, without spaces or hyphens.`;
  }
}

// Future catalog layouts still share the v1.0 ID contract, even before we can render them.
export function validateComponentIds(comp, index, options = {}) {
  const where = `components[${index}]`;
  const idError = componentIdError(comp.id, `${where}.id`, options.legacyComponentIds);
  if (idError) throw new Error(idError);
  for (const { field, id } of childRefsOfComponent(comp, options.registry, options.surfaceCatalogId)) {
    const error = componentIdError(id, `${where}.${field}`, options.legacyComponentIds);
    if (error) throw new Error(error);
  }
}

const RETURN_TYPES = new Set(["string", "number", "boolean", "array", "object", "validationResult", "any", "void"]);
const ALLOWED_CALLERS = new Set(["rendererOnly", "agentOnly", "rendererOrAgent"]);
const TONE_VALUES = new Set(["neutral", "positive", "warning", "negative", "accent"]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function byteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return JSON.stringify(value).length;
  }
}

/**
 * Resolves a space reference (id or name) strictly against the list of spaces the viewer can open.
 * Matches exact id first, then case-insensitive name (preferring non-builtin or viewer's own built-in space).
 * Returns `null` when the space is unknown or not accessible to the viewer.
 */
export function resolveAccessibleSpace(spaces, reference) {
  if (typeof reference !== "string") return null;
  const wanted = reference.trim();
  if (!wanted || !Array.isArray(spaces) || !spaces.length) return null;
  const open = spaces.filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id.trim() && item.can !== null);
  const byId = open.find((item) => item.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  return (
    open.find((item) => typeof item.name === "string" && item.name.toLowerCase() === lower && (!item.builtin || item.mine)) ??
    open.find((item) => typeof item.name === "string" && item.name.toLowerCase() === lower) ??
    null
  );
}

/** Sanitizes a JSON value recursively, rejecting prototype-pollution keys and excessive depth. */
export function sanitizeJsonValue(value, depth = 0) {
  if (depth > A2UI_LIMITS.maxDataModelDepth) throw new Error("A2UI data exceeds maximum nesting depth.");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("A2UI numbers must be finite.");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > A2UI_LIMITS.maxStringLength) throw new Error("A2UI string exceeds maximum length.");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > A2UI_LIMITS.maxArrayLength) throw new Error("A2UI array exceeds maximum length.");
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    const entries = Object.entries(value);
    if (entries.length > A2UI_LIMITS.maxArrayLength) throw new Error("A2UI object exceeds maximum property count.");
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error(`Forbidden property name "${k}".`);
      if (k.length > 128) throw new Error("Property name too long.");
      if (v !== undefined) out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  throw new Error("Unsupported value type in A2UI payload.");
}

function validateExtensions(ext, where) {
  if (ext === undefined) return;
  if (!isPlainObject(ext)) throw new Error(`${where} extensions must be an object.`);
  for (const key of Object.keys(ext)) {
    if (!UAX31_IDENT_RE.test(key) || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${where} extension key "${key}" must be a valid identifier.`);
    }
  }
}

function validateDataBinding(v, where) {
  if (!isPlainObject(v) || typeof v["@path"] !== "string" || !v["@path"].length || Object.keys(v).length !== 1) {
    throw new Error(`${where} must be a valid {"@path": "..."} binding.`);
  }
}

function validateFunctionCall(v, where, depth = 0) {
  if (depth > 8) throw new Error(`${where} function nesting exceeds limit.`);
  if (!isPlainObject(v) || typeof v["@call"] !== "string" || !v["@call"].trim()) {
    throw new Error(`${where} must have a non-empty "@call" function name.`);
  }
  const allowed = new Set(["@call", "catalogId", "args"]);
  for (const key of Object.keys(v)) {
    if (!allowed.has(key)) throw new Error(`${where} has unknown function property "${key}".`);
  }
  if (v.catalogId !== undefined && typeof v.catalogId !== "string") {
    throw new Error(`${where}.catalogId must be a string.`);
  }
  if (v.args !== undefined) {
    if (!isPlainObject(v.args)) throw new Error(`${where}.args must be an object.`);
    for (const [ak, av] of Object.entries(v.args)) {
      if (FORBIDDEN_KEYS.has(ak)) throw new Error(`Forbidden arg name "${ak}".`);
      if (isPlainObject(av) && "@call" in av) validateFunctionCall(av, `${where}.args.${ak}`, depth + 1);
      else if (isPlainObject(av) && "@path" in av) validateDataBinding(av, `${where}.args.${ak}`);
      else if (Array.isArray(av)) {
        av.forEach((item, idx) => {
          if (isPlainObject(item) && "@call" in item) validateFunctionCall(item, `${where}.args.${ak}[${idx}]`, depth + 1);
          else if (isPlainObject(item) && "@path" in item) validateDataBinding(item, `${where}.args.${ak}[${idx}]`);
        });
      }
    }
  }
  if (v["@call"] === "openSpace") {
    if (!isPlainObject(v.args)) throw new Error(`${where}.args must be an object with a non-empty "space" string.`);
    for (const ak of Object.keys(v.args)) {
      if (ak !== "space" && ak !== "panel") {
        throw new Error(`${where}.args has unknown openSpace argument "${ak}".`);
      }
    }
    if (v.args.space === undefined) {
      throw new Error(`${where}.args.space is required for openSpace.`);
    }
    validateDynamic(v.args.space, "string", `${where}.args.space`);
    if (typeof v.args.space === "string" && !v.args.space.trim()) {
      throw new Error(`${where}.args.space must be a non-empty string.`);
    }
    if (v.args.panel !== undefined) {
      validateDynamic(v.args.panel, "string", `${where}.args.panel`);
    }
  }
}

function validateDynamic(v, kind, where) {
  if (isPlainObject(v)) {
    if ("@path" in v) {
      validateDataBinding(v, where);
      return;
    }
    if ("@call" in v) {
      validateFunctionCall(v, where);
      return;
    }
    if (kind === "any") {
      for (const key of Object.keys(v)) {
        if (/^@([^@]|$)/.test(key)) throw new Error(`${where} cannot use reserved @-prefixed key "${key}".`);
      }
      return;
    }
    throw new Error(`${where} must be ${KIND_PHRASES[kind] ?? `a ${kind}`}, or a binding like {"@path": "/items"}, not an object.`);
  }
  if (kind === "string" && typeof v === "string") {
    if (v.length > A2UI_LIMITS.maxStringLength) throw new Error(`${where} string exceeds maximum length.`);
    return;
  }
  if (kind === "number" && typeof v === "number" && Number.isFinite(v)) return;
  if (kind === "boolean" && typeof v === "boolean") return;
  if (kind === "stringList" && Array.isArray(v) && v.every((s) => typeof s === "string")) return;
  if (kind === "array" && Array.isArray(v)) return;
  if (kind === "any" && (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || Array.isArray(v))) return;
  throw new Error(`${where} must be ${KIND_PHRASES[kind] ?? `a ${kind}`}, or a binding like {"@path": "/items"}, not ${describeJsonType(v)}.`);
}

const KIND_PHRASES = {
  string: "a string",
  number: "a number",
  boolean: "true or false",
  stringList: "an array of strings",
  array: "an array",
  any: "a JSON value",
};

function describeJsonType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "string") return "a string";
  if (typeof v === "number") return "a number";
  if (typeof v === "boolean") return "a boolean";
  return "an object";
}

function validateChildList(v, where) {
  if (Array.isArray(v)) {
    if (v.length > A2UI_LIMITS.maxComponents) throw new Error(`${where} exceeds component limit.`);
    for (const id of v) {
      if (typeof id !== "string" || !id.trim()) throw new Error(`${where} entries must be non-empty component IDs.`);
    }
    return;
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    if (keys.length !== 2 || typeof v.componentId !== "string" || !v.componentId.trim() || typeof v.path !== "string" || !v.path.trim()) {
      throw new Error(`${where} template must specify only "componentId" and "path" strings.`);
    }
    return;
  }
  throw new Error(`${where} must be an array of component IDs or a {componentId, path} template.`);
}

function validateAccessibility(a11y, where) {
  if (a11y === undefined) return;
  if (!isPlainObject(a11y)) throw new Error(`${where}.@accessibility must be an object.`);
  const allowed = new Set(["label", "description", "live", "hidden"]);
  for (const key of Object.keys(a11y)) {
    if (!allowed.has(key)) throw new Error(`${where}.@accessibility has unknown property "${key}".`);
  }
  if (a11y.label !== undefined) validateDynamic(a11y.label, "string", `${where}.@accessibility.label`);
  if (a11y.description !== undefined) validateDynamic(a11y.description, "string", `${where}.@accessibility.description`);
  if (a11y.live !== undefined && !["off", "polite", "assertive"].includes(a11y.live)) {
    throw new Error(`${where}.@accessibility.live must be "off", "polite", or "assertive".`);
  }
  if (a11y.hidden !== undefined) validateDynamic(a11y.hidden, "boolean", `${where}.@accessibility.hidden`);
}

function validateChecks(checks, where) {
  if (checks === undefined) return;
  if (!Array.isArray(checks) || checks.length > 20) throw new Error(`${where}.@checks must be an array (max 20).`);
  for (const [i, rule] of checks.entries()) {
    if (!isPlainObject(rule) || !rule.condition) throw new Error(`${where}.@checks[${i}] needs a condition.`);
    const keys = Object.keys(rule);
    if (keys.some((k) => k !== "condition" && k !== "message")) {
      throw new Error(`${where}.@checks[${i}] has unknown property.`);
    }
    if (isPlainObject(rule.condition) && "@path" in rule.condition) {
      validateDataBinding(rule.condition, `${where}.@checks[${i}].condition`);
    } else if (isPlainObject(rule.condition) && "@call" in rule.condition) {
      validateFunctionCall(rule.condition, `${where}.@checks[${i}].condition`);
    } else {
      throw new Error(`${where}.@checks[${i}].condition must be a DataBinding or FunctionCall.`);
    }
    if (rule.message !== undefined && typeof rule.message !== "string") {
      throw new Error(`${where}.@checks[${i}].message must be a string.`);
    }
  }
}

function validateAction(action, where) {
  if (!isPlainObject(action)) throw new Error(`${where}.action must be an object.`);
  const keys = Object.keys(action);
  if (keys.length !== 1 || (keys[0] !== "event" && keys[0] !== "functionCall")) {
    throw new Error(`${where}.action must contain exactly one of "event" or "functionCall".`);
  }
  if (action.event !== undefined) {
    const ev = action.event;
    if (!isPlainObject(ev) || typeof ev.name !== "string" || !ev.name.trim()) {
      throw new Error(`${where}.action.event requires a non-empty string "name".`);
    }
    for (const k of Object.keys(ev)) {
      if (!["name", "userMessage", "context"].includes(k)) {
        throw new Error(`${where}.action.event has unknown property "${k}".`);
      }
    }
    if (ev.userMessage !== undefined) validateDynamic(ev.userMessage, "string", `${where}.action.event.userMessage`);
    if (ev.context !== undefined) {
      if (!isPlainObject(ev.context)) throw new Error(`${where}.action.event.context must be an object.`);
      for (const [ck, cv] of Object.entries(ev.context)) {
        if (FORBIDDEN_KEYS.has(ck)) throw new Error(`Forbidden context key "${ck}".`);
        validateDynamic(cv, "any", `${where}.action.event.context.${ck}`);
      }
    }
  } else {
    validateFunctionCall(action.functionCall, `${where}.action.functionCall`);
  }
}

// ── Catalog Definition Validation & Registry ($schema / $id / catalogId) ───

const CATALOG_TOP_KEYS = new Set([
  "$schema",
  "$id",
  "protocolVersion",
  "catalogVersion",
  "$defs",
  "title",
  "description",
  "catalogId",
  "metadata",
  "instructions",
  "components",
  "functions",
]);

function hasChildRefSchema(propSchema) {
  if (!isPlainObject(propSchema)) return null;
  if (typeof propSchema.$ref === "string") {
    if (propSchema.$ref.endsWith("/$defs/Child") || propSchema.$ref.endsWith("/$defs/ComponentId")) return "single";
    if (propSchema.$ref.endsWith("/$defs/ChildList")) return "list";
  }
  return null;
}

/**
 * Validates an inline or registered A2UI v1.0 catalog definition per `catalog_definition.json`,
 * including ComponentId/ChildList slot inspection, Surface prohibition, and FunctionDefinition rules.
 */
export function validateCatalogDefinition(raw) {
  if (!isPlainObject(raw)) throw new Error("Catalog definition must be a JSON object.");
  if (byteSize(raw) > A2UI_LIMITS.maxInlineCatalogBytes) {
    throw new Error(`Catalog definition exceeds ${A2UI_LIMITS.maxInlineCatalogBytes} bytes.`);
  }
  const cat = sanitizeJsonValue(raw);
  validateUrlAnnotations(cat);
  for (const key of Object.keys(cat)) {
    if (!CATALOG_TOP_KEYS.has(key)) throw new Error(`Catalog definition has unknown top-level property "${key}".`);
  }
  if (typeof cat.catalogId !== "string" || !cat.catalogId.trim()) {
    throw new Error('Catalog definition requires a non-empty string "catalogId".');
  }
  if (cat.$schema !== undefined && typeof cat.$schema !== "string") {
    throw new Error("Catalog $schema must be a string.");
  }
  if (cat.$id !== undefined && typeof cat.$id !== "string") {
    throw new Error("Catalog $id must be a string.");
  }
  if (cat.protocolVersion !== undefined && !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?/.test(String(cat.protocolVersion))) {
    throw new Error(`Catalog protocolVersion "${cat.protocolVersion}" is not valid semver.`);
  }
  if (cat.catalogVersion !== undefined && (!Number.isInteger(cat.catalogVersion) || cat.catalogVersion < 1)) {
    throw new Error(`Catalog catalogVersion "${cat.catalogVersion}" must be a positive integer.`);
  }
  if (cat.metadata !== undefined) {
    if (!isPlainObject(cat.metadata)) throw new Error("Catalog metadata must be an object.");
    for (const k of Object.keys(cat.metadata)) {
      if (k !== "extensions") throw new Error(`Catalog metadata has unknown property "${k}".`);
    }
    validateExtensions(cat.metadata.extensions, "catalog.metadata");
  }

  const componentSchemas = {};
  if (cat.components !== undefined) {
    if (!isPlainObject(cat.components)) throw new Error("Catalog components must be an object.");
    for (const [compName, def] of Object.entries(cat.components)) {
      if (compName === "Surface") throw new Error('Catalog must not define reserved component "Surface".');
      if (!isPlainObject(def)) throw new Error(`Catalog component "${compName}" definition must be an object.`);
      if ("anyOf" in def || "oneOf" in def) {
        throw new Error(`Catalog component "${compName}" cannot use top-level anyOf/oneOf.`);
      }
      if (def.allowedParents !== undefined && (!Array.isArray(def.allowedParents) || !def.allowedParents.every((s) => typeof s === "string"))) {
        throw new Error(`Catalog component "${compName}" allowedParents must be a string array.`);
      }
      if (def.allowedChildren !== undefined && (!Array.isArray(def.allowedChildren) || !def.allowedChildren.every((s) => typeof s === "string"))) {
        throw new Error(`Catalog component "${compName}" allowedChildren must be a string array.`);
      }
      const childSlots = {};
      if (isPlainObject(def.properties)) {
        for (const [propName, propDef] of Object.entries(def.properties)) {
          const slotKind = hasChildRefSchema(propDef);
          if (slotKind) childSlots[propName] = slotKind;
        }
      }
      componentSchemas[compName] = {
        ...def,
        childSlots,
      };
    }
  }

  const functionSchemas = {};
  if (cat.functions !== undefined) {
    if (!isPlainObject(cat.functions)) throw new Error("Catalog functions must be an object.");
    for (const [fnName, def] of Object.entries(cat.functions)) {
      if (!isPlainObject(def)) throw new Error(`Catalog function "${fnName}" definition must be an object.`);
      if (def.type !== "object" || !isPlainObject(def.properties) || !isPlainObject(def.properties["@call"]) || typeof def.properties["@call"].const !== "string") {
        throw new Error(`Catalog function "${fnName}" must define type:"object" and properties["@call"].const.`);
      }
      if (!Array.isArray(def.required) || !def.required.includes("@call")) {
        throw new Error(`Catalog function "${fnName}" must include "@call" in required.`);
      }
      if (!RETURN_TYPES.has(def.returnType)) {
        throw new Error(`Catalog function "${fnName}" has invalid returnType "${def.returnType}".`);
      }
      const allowedCallers = def.allowedCallers ?? "rendererOnly";
      if (!ALLOWED_CALLERS.has(allowedCallers)) {
        throw new Error(`Catalog function "${fnName}" has invalid allowedCallers "${allowedCallers}".`);
      }
      const requiresUserActivation = def.requiresUserActivation === true;
      if (requiresUserActivation && allowedCallers !== "rendererOnly") {
        throw new Error(`Catalog function "${fnName}" sets requiresUserActivation:true so allowedCallers must be "rendererOnly".`);
      }
      functionSchemas[fnName] = {
        ...def,
        returnType: def.returnType,
        allowedCallers,
        requiresUserActivation,
      };
    }
  }

  return {
    catalogId: cat.catalogId.trim(),
    ...(cat.$schema ? { $schema: cat.$schema } : {}),
    ...(cat.$id ? { $id: cat.$id } : {}),
    ...(cat.$defs ? { $defs: cat.$defs } : {}),
    protocolVersion: cat.protocolVersion || "1.0",
    ...(cat.title ? { title: cat.title } : {}),
    ...(cat.description ? { description: cat.description } : {}),
    components: componentSchemas,
    functions: functionSchemas,
  };
}

/** Builds a merged catalog registry from built-in Basic + Botkins catalogs plus any registered/inline catalogs. */
export function buildCatalogRegistry(extraCatalogs = []) {
  const registry = new Map();
  registry.set(A2UI_BASIC_CATALOG_ID, {
    catalogId: A2UI_BASIC_CATALOG_ID,
    builtin: "basic",
    components: A2UI_BASIC_COMPONENTS,
    functions: A2UI_BASIC_FUNCTION_DEFS,
  });
  registry.set(A2UI_BOTKINS_CATALOG_ID, {
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    builtin: "botkins",
    components: A2UI_BOTKINS_COMPONENTS,
    functions: A2UI_BOTKINS_FUNCTION_DEFS,
  });
  if (Array.isArray(extraCatalogs)) {
    for (const raw of extraCatalogs.slice(0, A2UI_LIMITS.maxInlineCatalogs)) {
      const parsed = raw?.components instanceof Set ? raw : validateCatalogDefinition(raw);
      registry.set(parsed.catalogId, parsed);
    }
  }
  return registry;
}

/** Looks up a declared function definition across the active catalogs for a surface or explicit catalogId. */
export function lookupCatalogFunction(functionName, catalogId, { surfaceCatalogId = A2UI_BASIC_CATALOG_ID, inlineCatalogs = [], extraCatalogs = [] } = {}) {
  const registry = buildCatalogRegistry([...(extraCatalogs || []), ...(inlineCatalogs || [])]);
  const targetCatalogId = catalogId || surfaceCatalogId || A2UI_BASIC_CATALOG_ID;
  const cat = registry.get(targetCatalogId);
  if (!cat) return null;
  const fn = cat.functions?.[functionName];
  if (!fn) return null;
  return { catalogId: targetCatalogId, name: functionName, def: fn };
}

/** Validates a function's return value against its declared A2UI `returnType` (and optional returnSchema). */
export function validateFunctionReturnValue(value, fnDef) {
  if (!fnDef) return { valid: false, message: "Unknown function definition." };
  const rt = fnDef.returnType || "any";
  switch (rt) {
    case "any":
      return { valid: true };
    case "void":
      return value === null || value === undefined
        ? { valid: true }
        : { valid: false, message: 'Function declared returnType "void" must return null/undefined.' };
    case "string":
      return typeof value === "string"
        ? { valid: true }
        : { valid: false, message: `Expected string return value, got ${typeof value}.` };
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? { valid: true }
        : { valid: false, message: `Expected finite number return value, got ${typeof value}.` };
    case "boolean":
      return typeof value === "boolean"
        ? { valid: true }
        : { valid: false, message: `Expected boolean return value, got ${typeof value}.` };
    case "array":
      return Array.isArray(value)
        ? { valid: true }
        : { valid: false, message: "Expected array return value." };
    case "object":
      return isPlainObject(value)
        ? { valid: true }
        : { valid: false, message: "Expected plain JSON object return value." };
    case "validationResult":
      if (!isPlainObject(value) || typeof value.valid !== "boolean") {
        return { valid: false, message: 'Expected ValidationResult object with boolean "valid".' };
      }
      if (value.severity !== undefined && !["error", "warning", "info"].includes(value.severity)) {
        return { valid: false, message: `Invalid ValidationResult severity "${value.severity}".` };
      }
      return { valid: true };
    default:
      return { valid: false, message: `Unsupported returnType "${rt}".` };
  }
}

const COMMON_PROPS = new Set(["id", "component", "@catalogId", "@accessibility", "@metadata", "weight"]);
const CHECKABLE_COMPONENTS = new Set(["Button", "TextField", "CheckBox", "ChoicePicker", "Slider", "DateTimeInput"]);

const BASIC_COMPONENT_ALLOWED_PROPS = {
  Text: new Set([...COMMON_PROPS, "text", "variant"]),
  Image: new Set([...COMMON_PROPS, "url", "description", "fit", "variant"]),
  Icon: new Set([...COMMON_PROPS, "name"]),
  Video: new Set([...COMMON_PROPS, "url", "posterUrl"]),
  AudioPlayer: new Set([...COMMON_PROPS, "url", "description"]),
  Row: new Set([...COMMON_PROPS, "children", "justify", "align"]),
  Column: new Set([...COMMON_PROPS, "children", "justify", "align"]),
  List: new Set([...COMMON_PROPS, "children", "direction", "align"]),
  Card: new Set([...COMMON_PROPS, "child"]),
  Tabs: new Set([...COMMON_PROPS, "tabs"]),
  Modal: new Set([...COMMON_PROPS, "trigger", "content"]),
  Divider: new Set([...COMMON_PROPS, "axis"]),
  Button: new Set([...COMMON_PROPS, "@checks", "child", "labelTemplate", "confirm", "variant", "action"]),
  TextField: new Set([...COMMON_PROPS, "@checks", "label", "value", "placeholder", "variant"]),
  CheckBox: new Set([...COMMON_PROPS, "@checks", "label", "value"]),
  ChoicePicker: new Set([...COMMON_PROPS, "@checks", "label", "variant", "options", "value", "displayStyle", "filterable"]),
  Slider: new Set([...COMMON_PROPS, "@checks", "label", "min", "max", "value", "steps"]),
  DateTimeInput: new Set([...COMMON_PROPS, "@checks", "value", "enableDate", "enableTime", "min", "max", "label"]),
};

const BOTKINS_COMPONENT_ALLOWED_PROPS = {
  BotAvatar: new Set([...COMMON_PROPS, "botId", "name", "role", "status", "expression", "state", "animated", "action", "size"]),
  Badge: new Set([...COMMON_PROPS, "label", "tone", "icon"]),
  StatusBadge: new Set([...COMMON_PROPS, "label", "tone", "pulse"]),
  Metric: new Set([...COMMON_PROPS, "label", "value", "note", "delta", "tone"]),
  Progress: new Set([...COMMON_PROPS, "label", "value", "max", "valueLabel", "note", "tone"]),
  Chart: new Set([...COMMON_PROPS, "kind", "title", "labels", "series", "items", "unit"]),
  Table: new Set([...COMMON_PROPS, "title", "columns", "rows", "emptyText"]),
  TaskCard: new Set([...COMMON_PROPS, "title", "summary", "status", "priority", "botName", "due", "child", "action", "actionLabel"]),
  ApprovalCard: new Set([...COMMON_PROPS, "title", "summary", "status", "risk", "approveLabel", "rejectLabel", "approveAction", "rejectAction", "child"]),
  NutritionFacts: new Set([...COMMON_PROPS, "title", "subtitle", "servings", "servingSize", "calories", "nutrients", "vitamins", "footnote"]),
  ScheduleStrip: new Set([...COMMON_PROPS, "title", "items", "activeId", "action"]),
  Checklist: new Set([...COMMON_PROPS, "title", "items", "showCount", "action"]),
  ActionRow: new Set([...COMMON_PROPS, "icon", "title", "subtitle", "badge", "badgeTone", "status", "actions"]),
  PipelineStepper: new Set([...COMMON_PROPS, "title", "subtitle", "steps", "orientation"]),
  TriageList: new Set([...COMMON_PROPS, "title", "items", "draftPathPrefix"]),
  ControlGrid: new Set([...COMMON_PROPS, "title", "columns", "scenes", "activeScene", "tiles"]),
  CompareCards: new Set([...COMMON_PROPS, "title", "options", "selected", "labelPath", "action"]),
  SlotGrid: new Set([...COMMON_PROPS, "title", "days", "selected", "labelPath", "action"]),
  CardDeck: new Set([
    ...COMMON_PROPS,
    "title",
    "subtitle",
    "activeIndex",
    "completedPath",
    "autoAdvance",
    "allowSkip",
    "skipLabel",
    "completeTitle",
    "completeSubtitle",
    "completeAction",
    "completeActionLabel",
    "tone",
    "confirm",
    "steps",
  ]),
  HeroArtifact: new Set([
    ...COMMON_PROPS,
    "variant",
    "tone",
    "eyebrow",
    "meta",
    "title",
    "subtitle",
    "value",
    "delta",
    "badge",
    "badgeTone",
    "icon",
    "additions",
    "deletions",
    "items",
  ]),
  OptionList: new Set([
    ...COMMON_PROPS,
    "presentation",
    "title",
    "subtitle",
    "trigger",
    "triggerLabel",
    "triggerLabelTemplate",
    "triggerVariant",
    "confirmLabel",
    "confirmLabelTemplate",
    "options",
    "selected",
    "labelPath",
    "completeStep",
    "tone",
    "confirm",
    "action",
  ]),
  Collapsible: new Set([
    ...COMMON_PROPS,
    "label",
    "expandedLabel",
    "defaultOpen",
    "openPath",
    "variant",
    "child",
    "children",
  ]),
  Banner: new Set([
    ...COMMON_PROPS,
    "tone",
    "heroValue",
    "heroSubtitle",
    "stats",
    "segments",
    "axisLabels",
  ]),
  QuestionCard: new Set([
    ...COMMON_PROPS,
    "questions",
    "activeIndex",
    "answersPath",
    "status",
    "allowSkip",
    "allowDismiss",
    "backLabel",
    "skipLabel",
    "continueLabel",
    "submitLabel",
    "submittedTitle",
    "submittedSubtitle",
    "submitAction",
    "dismissAction",
    "confirm",
  ]),
};

/** Every property each built-in component accepts (anything else is rejected). */
export const A2UI_COMPONENT_PROPS = Object.freeze({ ...BASIC_COMPONENT_ALLOWED_PROPS, ...BOTKINS_COMPONENT_ALLOWED_PROPS });

const TONES = "neutral|positive|warning|negative|accent";
const CONFIRM_SHAPE = `{prompt, confirmLabel?, cancelLabel?, tone?: ${TONES}}`;
const ACTION_SHAPE = '{event: {name, context?}} or {functionCall: {"@call": "openUrl", args: {url}}}';

/**
 * The exact fields of every built-in component, in the shape a model writes them: required fields
 * first, optional ones marked `?`, item shapes inline. One table feeds the render_ui description
 * and every validation error, so a model of any size learns the real contract from either. A test
 * keeps the top-level names equal to the allowed-property sets above. Any field may instead be
 * bound to the data model with {"@path": "/pointer"}.
 */
export const A2UI_COMPONENT_FIELDS = Object.freeze({
  Text: "text, variant?: h1|h2|h3|h4|h5|body|caption|eyebrow|meta|tabular",
  Image: "url, description?, fit?: contain|cover|fill|none|scaleDown, variant?: icon|avatar|smallFeature|mediumFeature|largeFeature|header",
  Icon: "name",
  Video: "url, posterUrl?",
  AudioPlayer: "url, description?",
  Row: "children: [component ids], justify?: start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align?: start|center|end|stretch",
  Column: "children: [component ids], justify?: start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align?: start|center|end|stretch",
  List: "children: [component ids], direction?: vertical|horizontal, align?: start|center|end|stretch",
  Card: "child: component id",
  Tabs: "tabs: [{title, child: component id}]",
  Modal: "trigger: component id, content: component id",
  Divider: "axis?: horizontal|vertical",
  Button: `action: ${ACTION_SHAPE}, child: component id of a Text (or labelTemplate: "Book {{label}}"), variant?: default|primary|borderless, confirm?: ${CONFIRM_SHAPE}, @checks?`,
  TextField: "label, value, placeholder?, variant?: shortText|longText|number|obscured, @checks?",
  CheckBox: "label, value: boolean, @checks?",
  ChoicePicker: "options: [{label, value}], value: [strings], label?, variant?: mutuallyExclusive|multipleSelection, displayStyle?: checkbox|chips, filterable?: boolean, @checks?",
  Slider: "max: number, value: number, min?: number, label?, steps?: integer, @checks?",
  DateTimeInput: "value, label?, enableDate?: boolean, enableTime?: boolean, min?, max?, @checks?",
  BotAvatar: "name, botId?, role?, status?: idle|working|online|offline|error, expression?, state?, animated?: boolean, size?: sm|md|lg, action?",
  Badge: `label, tone?: ${TONES}, icon?`,
  StatusBadge: `label, tone?: ${TONES}, pulse?: boolean`,
  Metric: `label, value, note?, delta?, tone?: ${TONES}`,
  Progress: `label, value: number, max: number, valueLabel?, note?, tone?: ${TONES}`,
  Chart: "kind: bar|line, items: [{label, value: number}] (or labels: [strings] with series: [{name, values: [numbers]}]), title?, unit?",
  Table: "columns: [strings], rows: [[strings]], title?, emptyText?",
  TaskCard: "title, summary?, status?, priority?: low|normal|high|urgent, botName?, due?, child?: component id, action?, actionLabel?",
  ApprovalCard: "title, summary?, status?: pending|approved|rejected, risk?: low|medium|high, approveLabel?, rejectLabel?, approveAction?, rejectAction?, child?: component id",
  NutritionFacts: "calories, nutrients: [{name, amount?, dailyValue?, indent?: 0|1|2, bold?: boolean}], title?, subtitle?, servings?, servingSize?, vitamins?: [same as nutrients], footnote?",
  ScheduleStrip: `items: [{id, time, title, duration?, tag?, tone?: ${TONES}}], title?, activeId?, action?`,
  Checklist: `items: [{id, label, done?: boolean, note?, pill?, pillTone?: ${TONES}, actionLabel?, action?}], title?, showCount?: boolean, action?`,
  ActionRow: `title, subtitle?, icon?, badge?, badgeTone?: ${TONES}, status?: pending|confirmed|dismissed, actions?: [{id, label or labelTemplate, variant?: default|primary|borderless, tone?, nextStatus?: confirmed|dismissed, confirm?: ${CONFIRM_SHAPE}, action?}]`,
  PipelineStepper: "steps: [{id, label, status?: idle|running|done|failed, sublabel?, progress?: 0-100}], title?, subtitle?, orientation?: horizontal|vertical",
  TriageList: `items: [{id, title, subtitle?, meta?, badge?, badgeTone?: ${TONES}, actions?: [{id, label, kind?: reply, tone?, confirm?, action?}]}], title?, draftPathPrefix?: "/pointer"`,
  ControlGrid: "tiles: [{id, label, kind?: toggle|confirmToggle|slider|stepper|counter, value?, subtitle?, icon?, unit?, min?, max?, step?, target?, action?}], title?, columns?: 1|2|3, scenes?: [{id, label, action?}], activeScene?",
  CompareCards: `options: [{id, title, value?, price?, tag?, tagTone?: ${TONES}, note?, specs?: [strings]}], title?, selected?, labelPath?: "/pointer", action?`,
  SlotGrid: "days: [{label, slots: [{id, label, value?, disabled?: boolean}]}], title?, selected?, labelPath?: \"/pointer\", action?",
  CardDeck: `steps: [{id, label, child: component id, icon?, subtitle?, status?, skippable?: boolean}] (1-12), title?, subtitle?, activeIndex?: number, completedPath?: "/pointer", autoAdvance?: boolean, allowSkip?: boolean, skipLabel?, completeTitle?, completeSubtitle?, completeAction?, completeActionLabel?, tone?: ${TONES}, confirm?: ${CONFIRM_SHAPE}`,
  HeroArtifact: `variant: calendar|weather|alert|receipt|bill|pr-checks|home-scene|habit-rings|bot-team|metric-hero, tone?: lavender|sage|peach|blue|neutral, eyebrow?, meta?, title?, subtitle?, value?, delta?, badge?, badgeTone?: ${TONES}, icon?, additions?: number, deletions?: number, items?: [{label, value?, status?, time?}]`,
  OptionList: `options: [{id, title, value?, subtitle?, badge?, disabled?: boolean}], presentation?: inline|sheet, title?, subtitle?, selected?, labelPath?: "/pointer", trigger?: component id, triggerLabel?, triggerLabelTemplate?, triggerVariant?: button|row, confirmLabel?, confirmLabelTemplate?, completeStep?: boolean, tone?: ${TONES}, confirm?: ${CONFIRM_SHAPE}, action?`,
  Collapsible: "label, child: component id (or children: [component ids]), expandedLabel?, defaultOpen?: boolean, openPath?: \"/pointer\", variant?: subtle|row|card",
  Banner: "tone?: dawn|day|dusk|night|clear|cloudy|rain|lavender|sage|peach|slate, heroValue?, heroSubtitle?, stats?: [{value, label}] (max 3), segments?: [{startPct: 0-100, widthPct: 0-100, tone: work|accent|warning|negative|muted, label?}], axisLabels?: [strings]",
  QuestionCard: `questions: [{id, prompt, options: [{id, label, description?, badge?}] (1-9), description?, allowCustom?: boolean, customPlaceholder?, skippable?: boolean}] (1-12), activeIndex?: number, answersPath?: "/pointer", status?, allowSkip?: boolean, allowDismiss?: boolean, backLabel?, skipLabel?, continueLabel?, submitLabel?, submittedTitle?, submittedSubtitle?, submitAction?, dismissAction?, confirm?: ${CONFIRM_SHAPE}`,
});

/** "ScheduleStrip fields: items: [...], title?, ..." for one built-in component, or "" for others. */
function fieldsHint(type) {
  const fields = Object.hasOwn(A2UI_COMPONENT_FIELDS, type) ? A2UI_COMPONENT_FIELDS[type] : "";
  return fields ? `${type} fields: ${fields}.` : "";
}

const NUTRITION_ROW_KEYS = new Set(["name", "amount", "dailyValue", "indent", "bold"]);

function validateNutritionRows(rows, where) {
  if (isPlainObject(rows) && ("@path" in rows || "@call" in rows)) {
    validateDynamic(rows, "any", where);
    return;
  }
  if (!Array.isArray(rows)) throw new Error(`${where} must be an array of rows or {"@path": "..."}.`);
  if (rows.length > 40) throw new Error(`${where} allows at most 40 rows.`);
  rows.forEach((row, i) => {
    const rw = `${where}[${i}]`;
    if (!isPlainObject(row)) throw new Error(`${rw} must be an object.`);
    for (const k of Object.keys(row)) {
      if (!NUTRITION_ROW_KEYS.has(k)) throw new Error(`${rw} has unknown property "${k}".`);
    }
    if (row.name === undefined) throw new Error(`${rw} requires "name".`);
    validateDynamic(row.name, "string", `${rw}.name`);
    for (const k of ["amount", "dailyValue"]) {
      if (row[k] === undefined || (typeof row[k] === "number" && Number.isFinite(row[k]))) continue;
      validateDynamic(row[k], "string", `${rw}.${k}`);
    }
    if (row.indent !== undefined && (!Number.isInteger(row.indent) || row.indent < 0 || row.indent > 2)) {
      throw new Error(`${rw}.indent must be 0, 1 or 2.`);
    }
    if (row.bold !== undefined && typeof row.bold !== "boolean") throw new Error(`${rw}.bold must be a boolean.`);
  });
}

const JUSTIFY_VALUES = new Set(["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"]);
const ALIGN_VALUES = new Set(["start", "center", "end", "stretch"]);

function validateActionConfirm(confirm, where) {
  if (!isPlainObject(confirm)) throw new Error(`${where}.confirm must be an object.`);
  for (const k of Object.keys(confirm)) {
    if (!["prompt", "confirmLabel", "cancelLabel", "tone"].includes(k)) {
      throw new Error(`${where}.confirm has unknown property "${k}".`);
    }
  }
  if (confirm.prompt === undefined) throw new Error(`${where}.confirm requires "prompt".`);
  validateDynamic(confirm.prompt, "string", `${where}.confirm.prompt`);
  if (confirm.confirmLabel !== undefined) validateDynamic(confirm.confirmLabel, "string", `${where}.confirm.confirmLabel`);
  if (confirm.cancelLabel !== undefined) validateDynamic(confirm.cancelLabel, "string", `${where}.confirm.cancelLabel`);
  if (confirm.tone !== undefined && !TONE_VALUES.has(confirm.tone)) {
    throw new Error(`${where}.confirm invalid tone "${confirm.tone}".`);
  }
}

/**
 * Runs `check` on a built-in component and reports every problem in it at once: each unknown
 * property, and each bad or missing field. After a field fails, it gets a valid stand-in of its type
 * and the component is checked again, so the next problem shows. Stand-ins only steer the search;
 * a component with any problem is never returned.
 */
function checkBuiltinComponent(comp, allowed, where, check) {
  const type = comp.component;
  const unknown = Object.keys(comp).filter((key) => !allowed.has(key));
  const problems = [];
  if (unknown.length) {
    const names = unknown.map((k) => `"${k}"`).join(", ");
    const hint = unknown.includes("type") ? ' Name the component with "component", not "type".' : "";
    problems.push(`${where} (${type}) has unknown ${unknown.length === 1 ? "property" : "properties"} ${names}.${hint} ${fieldsHint(type)}`);
  }
  let probe = unknown.length ? Object.fromEntries(Object.entries(comp).filter(([key]) => allowed.has(key))) : comp;
  const setAside = new Set();
  for (let round = 0; round < 16; round++) {
    try {
      check(probe);
      break;
    } catch (err) {
      const message = String(err?.message ?? err);
      // A stand-in that cannot satisfy the check (a pair of fields, a non-empty list) fails the same way again.
      if (problems.some((p) => p === message || p.startsWith(`${message} `))) break;
      // The field list goes with the first problem of this component only, so it is said once.
      problems.push(problems.length ? message : `${message} ${fieldsHint(type)}`);
      const field = failedField(message, where, type);
      if (!field || setAside.has(field) || field === "id" || field === "component") break;
      setAside.add(field);
      probe = { ...probe, [field]: standIn(type, field) };
    }
  }
  throwProblems(problems);
}

/** The top-level field a component check failed on, read from its message, or "" when unclear. */
function failedField(message, where, type) {
  if (message.startsWith(`${where}.`)) return /^[@\w]+/.exec(message.slice(where.length + 1))?.[0] ?? "";
  const head = `${where} (${type}) `;
  if (!message.startsWith(head)) return "";
  const rest = message.slice(head.length);
  return (
    /^requires [^"]*?"([@\w]+)"/.exec(rest)?.[1] ??
    /^(?:requires|invalid) (\w+)\b/.exec(rest)?.[1] ??
    /^(\w+) (?:must|allows|cannot)\b/.exec(rest)?.[1] ??
    ""
  );
}

/** A value of the type a missing field takes, per A2UI_COMPONENT_FIELDS, used only to keep checking. */
function standIn(type, field) {
  const fields = Object.hasOwn(A2UI_COMPONENT_FIELDS, type) ? A2UI_COMPONENT_FIELDS[type] : "";
  const spec = new RegExp(`(?:^|, |\\(or |with )${field.replace("@", "\\@")}\\??(?:: ([^,]+))?`).exec(fields)?.[1]?.trim() ?? "";
  if (spec.startsWith("[")) return [];
  if (spec.startsWith("{event") || spec.startsWith("Action")) return { event: { name: "placeholder" } };
  if (spec.startsWith("{")) return {};
  if (/^(number|integer|0-100)/.test(spec)) return 1;
  if (spec.startsWith("boolean")) return false;
  const choice = /^([\w-]+)\|/.exec(spec);
  return choice ? choice[1] : "placeholder";
}

function validateBotkinsComponent(comp, where) {
  checkBuiltinComponent(comp, BOTKINS_COMPONENT_ALLOWED_PROPS[comp.component], where, (c) => validateBotkinsFields(c, where));
}

function validateBotkinsFields(comp, where) {
  const type = comp.component;
  if (type !== "HeroArtifact" && type !== "Banner" && comp.tone !== undefined && !TONE_VALUES.has(comp.tone)) {
    throw new Error(`${where} (${type}) invalid tone "${comp.tone}".`);
  }
  switch (type) {
    case "BotAvatar":
      if (comp.name === undefined) throw new Error(`${where} (BotAvatar) requires "name".`);
      validateDynamic(comp.name, "string", `${where}.name`);
      if (comp.botId !== undefined) validateDynamic(comp.botId, "string", `${where}.botId`);
      if (comp.role !== undefined) validateDynamic(comp.role, "string", `${where}.role`);
      if (comp.status !== undefined && !["idle", "working", "online", "offline", "error"].includes(comp.status)) {
        throw new Error(`${where} (BotAvatar) invalid status "${comp.status}".`);
      }
      if (comp.expression !== undefined) {
        validateDynamic(comp.expression, "string", `${where}.expression`);
        if (typeof comp.expression === "string" && !normalizeAvatarState(comp.expression)) {
          throw new Error(`${where} (BotAvatar) invalid expression "${comp.expression}". Expected one of: ${AVATAR_EXPRESSIONS.join(", ")}.`);
        }
      }
      if (comp.state !== undefined) {
        validateDynamic(comp.state, "string", `${where}.state`);
        if (typeof comp.state === "string" && !normalizeAvatarState(comp.state)) {
          throw new Error(`${where} (BotAvatar) invalid state "${comp.state}". Expected one of: ${AVATAR_EXPRESSIONS.join(", ")}.`);
        }
      }
      if (comp.animated !== undefined) validateDynamic(comp.animated, "boolean", `${where}.animated`);
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      if (comp.size !== undefined && !["sm", "md", "lg"].includes(comp.size)) {
        throw new Error(`${where} (BotAvatar) invalid size "${comp.size}".`);
      }
      break;
    case "Badge":
      if (comp.label === undefined) throw new Error(`${where} (Badge) requires "label".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.icon !== undefined) validateDynamic(comp.icon, "string", `${where}.icon`);
      break;
    case "StatusBadge":
      if (comp.label === undefined) throw new Error(`${where} (StatusBadge) requires "label".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.pulse !== undefined) validateDynamic(comp.pulse, "boolean", `${where}.pulse`);
      break;
    case "Metric":
      if (comp.label === undefined) throw new Error(`${where} (Metric) requires "label".`);
      if (comp.value === undefined) throw new Error(`${where} (Metric) requires "value".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      validateDynamic(comp.value, "string", `${where}.value`);
      if (comp.note !== undefined) validateDynamic(comp.note, "string", `${where}.note`);
      if (comp.delta !== undefined) validateDynamic(comp.delta, "string", `${where}.delta`);
      break;
    case "Progress":
      if (comp.label === undefined) throw new Error(`${where} (Progress) requires "label".`);
      if (comp.value === undefined) throw new Error(`${where} (Progress) requires "value".`);
      if (comp.max === undefined) throw new Error(`${where} (Progress) requires "max".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      validateDynamic(comp.value, "number", `${where}.value`);
      validateDynamic(comp.max, "number", `${where}.max`);
      if (comp.valueLabel !== undefined) validateDynamic(comp.valueLabel, "string", `${where}.valueLabel`);
      if (comp.note !== undefined) validateDynamic(comp.note, "string", `${where}.note`);
      break;
    case "Chart":
      if (comp.kind !== "bar" && comp.kind !== "line") {
        throw new Error(`${where} (Chart) requires kind "bar" or "line".`);
      }
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.unit !== undefined) validateDynamic(comp.unit, "string", `${where}.unit`);
      if (comp.labels !== undefined) validateDynamic(comp.labels, "any", `${where}.labels`);
      if (comp.series !== undefined) validateDynamic(comp.series, "any", `${where}.series`);
      if (comp.items !== undefined) validateDynamic(comp.items, "any", `${where}.items`);
      if (comp.items === undefined && comp.series === undefined) {
        throw new Error(`${where} (Chart) requires either "items" or "series".`);
      }
      break;
    case "Table":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.columns === undefined) throw new Error(`${where} (Table) requires "columns".`);
      if (comp.rows === undefined) throw new Error(`${where} (Table) requires "rows".`);
      validateDynamic(comp.columns, "any", `${where}.columns`);
      validateDynamic(comp.rows, "any", `${where}.rows`);
      if (comp.emptyText !== undefined) validateDynamic(comp.emptyText, "string", `${where}.emptyText`);
      break;
    case "TaskCard":
      if (comp.title === undefined) throw new Error(`${where} (TaskCard) requires "title".`);
      validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.summary !== undefined) validateDynamic(comp.summary, "string", `${where}.summary`);
      if (comp.status !== undefined) validateDynamic(comp.status, "string", `${where}.status`);
      if (comp.priority !== undefined && !["low", "normal", "high", "urgent"].includes(comp.priority)) {
        throw new Error(`${where} (TaskCard) invalid priority "${comp.priority}".`);
      }
      if (comp.botName !== undefined) validateDynamic(comp.botName, "string", `${where}.botName`);
      if (comp.due !== undefined) validateDynamic(comp.due, "string", `${where}.due`);
      if (comp.child !== undefined && (typeof comp.child !== "string" || !comp.child.trim())) {
        throw new Error(`${where} (TaskCard) child must be a non-empty component ID.`);
      }
      if (comp.action !== undefined) validateAction(comp.action, where);
      if (comp.actionLabel !== undefined) validateDynamic(comp.actionLabel, "string", `${where}.actionLabel`);
      break;
    case "NutritionFacts":
      for (const k of ["title", "subtitle", "servings", "servingSize", "footnote"]) {
        if (comp[k] !== undefined) validateDynamic(comp[k], "string", `${where}.${k}`);
      }
      if (comp.calories === undefined) throw new Error(`${where} (NutritionFacts) requires "calories".`);
      if (!(typeof comp.calories === "number" && Number.isFinite(comp.calories))) {
        validateDynamic(comp.calories, "string", `${where}.calories`);
      }
      if (comp.nutrients === undefined) throw new Error(`${where} (NutritionFacts) requires "nutrients".`);
      validateNutritionRows(comp.nutrients, `${where}.nutrients`);
      if (comp.vitamins !== undefined) validateNutritionRows(comp.vitamins, `${where}.vitamins`);
      break;
    case "ApprovalCard":
      if (comp.title === undefined) throw new Error(`${where} (ApprovalCard) requires "title".`);
      validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.summary !== undefined) validateDynamic(comp.summary, "string", `${where}.summary`);
      if (comp.status !== undefined && !["pending", "approved", "rejected"].includes(comp.status)) {
        throw new Error(`${where} (ApprovalCard) invalid status "${comp.status}".`);
      }
      if (comp.risk !== undefined && !["low", "medium", "high"].includes(comp.risk)) {
        throw new Error(`${where} (ApprovalCard) invalid risk "${comp.risk}".`);
      }
      if (comp.approveLabel !== undefined) validateDynamic(comp.approveLabel, "string", `${where}.approveLabel`);
      if (comp.rejectLabel !== undefined) validateDynamic(comp.rejectLabel, "string", `${where}.rejectLabel`);
      if (comp.approveAction !== undefined) validateAction(comp.approveAction, `${where}.approveAction`);
      if (comp.rejectAction !== undefined) validateAction(comp.rejectAction, `${where}.rejectAction`);
      if (comp.child !== undefined && (typeof comp.child !== "string" || !comp.child.trim())) {
        throw new Error(`${where} (ApprovalCard) child must be a non-empty component ID.`);
      }
      break;
    case "ScheduleStrip":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.items === undefined) throw new Error(`${where} (ScheduleStrip) requires "items".`);
      validateDynamic(comp.items, "array", `${where}.items`);
      if (comp.activeId !== undefined) validateDynamic(comp.activeId, "string", `${where}.activeId`);
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      break;
    case "Checklist":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.items === undefined) throw new Error(`${where} (Checklist) requires "items".`);
      validateDynamic(comp.items, "array", `${where}.items`);
      if (comp.showCount !== undefined) validateDynamic(comp.showCount, "boolean", `${where}.showCount`);
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      break;
    case "ActionRow":
      if (comp.icon !== undefined) validateDynamic(comp.icon, "string", `${where}.icon`);
      if (comp.title === undefined) throw new Error(`${where} (ActionRow) requires "title".`);
      validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.subtitle !== undefined) validateDynamic(comp.subtitle, "string", `${where}.subtitle`);
      if (comp.badge !== undefined) validateDynamic(comp.badge, "string", `${where}.badge`);
      if (comp.badgeTone !== undefined && !TONE_VALUES.has(comp.badgeTone)) {
        throw new Error(`${where} (ActionRow) invalid badgeTone "${comp.badgeTone}".`);
      }
      if (comp.status !== undefined) {
        validateDynamic(comp.status, "string", `${where}.status`);
        if (typeof comp.status === "string" && !["pending", "confirmed", "dismissed"].includes(comp.status)) {
          throw new Error(`${where} (ActionRow) invalid status "${comp.status}".`);
        }
      }
      if (comp.actions !== undefined) {
        if (!Array.isArray(comp.actions) || comp.actions.length > 8) {
          throw new Error(`${where} (ActionRow) actions must be an array of up to 8 items.`);
        }
        comp.actions.forEach((act, ai) => {
          const aw = `${where}.actions[${ai}]`;
          if (!isPlainObject(act)) throw new Error(`${aw} must be an object.`);
          for (const k of Object.keys(act)) {
            if (!["id", "label", "labelTemplate", "variant", "tone", "nextStatus", "action", "confirm"].includes(k)) {
              throw new Error(`${aw} has unknown property "${k}".`);
            }
          }
          if (act.id !== undefined && (typeof act.id !== "string" || !act.id.trim())) {
            throw new Error(`${aw}.id must be a non-empty string.`);
          }
          if (act.label === undefined && act.labelTemplate === undefined) {
            throw new Error(`${aw} requires "label" or "labelTemplate".`);
          }
          if (act.label !== undefined) validateDynamic(act.label, "string", `${aw}.label`);
          if (act.labelTemplate !== undefined) validateDynamic(act.labelTemplate, "string", `${aw}.labelTemplate`);
          if (act.variant !== undefined && !["default", "primary", "borderless"].includes(act.variant)) {
            throw new Error(`${aw} invalid variant "${act.variant}".`);
          }
          if (act.tone !== undefined && !TONE_VALUES.has(act.tone)) {
            throw new Error(`${aw} invalid tone "${act.tone}".`);
          }
          if (act.nextStatus !== undefined && !["pending", "confirmed", "dismissed"].includes(act.nextStatus)) {
            throw new Error(`${aw} invalid nextStatus "${act.nextStatus}".`);
          }
          if (act.action !== undefined) validateAction(act.action, `${aw}.action`);
          if (act.confirm !== undefined) validateActionConfirm(act.confirm, aw);
        });
      }
      break;
    case "PipelineStepper":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.subtitle !== undefined) validateDynamic(comp.subtitle, "string", `${where}.subtitle`);
      if (comp.steps === undefined) throw new Error(`${where} (PipelineStepper) requires "steps".`);
      validateDynamic(comp.steps, "array", `${where}.steps`);
      if (comp.orientation !== undefined && !["horizontal", "vertical"].includes(comp.orientation)) {
        throw new Error(`${where} (PipelineStepper) invalid orientation "${comp.orientation}".`);
      }
      break;
    case "TriageList":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.items === undefined) throw new Error(`${where} (TriageList) requires "items".`);
      validateDynamic(comp.items, "array", `${where}.items`);
      if (comp.draftPathPrefix !== undefined && (typeof comp.draftPathPrefix !== "string" || !comp.draftPathPrefix.startsWith("/"))) {
        throw new Error(`${where} (TriageList) draftPathPrefix must be a JSON Pointer starting with "/".`);
      }
      break;
    case "ControlGrid":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.columns !== undefined && (!Number.isInteger(comp.columns) || comp.columns < 1 || comp.columns > 3)) {
        throw new Error(`${where} (ControlGrid) columns must be an integer between 1 and 3.`);
      }
      if (comp.scenes !== undefined) validateDynamic(comp.scenes, "array", `${where}.scenes`);
      if (comp.activeScene !== undefined) validateDynamic(comp.activeScene, "string", `${where}.activeScene`);
      if (comp.tiles === undefined) throw new Error(`${where} (ControlGrid) requires "tiles".`);
      validateDynamic(comp.tiles, "array", `${where}.tiles`);
      break;
    case "CompareCards":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.options === undefined) throw new Error(`${where} (CompareCards) requires "options".`);
      validateDynamic(comp.options, "array", `${where}.options`);
      if (comp.selected !== undefined) validateDynamic(comp.selected, "string", `${where}.selected`);
      if (comp.labelPath !== undefined && (typeof comp.labelPath !== "string" || !comp.labelPath.startsWith("/"))) {
        throw new Error(`${where} (CompareCards) labelPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      break;
    case "SlotGrid":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.days === undefined) throw new Error(`${where} (SlotGrid) requires "days".`);
      validateDynamic(comp.days, "array", `${where}.days`);
      if (comp.selected !== undefined) validateDynamic(comp.selected, "string", `${where}.selected`);
      if (comp.labelPath !== undefined && (typeof comp.labelPath !== "string" || !comp.labelPath.startsWith("/"))) {
        throw new Error(`${where} (SlotGrid) labelPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      break;
    case "CardDeck":
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.subtitle !== undefined) validateDynamic(comp.subtitle, "string", `${where}.subtitle`);
      if (comp.activeIndex !== undefined) validateDynamic(comp.activeIndex, "number", `${where}.activeIndex`);
      if (comp.completedPath !== undefined && (typeof comp.completedPath !== "string" || !comp.completedPath.startsWith("/"))) {
        throw new Error(`${where} (CardDeck) completedPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.autoAdvance !== undefined) validateDynamic(comp.autoAdvance, "boolean", `${where}.autoAdvance`);
      if (comp.allowSkip !== undefined) validateDynamic(comp.allowSkip, "boolean", `${where}.allowSkip`);
      if (comp.skipLabel !== undefined) validateDynamic(comp.skipLabel, "string", `${where}.skipLabel`);
      if (comp.completeTitle !== undefined) validateDynamic(comp.completeTitle, "string", `${where}.completeTitle`);
      if (comp.completeSubtitle !== undefined) validateDynamic(comp.completeSubtitle, "string", `${where}.completeSubtitle`);
      if (comp.completeAction !== undefined) validateAction(comp.completeAction, `${where}.completeAction`);
      if (comp.completeActionLabel !== undefined) validateDynamic(comp.completeActionLabel, "string", `${where}.completeActionLabel`);
      if (comp.confirm !== undefined) validateActionConfirm(comp.confirm, where);
      if (!Array.isArray(comp.steps) || comp.steps.length === 0) {
        throw new Error(`${where} (CardDeck) requires non-empty "steps" array.`);
      }
      if (comp.steps.length > 12) {
        throw new Error(`${where} (CardDeck) allows at most 12 steps.`);
      }
      {
        const seenStepIds = new Set();
        comp.steps.forEach((step, idx) => {
          const sw = `${where}.steps[${idx}]`;
          if (!isPlainObject(step)) throw new Error(`${sw} must be an object.`);
          for (const k of Object.keys(step)) {
            if (!["id", "label", "icon", "subtitle", "status", "skippable", "child"].includes(k)) {
              throw new Error(`${sw} has unknown property "${k}".`);
            }
          }
          if (typeof step.id !== "string" || !step.id.trim()) throw new Error(`${sw} requires non-empty string "id".`);
          if (seenStepIds.has(step.id)) throw new Error(`${sw} duplicate step id "${step.id}".`);
          seenStepIds.add(step.id);
          if (step.label === undefined) throw new Error(`${sw} requires "label".`);
          validateDynamic(step.label, "string", `${sw}.label`);
          if (step.icon !== undefined) validateDynamic(step.icon, "string", `${sw}.icon`);
          if (step.subtitle !== undefined) validateDynamic(step.subtitle, "string", `${sw}.subtitle`);
          if (step.status !== undefined) validateDynamic(step.status, "string", `${sw}.status`);
          if (step.skippable !== undefined) validateDynamic(step.skippable, "boolean", `${sw}.skippable`);
          if (typeof step.child !== "string" || !step.child.trim()) {
            throw new Error(`${sw} requires non-empty component ID "child".`);
          }
        });
      }
      break;
    case "HeroArtifact":
      if (typeof comp.variant !== "string" || !A2UI_HERO_VARIANTS.has(comp.variant)) {
        throw new Error(`${where} (HeroArtifact) invalid variant "${comp.variant}". Expected one of: ${[...A2UI_HERO_VARIANTS].join(", ")}.`);
      }
      if (comp.tone !== undefined && !A2UI_HERO_TONES.has(comp.tone)) {
        throw new Error(`${where} (HeroArtifact) invalid tone "${comp.tone}". Expected one of: ${[...A2UI_HERO_TONES].join(", ")}.`);
      }
      if (comp.eyebrow !== undefined) validateDynamic(comp.eyebrow, "string", `${where}.eyebrow`);
      if (comp.meta !== undefined) validateDynamic(comp.meta, "string", `${where}.meta`);
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.subtitle !== undefined) validateDynamic(comp.subtitle, "string", `${where}.subtitle`);
      if (comp.value !== undefined) validateDynamic(comp.value, "string", `${where}.value`);
      if (comp.delta !== undefined) validateDynamic(comp.delta, "string", `${where}.delta`);
      if (comp.badge !== undefined) validateDynamic(comp.badge, "string", `${where}.badge`);
      if (comp.badgeTone !== undefined && !TONE_VALUES.has(comp.badgeTone)) {
        throw new Error(`${where} (HeroArtifact) invalid badgeTone "${comp.badgeTone}".`);
      }
      if (comp.icon !== undefined) validateDynamic(comp.icon, "string", `${where}.icon`);
      if (comp.additions !== undefined) validateDynamic(comp.additions, "number", `${where}.additions`);
      if (comp.deletions !== undefined) validateDynamic(comp.deletions, "number", `${where}.deletions`);
      if (comp.items !== undefined) validateDynamic(comp.items, "array", `${where}.items`);
      break;
    case "OptionList":
      if (comp.presentation !== undefined && comp.presentation !== "inline" && comp.presentation !== "sheet") {
        throw new Error(`${where} (OptionList) presentation must be "inline" or "sheet".`);
      }
      if (comp.title !== undefined) validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.subtitle !== undefined) validateDynamic(comp.subtitle, "string", `${where}.subtitle`);
      if (comp.trigger !== undefined && (typeof comp.trigger !== "string" || !comp.trigger.trim())) {
        throw new Error(`${where} (OptionList) trigger must be a non-empty component ID.`);
      }
      if (comp.triggerLabel !== undefined) validateDynamic(comp.triggerLabel, "string", `${where}.triggerLabel`);
      if (comp.triggerLabelTemplate !== undefined) validateDynamic(comp.triggerLabelTemplate, "string", `${where}.triggerLabelTemplate`);
      if (comp.triggerVariant !== undefined && comp.triggerVariant !== "button" && comp.triggerVariant !== "row") {
        throw new Error(`${where} (OptionList) triggerVariant must be "button" or "row".`);
      }
      if (comp.confirmLabel !== undefined) validateDynamic(comp.confirmLabel, "string", `${where}.confirmLabel`);
      if (comp.confirmLabelTemplate !== undefined) validateDynamic(comp.confirmLabelTemplate, "string", `${where}.confirmLabelTemplate`);
      if (comp.options === undefined) throw new Error(`${where} (OptionList) requires "options".`);
      validateDynamic(comp.options, "array", `${where}.options`);
      if (comp.selected !== undefined) validateDynamic(comp.selected, "string", `${where}.selected`);
      if (comp.labelPath !== undefined && (typeof comp.labelPath !== "string" || !comp.labelPath.startsWith("/"))) {
        throw new Error(`${where} (OptionList) labelPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.completeStep !== undefined) validateDynamic(comp.completeStep, "boolean", `${where}.completeStep`);
      if (comp.confirm !== undefined) validateActionConfirm(comp.confirm, where);
      if (comp.action !== undefined) validateAction(comp.action, `${where}.action`);
      break;
    case "Collapsible":
      if (comp.label === undefined) throw new Error(`${where} (Collapsible) requires "label".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.expandedLabel !== undefined) validateDynamic(comp.expandedLabel, "string", `${where}.expandedLabel`);
      if (comp.defaultOpen !== undefined) validateDynamic(comp.defaultOpen, "boolean", `${where}.defaultOpen`);
      if (comp.openPath !== undefined && (typeof comp.openPath !== "string" || !comp.openPath.startsWith("/"))) {
        throw new Error(`${where} (Collapsible) openPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.variant !== undefined && !A2UI_COLLAPSIBLE_VARIANTS.has(comp.variant)) {
        throw new Error(`${where} (Collapsible) invalid variant "${comp.variant}". Expected one of: ${[...A2UI_COLLAPSIBLE_VARIANTS].join(", ")}.`);
      }
      if (comp.child === undefined && comp.children === undefined) {
        throw new Error(`${where} (Collapsible) requires "child" or "children".`);
      }
      if (comp.child !== undefined && (typeof comp.child !== "string" || !comp.child.trim())) {
        throw new Error(`${where} (Collapsible) child must be a non-empty component ID.`);
      }
      if (comp.children !== undefined) validateChildList(comp.children, `${where}.children`);
      break;
    case "Banner":
      if (comp.tone !== undefined && !A2UI_BANNER_TONES.has(comp.tone)) {
        throw new Error(`${where} (Banner) invalid tone "${comp.tone}". Expected one of: ${[...A2UI_BANNER_TONES].join(", ")}.`);
      }
      if (comp.heroValue !== undefined) validateDynamic(comp.heroValue, "string", `${where}.heroValue`);
      if (comp.heroSubtitle !== undefined) validateDynamic(comp.heroSubtitle, "string", `${where}.heroSubtitle`);
      if (comp.stats !== undefined) {
        if (isPlainObject(comp.stats) && ("@path" in comp.stats || "@call" in comp.stats)) {
          validateDynamic(comp.stats, "any", `${where}.stats`);
        } else if (Array.isArray(comp.stats)) {
          if (comp.stats.length > 3) throw new Error(`${where} (Banner) stats allows at most 3 items.`);
          comp.stats.forEach((st, idx) => {
            const sw = `${where}.stats[${idx}]`;
            if (!isPlainObject(st)) throw new Error(`${sw} must be an object.`);
            for (const k of Object.keys(st)) {
              if (k !== "value" && k !== "label") throw new Error(`${sw} has unknown property "${k}".`);
            }
            if (st.value === undefined) throw new Error(`${sw} requires "value".`);
            if (st.label === undefined) throw new Error(`${sw} requires "label".`);
            validateDynamic(st.value, "string", `${sw}.value`);
            validateDynamic(st.label, "string", `${sw}.label`);
          });
        } else {
          throw new Error(`${where} (Banner) stats must be an array (max 3) or dynamic binding.`);
        }
      }
      if (comp.segments !== undefined) {
        if (isPlainObject(comp.segments) && ("@path" in comp.segments || "@call" in comp.segments)) {
          validateDynamic(comp.segments, "any", `${where}.segments`);
        } else if (Array.isArray(comp.segments)) {
          if (comp.segments.length > 32) throw new Error(`${where} (Banner) segments allows at most 32 items.`);
          comp.segments.forEach((seg, idx) => {
            const sw = `${where}.segments[${idx}]`;
            if (!isPlainObject(seg)) throw new Error(`${sw} must be an object.`);
            for (const k of Object.keys(seg)) {
              if (k !== "startPct" && k !== "widthPct" && k !== "tone" && k !== "label") {
                throw new Error(`${sw} has unknown property "${k}".`);
              }
            }
            if (typeof seg.startPct !== "number" || !Number.isFinite(seg.startPct) || seg.startPct < 0 || seg.startPct > 100) {
              throw new Error(`${sw}.startPct must be a finite number between 0 and 100.`);
            }
            if (typeof seg.widthPct !== "number" || !Number.isFinite(seg.widthPct) || seg.widthPct < 0 || seg.widthPct > 100) {
              throw new Error(`${sw}.widthPct must be a finite number between 0 and 100.`);
            }
            if (typeof seg.tone !== "string" || !A2UI_BANNER_SEGMENT_TONES.has(seg.tone)) {
              throw new Error(`${sw}.tone invalid "${seg.tone}". Expected one of: ${[...A2UI_BANNER_SEGMENT_TONES].join(", ")}.`);
            }
            if (seg.label !== undefined) validateDynamic(seg.label, "string", `${sw}.label`);
          });
        } else {
          throw new Error(`${where} (Banner) segments must be an array or dynamic binding.`);
        }
      }
      if (comp.axisLabels !== undefined) validateDynamic(comp.axisLabels, "stringList", `${where}.axisLabels`);
      break;
    case "QuestionCard":
      if (comp.questions === undefined) throw new Error(`${where} (QuestionCard) requires "questions".`);
      if (isPlainObject(comp.questions) && ("@path" in comp.questions || "@call" in comp.questions)) {
        validateDynamic(comp.questions, "any", `${where}.questions`);
      } else if (Array.isArray(comp.questions)) {
        if (comp.questions.length < 1 || comp.questions.length > 12) {
          throw new Error(`${where} (QuestionCard) questions must contain 1 to 12 items.`);
        }
        const seenQIds = new Set();
        comp.questions.forEach((q, qIdx) => {
          const qw = `${where}.questions[${qIdx}]`;
          if (!isPlainObject(q)) throw new Error(`${qw} must be an object.`);
          for (const k of Object.keys(q)) {
            if (!["id", "prompt", "description", "options", "allowCustom", "customPlaceholder", "skippable"].includes(k)) {
              throw new Error(`${qw} has unknown property "${k}".`);
            }
          }
          if (typeof q.id !== "string" || !q.id.trim()) throw new Error(`${qw}.id must be a non-empty string.`);
          if (seenQIds.has(q.id)) throw new Error(`${qw}.id "${q.id}" is duplicated.`);
          seenQIds.add(q.id);
          if (q.prompt === undefined) throw new Error(`${qw} requires "prompt".`);
          validateDynamic(q.prompt, "string", `${qw}.prompt`);
          if (q.description !== undefined) validateDynamic(q.description, "string", `${qw}.description`);
          if (q.allowCustom !== undefined && typeof q.allowCustom !== "boolean") {
            throw new Error(`${qw}.allowCustom must be a boolean.`);
          }
          if (q.customPlaceholder !== undefined) validateDynamic(q.customPlaceholder, "string", `${qw}.customPlaceholder`);
          if (q.skippable !== undefined && typeof q.skippable !== "boolean") {
            throw new Error(`${qw}.skippable must be a boolean.`);
          }
          if (!Array.isArray(q.options) || q.options.length < 1 || q.options.length > 9) {
            throw new Error(`${qw}.options must be an array of 1 to 9 options.`);
          }
          const seenOptIds = new Set();
          q.options.forEach((opt, oIdx) => {
            const ow = `${qw}.options[${oIdx}]`;
            if (!isPlainObject(opt)) throw new Error(`${ow} must be an object.`);
            for (const k of Object.keys(opt)) {
              if (!["id", "label", "description", "badge"].includes(k)) {
                throw new Error(`${ow} has unknown property "${k}".`);
              }
            }
            if (typeof opt.id !== "string" || !opt.id.trim()) throw new Error(`${ow}.id must be a non-empty string.`);
            if (seenOptIds.has(opt.id)) throw new Error(`${ow}.id "${opt.id}" is duplicated.`);
            seenOptIds.add(opt.id);
            if (opt.label === undefined) throw new Error(`${ow} requires "label".`);
            validateDynamic(opt.label, "string", `${ow}.label`);
            if (opt.description !== undefined) validateDynamic(opt.description, "string", `${ow}.description`);
            if (opt.badge !== undefined) validateDynamic(opt.badge, "string", `${ow}.badge`);
          });
        });
      } else {
        throw new Error(`${where} (QuestionCard) questions must be an array (1-12 items) or dynamic binding.`);
      }
      if (comp.activeIndex !== undefined) validateDynamic(comp.activeIndex, "number", `${where}.activeIndex`);
      if (comp.answersPath !== undefined && (typeof comp.answersPath !== "string" || !comp.answersPath.startsWith("/"))) {
        throw new Error(`${where} (QuestionCard) answersPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.status !== undefined) validateDynamic(comp.status, "string", `${where}.status`);
      if (comp.allowSkip !== undefined) validateDynamic(comp.allowSkip, "boolean", `${where}.allowSkip`);
      if (comp.allowDismiss !== undefined) validateDynamic(comp.allowDismiss, "boolean", `${where}.allowDismiss`);
      for (const lblKey of ["backLabel", "skipLabel", "continueLabel", "submitLabel", "submittedTitle", "submittedSubtitle"]) {
        if (comp[lblKey] !== undefined) validateDynamic(comp[lblKey], "string", `${where}.${lblKey}`);
      }
      if (comp.submitAction !== undefined) validateAction(comp.submitAction, `${where}.submitAction`);
      if (comp.dismissAction !== undefined) validateAction(comp.dismissAction, `${where}.dismissAction`);
      if (comp.confirm !== undefined) validateActionConfirm(comp.confirm, where);
      break;
  }
}

function validateCustomCatalogComponent(comp, def, where) {
  const required = Array.isArray(def.required) ? def.required : [];
  for (const req of required) {
    if (!Object.hasOwn(comp, req)) {
      throw new Error(`${where} (${comp.component}) requires property "${req}".`);
    }
  }
  const childSlots = def.childSlots || {};
  for (const [propName, kind] of Object.entries(childSlots)) {
    if (comp[propName] === undefined) continue;
    if (kind === "single") {
      if (typeof comp[propName] !== "string" || !comp[propName].trim()) {
        throw new Error(`${where}.${propName} must be a non-empty component ID.`);
      }
    } else if (kind === "list") {
      validateChildList(comp[propName], `${where}.${propName}`);
    }
  }
  if (comp.action !== undefined) validateAction(comp.action, where);
}

/** Checks the values of one Basic catalog component (its property names are checked already). */
function validateBasicFields(comp, where) {
  const type = comp.component;
  if (CHECKABLE_COMPONENTS.has(type)) validateChecks(comp["@checks"], where);
  switch (type) {
    case "Text":
      if (comp.text === undefined) throw new Error(`${where} (Text) requires "text".`);
      validateDynamic(comp.text, "string", `${where}.text`);
      if (comp.variant !== undefined && !A2UI_TEXT_VARIANTS.has(comp.variant)) {
        throw new Error(`${where} (Text) invalid variant "${comp.variant}".`);
      }
      break;
    case "Image":
      if (comp.url === undefined) throw new Error(`${where} (Image) requires "url".`);
      validateDynamic(comp.url, "string", `${where}.url`);
      if (comp.description !== undefined) validateDynamic(comp.description, "string", `${where}.description`);
      if (comp.fit !== undefined && !["contain", "cover", "fill", "none", "scaleDown"].includes(comp.fit)) {
        throw new Error(`${where} (Image) invalid fit "${comp.fit}".`);
      }
      if (comp.variant !== undefined && !["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"].includes(comp.variant)) {
        throw new Error(`${where} (Image) invalid variant "${comp.variant}".`);
      }
      break;
    case "Icon":
      if (comp.name === undefined) throw new Error(`${where} (Icon) requires "name".`);
      if (typeof comp.name === "string") {
        if (!comp.name.trim()) throw new Error(`${where} (Icon) name cannot be empty.`);
      } else if (isPlainObject(comp.name) && typeof comp.name.path === "string" && Object.keys(comp.name).length === 1) {
        // Custom SVG path object per catalog spec
      } else {
        validateDynamic(comp.name, "string", `${where}.name`);
      }
      break;
    case "Video":
      if (comp.url === undefined) throw new Error(`${where} (Video) requires "url".`);
      validateDynamic(comp.url, "string", `${where}.url`);
      if (comp.posterUrl !== undefined) validateDynamic(comp.posterUrl, "string", `${where}.posterUrl`);
      break;
    case "AudioPlayer":
      if (comp.url === undefined) throw new Error(`${where} (AudioPlayer) requires "url".`);
      validateDynamic(comp.url, "string", `${where}.url`);
      if (comp.description !== undefined) validateDynamic(comp.description, "string", `${where}.description`);
      break;
    case "Row":
    case "Column":
      if (comp.children === undefined) throw new Error(`${where} (${type}) requires "children".`);
      validateChildList(comp.children, `${where}.children`);
      if (comp.justify !== undefined && !JUSTIFY_VALUES.has(comp.justify)) {
        throw new Error(`${where} (${type}) invalid justify "${comp.justify}".`);
      }
      if (comp.align !== undefined && !ALIGN_VALUES.has(comp.align)) {
        throw new Error(`${where} (${type}) invalid align "${comp.align}".`);
      }
      break;
    case "List":
      if (comp.children === undefined) throw new Error(`${where} (List) requires "children".`);
      validateChildList(comp.children, `${where}.children`);
      if (comp.direction !== undefined && !["vertical", "horizontal"].includes(comp.direction)) {
        throw new Error(`${where} (List) invalid direction "${comp.direction}".`);
      }
      if (comp.align !== undefined && !ALIGN_VALUES.has(comp.align)) {
        throw new Error(`${where} (List) invalid align "${comp.align}".`);
      }
      break;
    case "Card":
      if (typeof comp.child !== "string" || !comp.child.trim()) throw new Error(`${where} (Card) requires "child" component ID.`);
      break;
    case "Tabs":
      if (!Array.isArray(comp.tabs) || !comp.tabs.length || comp.tabs.length > 20) {
        throw new Error(`${where} (Tabs) requires a non-empty "tabs" array (max 20).`);
      }
      comp.tabs.forEach((tab, ti) => {
        if (!isPlainObject(tab) || tab.title === undefined || typeof tab.child !== "string" || !tab.child.trim()) {
          throw new Error(`${where}.tabs[${ti}] requires "title" and "child".`);
        }
        if (Object.keys(tab).some((k) => k !== "title" && k !== "child")) {
          throw new Error(`${where}.tabs[${ti}] has unknown property.`);
        }
        validateDynamic(tab.title, "string", `${where}.tabs[${ti}].title`);
      });
      break;
    case "Modal":
      if (typeof comp.trigger !== "string" || !comp.trigger.trim()) throw new Error(`${where} (Modal) requires "trigger" component ID.`);
      if (typeof comp.content !== "string" || !comp.content.trim()) throw new Error(`${where} (Modal) requires "content" component ID.`);
      break;
    case "Divider":
      if (comp.axis !== undefined && !["horizontal", "vertical"].includes(comp.axis)) {
        throw new Error(`${where} (Divider) invalid axis "${comp.axis}".`);
      }
      break;
    case "Button":
      if (comp.child !== undefined && (typeof comp.child !== "string" || !comp.child.trim())) {
        throw new Error(`${where} (Button) child must be a non-empty component ID.`);
      }
      if (comp.labelTemplate !== undefined) {
        validateDynamic(comp.labelTemplate, "string", `${where}.labelTemplate`);
      }
      if ((typeof comp.child !== "string" || !comp.child.trim()) && comp.labelTemplate === undefined) {
        throw new Error(`${where} (Button) requires "child" component ID or "labelTemplate".`);
      }
      if (comp.confirm !== undefined) validateActionConfirm(comp.confirm, where);
      if (comp.variant !== undefined && !["default", "primary", "borderless"].includes(comp.variant)) {
        throw new Error(`${where} (Button) invalid variant "${comp.variant}".`);
      }
      if (comp.action === undefined) throw new Error(`${where} (Button) requires "action".`);
      validateAction(comp.action, where);
      break;
    case "TextField":
      if (comp.label === undefined) throw new Error(`${where} (TextField) requires "label".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.value === undefined) throw new Error(`${where} (TextField) requires "value".`);
      validateDynamic(comp.value, "string", `${where}.value`);
      if (comp.placeholder !== undefined) validateDynamic(comp.placeholder, "string", `${where}.placeholder`);
      if (comp.variant !== undefined && !["longText", "number", "shortText", "obscured"].includes(comp.variant)) {
        throw new Error(`${where} (TextField) invalid variant "${comp.variant}".`);
      }
      break;
    case "CheckBox":
      if (comp.label === undefined) throw new Error(`${where} (CheckBox) requires "label".`);
      validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.value === undefined) throw new Error(`${where} (CheckBox) requires "value".`);
      validateDynamic(comp.value, "boolean", `${where}.value`);
      break;
    case "ChoicePicker":
      if (comp.label !== undefined) validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.variant !== undefined && !["multipleSelection", "mutuallyExclusive"].includes(comp.variant)) {
        throw new Error(`${where} (ChoicePicker) invalid variant "${comp.variant}".`);
      }
      if (!Array.isArray(comp.options) || !comp.options.length || comp.options.length > 60) {
        throw new Error(`${where} (ChoicePicker) requires a non-empty "options" array (max 60).`);
      }
      comp.options.forEach((opt, oi) => {
        if (!isPlainObject(opt) || opt.label === undefined || typeof opt.value !== "string") {
          throw new Error(`${where}.options[${oi}] requires "label" and string "value".`);
        }
        if (Object.keys(opt).some((k) => k !== "label" && k !== "value")) {
          throw new Error(`${where}.options[${oi}] has unknown property.`);
        }
        validateDynamic(opt.label, "string", `${where}.options[${oi}].label`);
      });
      if (comp.value === undefined) throw new Error(`${where} (ChoicePicker) requires "value".`);
      validateDynamic(comp.value, "stringList", `${where}.value`);
      if (comp.displayStyle !== undefined && !["checkbox", "chips"].includes(comp.displayStyle)) {
        throw new Error(`${where} (ChoicePicker) invalid displayStyle "${comp.displayStyle}".`);
      }
      if (comp.filterable !== undefined && typeof comp.filterable !== "boolean") {
        throw new Error(`${where} (ChoicePicker) filterable must be a boolean.`);
      }
      break;
    case "Slider":
      if (comp.label !== undefined) validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.min !== undefined && (typeof comp.min !== "number" || !Number.isFinite(comp.min))) {
        throw new Error(`${where} (Slider) min must be a finite number.`);
      }
      if (typeof comp.max !== "number" || !Number.isFinite(comp.max)) {
        throw new Error(`${where} (Slider) requires finite number "max".`);
      }
      if (comp.min !== undefined && comp.max <= comp.min) {
        throw new Error(`${where} (Slider) max must be greater than min.`);
      }
      if (comp.value === undefined) throw new Error(`${where} (Slider) requires "value".`);
      validateDynamic(comp.value, "number", `${where}.value`);
      if (comp.steps !== undefined && (!Number.isInteger(comp.steps) || comp.steps < 1)) {
        throw new Error(`${where} (Slider) steps must be a positive integer.`);
      }
      break;
    case "DateTimeInput":
      if (comp.value === undefined) throw new Error(`${where} (DateTimeInput) requires "value".`);
      validateDynamic(comp.value, "string", `${where}.value`);
      if (comp.label !== undefined) validateDynamic(comp.label, "string", `${where}.label`);
      if (comp.enableDate !== undefined && typeof comp.enableDate !== "boolean") {
        throw new Error(`${where} (DateTimeInput) enableDate must be a boolean.`);
      }
      if (comp.enableTime !== undefined && typeof comp.enableTime !== "boolean") {
        throw new Error(`${where} (DateTimeInput) enableTime must be a boolean.`);
      }
      if (comp.min !== undefined) validateDynamic(comp.min, "string", `${where}.min`);
      if (comp.max !== undefined) validateDynamic(comp.max, "string", `${where}.max`);
      break;
  }
}

/**
 * Validates one A2UI v1.0 component against common_types.json, the active surface catalog,
 * per-component `@catalogId` override, Botkins Catalog, and any registered/inline catalogs.
 */
export function validateA2uiComponent(raw, index, options = {}) {
  const {
    allowUnknownComponents = false,
    surfaceCatalogId = A2UI_BASIC_CATALOG_ID,
    registry = buildCatalogRegistry(options.inlineCatalogs || options.extraCatalogs || []),
  } = options;
  const where = `components[${index}]`;
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object.`);
  const comp = sanitizeJsonValue(raw);
  validateComponentIds(comp, index, { registry, surfaceCatalogId, legacyComponentIds: options.legacyComponentIds });
  if (typeof comp.component !== "string" || !comp.component.trim()) {
    const hint = typeof comp.type === "string" && comp.type.trim()
      ? ` Rename "type" to "component": {"id": "${comp.id}", "component": "${comp.type}", ...}.`
      : ' Example: {"id": "root", "component": "Column", "children": ["title"]}.';
    throw new Error(`${where}.component must be a non-empty string naming the component.${hint}`);
  }
  if (comp.component === "Surface") {
    throw new Error(`${where}.component cannot be "Surface" (the Surface container is implicit in v1.0).`);
  }
  if (comp["@catalogId"] !== undefined && (typeof comp["@catalogId"] !== "string" || !comp["@catalogId"].trim())) {
    throw new Error(`${where}.@catalogId must be a non-empty string.`);
  }
  if (comp["@metadata"] !== undefined) {
    if (!isPlainObject(comp["@metadata"])) throw new Error(`${where}.@metadata must be an object.`);
    for (const k of Object.keys(comp["@metadata"])) {
      if (k !== "extensions") throw new Error(`${where}.@metadata has unknown property "${k}".`);
    }
    validateExtensions(comp["@metadata"].extensions, `${where}.@metadata`);
  }
  validateAccessibility(comp["@accessibility"], where);
  if (comp.weight !== undefined && (typeof comp.weight !== "number" || !Number.isFinite(comp.weight) || comp.weight < 0)) {
    throw new Error(`${where}.weight must be a nonnegative number.`);
  }

  const effectiveCatalogId = comp["@catalogId"] || surfaceCatalogId || A2UI_BASIC_CATALOG_ID;
  const catalog = registry.get(effectiveCatalogId);
  const type = comp.component;

  // Built-in Botkins catalog validation (either directly via surface catalogId or via @catalogId).
  if (effectiveCatalogId === A2UI_BOTKINS_CATALOG_ID && A2UI_BOTKINS_COMPONENTS.has(type)) {
    validateBotkinsComponent(comp, where);
    return comp;
  }

  // Built-in Basic catalog validation (also allowed as fallback components inside a Botkins-catalog surface).
  if ((effectiveCatalogId === A2UI_BASIC_CATALOG_ID || effectiveCatalogId === A2UI_BOTKINS_CATALOG_ID) && A2UI_BASIC_COMPONENTS.has(type)) {
    checkBuiltinComponent(comp, BASIC_COMPONENT_ALLOWED_PROPS[type], where, (c) => validateBasicFields(c, where));
    return comp;
  }

  // Inline / registered custom catalog validation
  if (catalog && !catalog.builtin && catalog.components && Object.hasOwn(catalog.components, type)) {
    validateCustomCatalogComponent(comp, catalog.components[type], where);
    return comp;
  }

  // Unknown catalog or unknown component
  if (!allowUnknownComponents) {
    if (A2UI_BOTKINS_COMPONENTS.has(type)) {
      throw new Error(
        `${where} uses Botkins component "${type}" on a surface without the Botkins catalog. ` +
        `Set "catalogId": "${A2UI_BOTKINS_CATALOG_ID}" on createSurface (or "@catalogId" on this component). ${fieldsHint(type)}`,
      );
    }
    throw new Error(
      `${where} uses unsupported component "${type}" in catalog "${effectiveCatalogId}". ` +
      `Supported Basic Catalog components: ${[...A2UI_BASIC_COMPONENTS].join(", ")}; ` +
      `Botkins Catalog (${A2UI_BOTKINS_CATALOG_ID}) components: ${[...A2UI_BOTKINS_COMPONENTS].join(", ")}.`,
    );
  }
  return comp;
}

const ENVELOPE_KINDS = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
  "callRendererFunction",
  "agentFunctionResponse",
];

function validateFunctionResponseBody(body, where) {
  if (!isPlainObject(body)) throw new Error(`${where} must be an object.`);
  for (const k of Object.keys(body)) {
    if (!["functionCallId", "value", "error"].includes(k)) {
      throw new Error(`${where} has unknown property "${k}".`);
    }
  }
  if (typeof body.functionCallId !== "string" || !body.functionCallId.trim()) {
    throw new Error(`${where} requires non-empty string "functionCallId".`);
  }
  const hasValue = Object.hasOwn(body, "value");
  const hasError = Object.hasOwn(body, "error");
  if (hasValue === hasError) {
    throw new Error(`${where} must specify exactly one of "value" or "error".`);
  }
  if (hasError) {
    if (!isPlainObject(body.error) || typeof body.error.code !== "string" || !body.error.code.trim() || typeof body.error.message !== "string") {
      throw new Error(`${where}.error requires string "code" and "message".`);
    }
    for (const k of Object.keys(body.error)) {
      if (k !== "code" && k !== "message") throw new Error(`${where}.error has unknown property "${k}".`);
    }
    return {
      functionCallId: body.functionCallId.trim(),
      error: { code: body.error.code.trim(), message: body.error.message.slice(0, 1000) },
    };
  }
  return {
    functionCallId: body.functionCallId.trim(),
    value: sanitizeJsonValue(body.value),
  };
}

/**
 * A failed check that holds every problem found, not just the first, so a model fixes them all in
 * one retry. `problems` keeps each message; `message` numbers them.
 */
export class A2uiValidationError extends Error {
  constructor(problems) {
    const list = problems.flatMap((p) => (p instanceof A2uiValidationError ? p.problems : [String(p?.message ?? p)]));
    super(formatProblems(list));
    this.name = "A2uiValidationError";
    this.problems = list;
  }
}

const MAX_REPORTED_PROBLEMS = 40;
const MAX_PROBLEM_CHARS = 600;

/**
 * Numbers the problems for the model, capped so a large broken payload cannot flood its context:
 * each component's field list is said once (later repeats point back to it), each line is cut to
 * MAX_PROBLEM_CHARS, and past MAX_REPORTED_PROBLEMS only the count of the rest is given.
 */
function formatProblems(list) {
  if (list.length === 1) return list[0];
  const saidFields = new Set();
  const lines = list.slice(0, MAX_REPORTED_PROBLEMS).map((problem, i) => {
    let text = problem.replace(/ (\w+) fields: .*$/, (whole, type) => {
      if (saidFields.has(type)) return ` (${type} fields above.)`;
      saidFields.add(type);
      return whole;
    });
    if (text.length > MAX_PROBLEM_CHARS) text = `${text.slice(0, MAX_PROBLEM_CHARS - 1)}…`;
    return `${i + 1}. ${text}`;
  });
  const rest = list.length - lines.length;
  const more = rest > 0 ? `\n…and ${rest} more like these. Fix the ones above first.` : "";
  return `${list.length} problems. Fix all of them, then send again:\n${lines.join("\n")}${more}`;
}

function throwProblems(problems) {
  if (problems.length) throw new A2uiValidationError(problems);
}

/** Validates each component, adding every failure to `problems`; returns the components that passed. */
function validateComponentList(list, options, problems) {
  const out = [];
  // Report malformed definitions before references to them, even for parent-first lists.
  const invalid = new Set();
  list.forEach((c, i) => {
    if (!isPlainObject(c)) return;
    const error = componentIdError(c.id, `components[${i}].id`, options.legacyComponentIds);
    if (error) {
      invalid.add(i);
      problems.push(error);
    }
  });
  list.forEach((c, i) => {
    if (invalid.has(i)) return;
    try {
      out.push(validateA2uiComponent(c, i, options));
    } catch (err) {
      problems.push(err);
    }
  });
  return out;
}

/** Validates a single A2UI v1.0 agent-to-renderer envelope message. */
export function validateA2uiMessage(raw, options = {}) {
  if (!isPlainObject(raw)) throw new Error("Each A2UI message must be a JSON object.");
  if (raw.version !== A2UI_VERSION) {
    throw new Error(`Unsupported A2UI version "${raw.version ?? ""}". Expected "1.0".`);
  }
  const keys = Object.keys(raw).filter((k) => k !== "version");
  if (keys.length !== 1 || !ENVELOPE_KINDS.includes(keys[0])) {
    throw new Error(`A2UI message must contain "version": "1.0" and exactly one of: ${ENVELOPE_KINDS.join(", ")}. Example: {"version": "1.0", "createSurface": {"surfaceId": "plan", ...}}.`);
  }
  const kind = keys[0];
  const body = raw[kind];
  if (!isPlainObject(body)) throw new Error(`A2UI ${kind} payload must be an object.`);

  const registry = options.registry || buildCatalogRegistry(options.inlineCatalogs || options.extraCatalogs || []);

  if (kind === "createSurface") {
    const problems = [];
    if ("theme" in body) {
      problems.push('A2UI v1.0 createSurface must not include "theme". Remove it: Botkins styles every surface with the app theme.');
    }
    const allowed = new Set(["surfaceId", "catalogId", "sendDataModel", "components", "dataModel", "metadata"]);
    for (const k of Object.keys(body)) {
      if (k !== "theme" && !allowed.has(k)) problems.push(`A2UI createSurface has unknown property "${k}". Allowed: surfaceId, catalogId, components, dataModel, sendDataModel, metadata.`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim() || body.surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) {
      problems.push(`createSurface.surfaceId must be a non-empty string (max ${A2UI_LIMITS.maxSurfaceIdLength} chars).`);
    }
    const catalogOk = body.catalogId === undefined || typeof body.catalogId === "string";
    if (!catalogOk) problems.push(`createSurface.catalogId must be a string, for example "${A2UI_BOTKINS_CATALOG_ID}".`);
    if (body.sendDataModel !== undefined && typeof body.sendDataModel !== "boolean") {
      problems.push("createSurface.sendDataModel must be true or false.");
    }
    if (body.metadata !== undefined) {
      try {
        if (!isPlainObject(body.metadata)) throw new Error("createSurface.metadata must be an object.");
        for (const k of Object.keys(body.metadata)) {
          if (k !== "extensions") throw new Error(`createSurface.metadata has unknown property "${k}".`);
        }
        validateExtensions(body.metadata.extensions, "createSurface.metadata");
      } catch (err) {
        problems.push(err);
      }
    }
    // A catalogId of the wrong type still lets the components be checked, against the Basic catalog.
    const surfaceCatalogId = (catalogOk && body.catalogId) || A2UI_BASIC_CATALOG_ID;
    const compOpts = { ...options, surfaceCatalogId, registry };
    let components;
    if (body.components !== undefined) {
      if (!Array.isArray(body.components) || !body.components.length) {
        problems.push("createSurface.components must be a non-empty array when provided.");
      } else if (body.components.length > A2UI_LIMITS.maxComponents) {
        problems.push(`createSurface.components exceeds maximum of ${A2UI_LIMITS.maxComponents}.`);
      } else {
        components = validateComponentList(body.components, compOpts, problems);
      }
    }
    throwProblems(problems);
    let dataModel;
    if (body.dataModel !== undefined) {
      if (!isPlainObject(body.dataModel)) throw new Error("createSurface.dataModel must be a JSON object.");
      dataModel = sanitizeJsonValue(body.dataModel);
      if (byteSize(dataModel) > A2UI_LIMITS.maxDataModelBytes) {
        throw new Error(`createSurface.dataModel exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
      }
    }
    return {
      version: A2UI_VERSION,
      createSurface: {
        surfaceId: body.surfaceId.trim(),
        ...(body.catalogId !== undefined ? { catalogId: body.catalogId } : {}),
        ...(body.sendDataModel !== undefined ? { sendDataModel: body.sendDataModel } : {}),
        ...(components ? { components } : {}),
        ...(dataModel ? { dataModel } : {}),
        ...(body.metadata ? { metadata: sanitizeJsonValue(body.metadata) } : {}),
      },
    };
  }

  if (kind === "updateComponents") {
    const allowed = new Set(["surfaceId", "components"]);
    const problems = [];
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) problems.push(`A2UI updateComponents has unknown property "${k}". Allowed: surfaceId, components.`);
    }
    const idOk = typeof body.surfaceId === "string" && body.surfaceId.trim() && body.surfaceId.length <= A2UI_LIMITS.maxSurfaceIdLength;
    if (!idOk) problems.push("updateComponents.surfaceId must be a non-empty string.");
    let components = [];
    if (!Array.isArray(body.components) || !body.components.length) {
      problems.push("updateComponents.components must be a non-empty array.");
    } else if (body.components.length > A2UI_LIMITS.maxComponents) {
      problems.push(`updateComponents.components exceeds maximum of ${A2UI_LIMITS.maxComponents}.`);
    } else {
      const surfaceCatalogId = (idOk && options.surfaceCatalogById?.get(body.surfaceId.trim())) || options.surfaceCatalogId || A2UI_BASIC_CATALOG_ID;
      components = validateComponentList(body.components, { ...options, surfaceCatalogId, registry }, problems);
    }
    throwProblems(problems);
    return {
      version: A2UI_VERSION,
      updateComponents: {
        surfaceId: body.surfaceId.trim(),
        components,
      },
    };
  }

  if (kind === "updateDataModel") {
    const allowed = new Set(["surfaceId", "path", "value"]);
    const problems = [];
    const unknown = Object.keys(body).filter((k) => !allowed.has(k));
    if (unknown.length) {
      const patchLike = unknown.some((k) => k === "op" || k === "ops" || k === "patch");
      const hint = patchLike
        ? ' updateDataModel is not JSON Patch: drop "op" and send {"surfaceId", "path": "/pointer", "value"} to set one value (path "/" or no path replaces the whole data model; value null deletes).'
        : " Allowed: surfaceId, path, value.";
      problems.push(`A2UI updateDataModel has unknown ${unknown.length === 1 ? "property" : "properties"} ${unknown.map((k) => `"${k}"`).join(", ")}.${hint}`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim() || body.surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) {
      problems.push("updateDataModel.surfaceId must be a non-empty string.");
    }
    if (body.path !== undefined && typeof body.path !== "string") {
      problems.push('updateDataModel.path must be a JSON Pointer string such as "/events".');
    }
    if (!Object.hasOwn(body, "value")) {
      problems.push('updateDataModel requires "value" (set null to delete).');
    }
    throwProblems(problems);
    const value = sanitizeJsonValue(body.value);
    if (byteSize(value) > A2UI_LIMITS.maxDataModelBytes) {
      throw new Error(`updateDataModel.value exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
    }
    return {
      version: A2UI_VERSION,
      updateDataModel: {
        surfaceId: body.surfaceId.trim(),
        ...(body.path !== undefined ? { path: body.path } : {}),
        value,
      },
    };
  }

  if (kind === "deleteSurface") {
    if (Object.keys(body).some((k) => k !== "surfaceId") || typeof body.surfaceId !== "string" || !body.surfaceId.trim()) {
      throw new Error('deleteSurface requires only a non-empty string "surfaceId".');
    }
    return {
      version: A2UI_VERSION,
      deleteSurface: { surfaceId: body.surfaceId.trim() },
    };
  }

  if (kind === "callRendererFunction") {
    const allowed = new Set(["surfaceId", "functionCallId", "callFunction"]);
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`callRendererFunction has unknown property "${k}".`);
    }
    if (body.surfaceId !== undefined && (typeof body.surfaceId !== "string" || !body.surfaceId.trim())) {
      throw new Error("callRendererFunction.surfaceId must be a non-empty string when provided.");
    }
    if (typeof body.functionCallId !== "string" || !body.functionCallId.trim()) {
      throw new Error("callRendererFunction requires functionCallId.");
    }
    validateFunctionCall(body.callFunction, "callRendererFunction.callFunction");
    if (!body.callFunction.catalogId) {
      throw new Error("callRendererFunction.callFunction requires catalogId.");
    }
    return {
      version: A2UI_VERSION,
      callRendererFunction: sanitizeJsonValue(body),
    };
  }

  if (kind === "agentFunctionResponse") {
    return {
      version: A2UI_VERSION,
      agentFunctionResponse: validateFunctionResponseBody(body, "agentFunctionResponse"),
    };
  }

  throw new Error(`Unsupported A2UI message kind "${kind}".`);
}

/** Validates an array of A2UI v1.0 envelope messages and enforces payload byte caps. */
export function validateA2uiMessages(messages, options = {}) {
  if (!Array.isArray(messages) || !messages.length) {
    throw new Error("Provide a non-empty array of A2UI v1.0 messages.");
  }
  if (messages.length > A2UI_LIMITS.maxMessagesPerCall) {
    throw new Error(`At most ${A2UI_LIMITS.maxMessagesPerCall} A2UI messages may be sent in one call.`);
  }
  if (byteSize(messages) > A2UI_LIMITS.maxPayloadBytes) {
    throw new Error(`A2UI payload exceeds maximum size of ${A2UI_LIMITS.maxPayloadBytes} bytes.`);
  }
  const registry = options.registry || buildCatalogRegistry(options.inlineCatalogs || options.extraCatalogs || []);
  const surfaceCatalogById = new Map(options.surfaceCatalogById || []);
  const previous = new Map(options.previousComponentIds);
  const out = [];
  const problems = [];
  messages.forEach((m, i) => {
    if (isPlainObject(m?.createSurface) && typeof m.createSurface.surfaceId === "string" && m.createSurface.surfaceId.trim()) {
      surfaceCatalogById.set(m.createSurface.surfaceId.trim(), m.createSurface.catalogId || A2UI_BASIC_CATALOG_ID);
      previous.delete(m.createSurface.surfaceId.trim());
    }
    try {
      // Only updates to a still-live pre-migration surface may reuse its original keys.
      const id = m?.updateComponents?.surfaceId;
      const legacyComponentIds = (typeof id === "string" && previous.get(id.trim())) || options.legacyComponentIds;
      out.push(validateA2uiMessage(m, { ...options, registry, surfaceCatalogById, legacyComponentIds }));
    } catch (err) {
      const where = messages.length > 1 ? `messages[${i}] ` : "";
      const list = err instanceof A2uiValidationError ? err.problems : [String(err?.message ?? err)];
      problems.push(...list.map((p) => where + p));
    }
  });
  throwProblems(problems);
  return out;
}

// ── Renderer-to-Agent Envelope Builders & Validators (Spec Conformance) ────

/** Builds a spec-compliant `renderer_to_agent.json` Action message envelope. */
export function buildRendererActionEnvelope({ name, surfaceId, sourceComponentId, timestamp, context = {}, userMessage, metadata }) {
  return {
    version: A2UI_VERSION,
    action: {
      name,
      ...(userMessage ? { userMessage } : {}),
      surfaceId,
      sourceComponentId,
      timestamp: timestamp || new Date().toISOString(),
      context: isPlainObject(context) ? context : {},
      ...(metadata ? { metadata } : {}),
    },
  };
}

/** Builds a spec-compliant `renderer_to_agent.json` callAgentFunction message envelope. */
export function buildCallAgentFunctionEnvelope({ surfaceId, functionCallId, callFunction }) {
  return {
    version: A2UI_VERSION,
    callAgentFunction: {
      surfaceId,
      functionCallId,
      callFunction,
    },
  };
}

/** Builds a spec-compliant `renderer_to_agent.json` rendererFunctionResponse message envelope. */
export function buildRendererFunctionResponseEnvelope({ functionCallId, value, error }) {
  return {
    version: A2UI_VERSION,
    rendererFunctionResponse: error
      ? { functionCallId, error: { code: String(error.code || "EXECUTION_FAILED"), message: String(error.message || "Function failed") } }
      : { functionCallId, value: value === undefined ? null : value },
  };
}

/** Validates any renderer-to-agent message against `renderer_to_agent.json`. */
export function validateRendererToAgentMessage(raw) {
  if (!isPlainObject(raw)) throw new Error("Renderer-to-agent message must be an object.");
  if (raw.version !== A2UI_VERSION) throw new Error(`Unsupported version "${raw.version ?? ""}". Expected "1.0".`);
  const keys = Object.keys(raw).filter((k) => k !== "version");
  if (keys.length !== 1) throw new Error('Renderer-to-agent message must have "version" and exactly one payload field.');
  const kind = keys[0];
  const body = raw[kind];
  if (!isPlainObject(body)) throw new Error(`Renderer-to-agent "${kind}" payload must be an object.`);

  if (kind === "action") {
    const allowed = new Set(["name", "userMessage", "surfaceId", "sourceComponentId", "timestamp", "context", "metadata"]);
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`action has unknown property "${k}".`);
    }
    for (const req of ["name", "surfaceId", "sourceComponentId", "timestamp"]) {
      if (typeof body[req] !== "string" || !body[req].trim()) throw new Error(`action.${req} must be a non-empty string.`);
    }
    if (!isPlainObject(body.context)) throw new Error("action.context must be an object.");
    if (body.userMessage !== undefined && typeof body.userMessage !== "string") throw new Error("action.userMessage must be a string.");
    if (body.metadata !== undefined) {
      if (!isPlainObject(body.metadata)) throw new Error("action.metadata must be an object.");
      for (const k of Object.keys(body.metadata)) {
        if (k !== "extensions") throw new Error(`action.metadata has unknown property "${k}".`);
      }
      validateExtensions(body.metadata.extensions, "action.metadata");
    }
    return sanitizeJsonValue(raw);
  }

  if (kind === "callAgentFunction") {
    const allowed = new Set(["surfaceId", "functionCallId", "callFunction"]);
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`callAgentFunction has unknown property "${k}".`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim()) throw new Error("callAgentFunction requires surfaceId.");
    if (typeof body.functionCallId !== "string" || !body.functionCallId.trim()) throw new Error("callAgentFunction requires functionCallId.");
    validateFunctionCall(body.callFunction, "callAgentFunction.callFunction");
    return sanitizeJsonValue(raw);
  }

  if (kind === "rendererFunctionResponse") {
    return {
      version: A2UI_VERSION,
      rendererFunctionResponse: validateFunctionResponseBody(body, "rendererFunctionResponse"),
    };
  }

  if (kind === "error") {
    if (typeof body.code !== "string" || !body.code.trim() || typeof body.message !== "string") {
      throw new Error('error requires string "code" and "message".');
    }
    const validationCodes = new Set(["VALIDATION_FAILED", "UNALLOWED_PARENT", "UNALLOWED_CHILD"]);
    if (validationCodes.has(body.code)) {
      const allowed = new Set(["code", "surfaceId", "path", "message"]);
      for (const k of Object.keys(body)) {
        if (!allowed.has(k)) throw new Error(`Validation error has unknown property "${k}".`);
      }
      if (typeof body.surfaceId !== "string" || typeof body.path !== "string") {
        throw new Error("Validation error requires surfaceId and path.");
      }
      return sanitizeJsonValue(raw);
    }
    const hasSurface = typeof body.surfaceId === "string" && body.surfaceId.trim().length > 0;
    const hasCallId = typeof body.functionCallId === "string" && body.functionCallId.trim().length > 0;
    if (hasSurface === hasCallId) {
      throw new Error("Generic error must specify exactly one of surfaceId or functionCallId.");
    }
    return sanitizeJsonValue(raw);
  }

  throw new Error(`Unsupported renderer-to-agent message kind "${kind}".`);
}

// ── JSON Pointer (RFC 6901) helpers ────────────────────────────────────────

export function decodePointerToken(token) {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

export function splitPointer(path) {
  if (typeof path !== "string" || !path || path === "/") return [];
  const trimmed = path.startsWith("/") ? path.slice(1) : path;
  if (!trimmed) return [];
  return trimmed.split("/").map(decodePointerToken);
}

/** Resolves a JSON Pointer (absolute `/a/b` or relative to `scopePath`) against `dataModel`. */
export function getDataAtPointer(dataModel, pointer, scopePath = "") {
  if (typeof pointer !== "string") return undefined;
  const full = pointer.startsWith("/")
    ? pointer
    : scopePath
      ? `${scopePath.replace(/\/$/, "")}/${pointer}`
      : `/${pointer}`;
  const tokens = splitPointer(full);
  let cur = dataModel;
  for (const token of tokens) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (FORBIDDEN_KEYS.has(token)) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(token);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (Object.hasOwn(cur, token)) {
      cur = cur[token];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Immutably updates `dataModel` at JSON Pointer `path`. Setting `value: null` deletes the key. */
export function setDataAtPointer(dataModel, path, value) {
  const tokens = splitPointer(path || "/");
  if (!tokens.length) {
    if (value === null) return {};
    if (!isPlainObject(value)) throw new Error("Root data model must be a JSON object.");
    return structuredClone(value);
  }
  const root = isPlainObject(dataModel) ? structuredClone(dataModel) : {};
  let cur = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const key = tokens[i];
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`Forbidden path segment "${key}".`);
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx > A2UI_LIMITS.maxArrayLength) {
        throw new Error(`Invalid array index "${key}" in data model path.`);
      }
      if (!cur[idx] || typeof cur[idx] !== "object") cur[idx] = {};
      cur = cur[idx];
    } else {
      if (!cur[key] || typeof cur[key] !== "object") {
        const nextKey = tokens[i + 1];
        cur[key] = /^\d+$/.test(nextKey) ? [] : {};
      }
      cur = cur[key];
    }
  }
  const leaf = tokens[tokens.length - 1];
  if (FORBIDDEN_KEYS.has(leaf)) throw new Error(`Forbidden path segment "${leaf}".`);
  if (Array.isArray(cur)) {
    const idx = Number(leaf);
    if (!Number.isInteger(idx) || idx < 0 || idx > A2UI_LIMITS.maxArrayLength) {
      throw new Error(`Invalid array index "${leaf}" in data model path.`);
    }
    if (value === null) cur.splice(idx, 1);
    else cur[idx] = structuredClone(value);
  } else if (value === null) {
    delete cur[leaf];
  } else {
    cur[leaf] = structuredClone(value);
  }
  if (byteSize(root) > A2UI_LIMITS.maxDataModelBytes) {
    throw new Error(`Surface dataModel exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
  }
  return root;
}

// ── DynamicValue & Catalog function evaluation ─────────────────────────────

function coerceBool(v) {
  if (isPlainObject(v) && typeof v.valid === "boolean") return v.valid;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return false;
}

function formatDateTR35(date, pattern) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const monthsShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthsLong = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const daysShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const daysLong = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const y = date.getFullYear();
  const m = date.getMonth();
  const d = date.getDate();
  const dow = date.getDay();
  const H = date.getHours();
  const h = H % 12 || 12;
  const min = date.getMinutes();
  const sec = date.getSeconds();
  const a = H < 12 ? "AM" : "PM";
  const tokens = {
    yyyy: String(y),
    yy: String(y).slice(-2),
    MMMM: monthsLong[m],
    MMM: monthsShort[m],
    MM: pad(m + 1),
    M: String(m + 1),
    dd: pad(d),
    d: String(d),
    EEEE: daysLong[dow],
    E: daysShort[dow],
    HH: pad(H),
    H: String(H),
    hh: pad(h),
    h: String(h),
    mm: pad(min),
    ss: pad(sec),
    a,
  };
  return String(pattern).replace(/yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|E|HH|H|hh|h|mm|ss|a/g, (tok) => tokens[tok] ?? tok);
}

/** Evaluates a DynamicValue (`literal`, `{"@path": ...}`, or `{"@call": ...}`) against `dataModel`. */
export function resolveDynamicValue(value, dataModel, ctx = {}, depth = 0) {
  if (depth > 12) return undefined;
  const scopePath = ctx.scopePath || "";
  if (isPlainObject(value)) {
    if ("@path" in value) {
      return getDataAtPointer(dataModel, value["@path"], scopePath);
    }
    if ("@call" in value) {
      return evaluateFunctionCall(value, dataModel, ctx, depth + 1);
    }
  }
  return value;
}

export function resolveDynamicString(value, dataModel, ctx = {}) {
  const v = resolveDynamicValue(value, dataModel, ctx);
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

// One scope per render. Resolve in the current list item, never when the
// message is stored. Only committed renders deliver local warnings.
export function createA2uiSurfaceUrls({ surfaceId, urlPolicy, onUrlBlocked }) {
  const warnings = new Map();
  function check(raw, context, comp, ctx, path, allowDataImage = false) {
    const url = applyA2uiUrlPolicy(raw, context, { policy: urlPolicy, allowDataImage });
    if (!url) {
      const key = JSON.stringify([surfaceId, comp.id, ctx.scopePath, path]);
      warnings.set(key, a2uiUrlIssue(raw, context, "warning", surfaceId));
    }
    return url;
  }
  return {
    media(comp, field, model, ctx) {
      const raw = resolveDynamicValue(comp[field], model, ctx);
      if (raw != null) return check(raw, "media", comp, ctx, field, comp.component === "Image" || field === "posterUrl");
    },
    properties(comp, catalog, model, ctx) {
      return resolveCatalogUrls(comp, catalog, value => resolveDynamicValue(value, model, ctx),
        (raw, context, path) => check(raw, context, comp, ctx, path));
    },
    navigation: (raw, allowDeepLink = false) => checkA2uiOpenUrl(raw, { surfaceId, urlPolicy, onUrlBlocked, allowDeepLink }),
    flush(previous) {
      for (const [key, warning] of warnings) {
        if (previous?.get(key)?.message !== warning.message) reportA2uiUrlIssue(warning, onUrlBlocked);
      }
      return warnings;
    },
  };
}

export function resolveDynamicNumber(value, dataModel, ctx = {}) {
  const v = resolveDynamicValue(value, dataModel, ctx);
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function resolveDynamicBoolean(value, dataModel, ctx = {}) {
  return coerceBool(resolveDynamicValue(value, dataModel, ctx));
}

function nutritionText(v, dataModel, ctx) {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v === undefined || v === null) return "";
  const r = resolveDynamicValue(v, dataModel, ctx);
  if (typeof r === "number" && Number.isFinite(r)) return String(r);
  return typeof r === "string" ? r.trim() : "";
}

function nutritionRows(raw, dataModel, ctx, allowBold) {
  const rows = isPlainObject(raw) ? resolveDynamicValue(raw, dataModel, ctx) : raw;
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows.slice(0, 40)) {
    if (!isPlainObject(row)) continue;
    const name = nutritionText(row.name, dataModel, ctx);
    if (!name) continue;
    const indent = Number.isInteger(row.indent) ? Math.max(0, Math.min(2, row.indent)) : 0;
    let dailyValue = nutritionText(row.dailyValue, dataModel, ctx);
    if (dailyValue && /^\d+(\.\d+)?$/.test(dailyValue)) dailyValue += "%";
    out.push({
      name,
      amount: nutritionText(row.amount, dataModel, ctx),
      dailyValue,
      indent,
      bold: allowBold && (typeof row.bold === "boolean" ? row.bold : indent === 0),
    });
  }
  return out;
}

/**
 * Normalizes a NutritionFacts component into plain strings and rows for renderers and text fallback.
 * Numeric `dailyValue` entries get a "%" suffix; `bold` defaults to true for top-level nutrients.
 */
export function resolveNutritionFacts(comp, dataModel, ctx = {}) {
  const title = nutritionText(comp?.title, dataModel, ctx);
  return {
    title: title || "Nutrition Facts",
    subtitle: nutritionText(comp?.subtitle, dataModel, ctx),
    servings: nutritionText(comp?.servings, dataModel, ctx),
    servingSize: nutritionText(comp?.servingSize, dataModel, ctx),
    calories: nutritionText(comp?.calories, dataModel, ctx),
    nutrients: nutritionRows(comp?.nutrients, dataModel, ctx, true),
    vitamins: nutritionRows(comp?.vitamins, dataModel, ctx, false),
    footnote: nutritionText(comp?.footnote, dataModel, ctx),
  };
}

export function resolveDynamicStringList(value, dataModel, ctx = {}) {
  const v = resolveDynamicValue(value, dataModel, ctx);
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
  if (typeof v === "string" && v) return [v];
  return [];
}

/**
 * Interpolates `{{path}}` placeholders live against `dataModel` (e.g. `"Confirm {{selected}}"` or
 * `"Order {{selection.title}}"`). Supports leading-slash JSON Pointers, dot-separated paths, and
 * scope-relative paths.
 */
export function interpolateA2uiTemplate(template, dataModel, ctx = {}) {
  const raw = typeof template === "string" ? template : resolveDynamicString(template, dataModel, ctx);
  if (!raw || !raw.includes("{{")) return raw;
  const scopePath = ctx.scopePath || "";
  return raw.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, expr) => {
    const trimmed = String(expr || "").trim();
    if (!trimmed) return "";
    const pointer = trimmed.startsWith("/") ? trimmed : `/${trimmed.replace(/\./g, "/")}`;
    let val = getDataAtPointer(dataModel, pointer, scopePath);
    if (val === undefined && scopePath && !trimmed.startsWith("/")) {
      val = getDataAtPointer(dataModel, trimmed.replace(/\./g, "/"), scopePath);
    }
    if (val === undefined || val === null) return "";
    if (typeof val === "string") return val;
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    if (Array.isArray(val)) {
      return val
        .map((item) => (item === null || item === undefined ? "" : typeof item === "object" ? item.label ?? item.title ?? item.name ?? item.value ?? "" : String(item)))
        .filter(Boolean)
        .join(", ");
    }
    if (isPlainObject(val)) {
      for (const k of ["label", "title", "name", "value"]) {
        if (val[k] !== undefined && val[k] !== null && typeof val[k] !== "object") return String(val[k]);
      }
    }
    return "";
  });
}

const DESTRUCTIVE_ACTION_PATTERN =
  /(?:^|[\s_.:/-])(delete|remove|destroy|drop|purge|wipe|revoke|unlock|disarm|unarm|merge|force[-_ ]?push|terminate|erase|cancel[-_ ]?subscription|flag[-_ ]?cancel)(?:$|[\s_.:/-])|(?:delete|remove|destroy|purge|wipe|revoke|unlock|disarm|merge|terminate|erase)[A-Z0-9]/i;

function extractActionName(action) {
  if (!isPlainObject(action)) return "";
  if (typeof action?.event?.name === "string") return action.event.name;
  if (typeof action?.functionCall?.["@call"] === "string") return action.functionCall["@call"];
  return "";
}

/**
 * Returns true when an interactive action is destructive, security-sensitive (e.g. unlock, delete,
 * merge), explicitly marked with negative tone, or carries an explicit `confirm` policy.
 */
export function isDestructiveA2uiAction({ action, label, title, id, tone, confirm } = {}) {
  if (isPlainObject(confirm)) return true;
  if (tone === "negative" || tone === "danger") return true;
  const candidates = [
    extractActionName(action),
    typeof label === "string" ? label : "",
    typeof title === "string" ? title : "",
    typeof id === "string" ? id : "",
  ];
  return candidates.some((text) => text && DESTRUCTIVE_ACTION_PATTERN.test(text));
}

/**
 * Resolves the effective inline two-step confirmation config for an action. Returns `null` for
 * safe actions and a normalized `{ prompt, confirmLabel, cancelLabel, tone }` object whenever
 * confirmation is configured or mandatory (delete, unlock, merge, negative tone, etc.).
 */
export function resolveActionConfirmConfig({ action, label, title, id, tone, confirm } = {}, dataModel = {}, ctx = {}) {
  if (isPlainObject(confirm)) {
    const prompt = interpolateA2uiTemplate(resolveDynamicString(confirm.prompt, dataModel, ctx), dataModel, ctx).trim();
    const confirmLabel = confirm.confirmLabel !== undefined
      ? interpolateA2uiTemplate(resolveDynamicString(confirm.confirmLabel, dataModel, ctx), dataModel, ctx).trim()
      : "";
    const cancelLabel = confirm.cancelLabel !== undefined
      ? interpolateA2uiTemplate(resolveDynamicString(confirm.cancelLabel, dataModel, ctx), dataModel, ctx).trim()
      : "";
    const resolvedLabel = typeof label === "string" ? label.trim() : "";
    return {
      prompt: prompt || `Confirm ${resolvedLabel || title || "action"}?`,
      confirmLabel: confirmLabel || resolvedLabel || "Confirm",
      cancelLabel: cancelLabel || "Cancel",
      tone: TONE_VALUES.has(confirm.tone) ? confirm.tone : tone === "negative" ? "negative" : "warning",
    };
  }
  if (!isDestructiveA2uiAction({ action, label, title, id, tone })) return null;
  const resolvedLabel = typeof label === "string" && label.trim() ? label.trim() : "";
  const resolvedTitle = typeof title === "string" && title.trim() ? title.trim() : "";
  const actionName = extractActionName(action);
  const subject = resolvedLabel || resolvedTitle || actionName || "this action";
  return {
    prompt: `Confirm ${subject}?`,
    confirmLabel: resolvedLabel || "Confirm",
    cancelLabel: "Cancel",
    tone: "negative",
  };
}

function stringifyTableCell(cell) {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return cell;
  if (typeof cell === "number" || typeof cell === "boolean") return String(cell);
  if (isPlainObject(cell)) {
    for (const k of ["label", "text", "value", "title", "name"]) {
      if (cell[k] !== null && cell[k] !== undefined && typeof cell[k] !== "object") {
        return String(cell[k]);
      }
    }
    try {
      return JSON.stringify(cell);
    } catch {
      return "";
    }
  }
  if (Array.isArray(cell)) return cell.map(stringifyTableCell).filter(Boolean).join(", ");
  return String(cell);
}

/**
 * Normalizes Botkins Catalog `Table` columns and rows from canonical arrays (`string[]` / `string[][]`)
 * or object definitions (`{ key, label }[]` / `{ [key]: value }[]`), and computes layout hints
 * (`compactFirst`, `maxLens`, `weights`) so short key columns stay readable beside wide value columns.
 */
export function normalizeA2uiTable(columnsRaw, rowsRaw) {
  const rawCols = Array.isArray(columnsRaw) ? columnsRaw : [];
  const rawRows = Array.isArray(rowsRaw) ? rowsRaw : [];

  let colSpecs = rawCols.map((col, idx) => {
    if (isPlainObject(col)) {
      const labelSource = col.label ?? col.title ?? col.header ?? col.name ?? col.key ?? col.id ?? col.field;
      const keySource = col.key ?? col.field ?? col.id ?? col.name ?? labelSource;
      const label = labelSource !== undefined && labelSource !== null ? String(labelSource) : `Column ${idx + 1}`;
      const key = keySource !== undefined && keySource !== null ? String(keySource) : label;
      return { label, key };
    }
    const label = stringifyTableCell(col);
    return { label, key: label };
  });

  if (colSpecs.length === 0) {
    const firstObj = rawRows.find((r) => isPlainObject(r));
    if (firstObj) {
      colSpecs = Object.keys(firstObj).map((k) => ({ label: k, key: k }));
    }
  }

  const columns = colSpecs.map((c) => c.label);
  const colCount = columns.length;

  const lookupRowCell = (obj, spec) => {
    if (Object.hasOwn(obj, spec.key)) return obj[spec.key];
    if (Object.hasOwn(obj, spec.label)) return obj[spec.label];
    const keyLower = spec.key.toLowerCase();
    const labelLower = spec.label.toLowerCase();
    for (const k of Object.keys(obj)) {
      const kl = k.toLowerCase();
      if (kl === keyLower || kl === labelLower) return obj[k];
    }
    return "";
  };

  const rows = rawRows.map((row) => {
    if (Array.isArray(row)) {
      const cells = row.map(stringifyTableCell);
      while (colCount > 0 && cells.length < colCount) cells.push("");
      return cells;
    }
    if (isPlainObject(row)) {
      if (colSpecs.length > 0) {
        return colSpecs.map((spec) => stringifyTableCell(lookupRowCell(row, spec)));
      }
      return Object.values(row).map(stringifyTableCell);
    }
    const single = [stringifyTableCell(row)];
    while (single.length < colCount) single.push("");
    return single;
  });

  const effectiveCols = colCount || rows.reduce((m, r) => Math.max(m, r.length), 0);
  const maxLens = Array.from({ length: effectiveCols }, (_, ci) => {
    let max = (columns[ci] ?? "").length;
    for (const r of rows) {
      const len = (r[ci] ?? "").length;
      if (len > max) max = len;
    }
    return max;
  });

  const maxOther = effectiveCols > 1 ? Math.max(...maxLens.slice(1)) : 0;
  const compactFirst =
    effectiveCols >= 2 &&
    maxLens[0] > 0 &&
    maxLens[0] <= 24 &&
    maxOther >= Math.max(32, maxLens[0] * 2);

  const clamped = maxLens.map((len) => Math.max(6, Math.min(48, len || 6)));
  const minClamped = clamped.length ? Math.min(...clamped) : 6;
  const weights = clamped.map((len) => Number(Math.max(1, Math.min(3.5, len / minClamped)).toFixed(2)));

  return { columns, rows, maxLens, compactFirst, weights };
}

const COMPARISON_HEADER = /^(criteri(on|a)|features?|attributes?|aspects?|factors?|compare|comparison|vs\.?)$/i;

/**
 * Restacks a normalized table as label/value groups for a narrow or portrait screen, so it reads
 * without sideways scrolling. A comparison (blank or "Criterion"/"Feature" first header) becomes one
 * group per option column; any other table becomes one group per row, titled by its first cell.
 * Returns null when the table already fits as is (fewer than three columns, or no header).
 */
export function stackA2uiTable(columns, rows) {
  if (!Array.isArray(columns) || columns.length < 3 || !Array.isArray(rows) || rows.length === 0) return null;
  const comparison = COMPARISON_HEADER.test(String(columns[0] ?? "").trim()) || String(columns[0] ?? "").trim() === "";
  if (comparison) {
    return columns.slice(1).map((option, oi) => ({
      title: option || `Option ${oi + 1}`,
      items: rows.map((r) => ({ label: r[0] ?? "", value: r[oi + 1] ?? "" })),
    }));
  }
  return rows.map((r, ri) => ({
    title: r[0] || `Row ${ri + 1}`,
    items: columns.slice(1).map((label, ci) => ({ label, value: r[ci + 1] ?? "" })),
  }));
}

function evaluateFunctionCall(call, dataModel, ctx, depth) {
  const name = call["@call"];
  const args = call.args || {};
  const evalArg = (k) => resolveDynamicValue(args[k], dataModel, ctx, depth + 1);

  switch (name) {
    case "@index": {
      if (typeof ctx.itemIndex !== "number") return 0;
      const offset = args.offset !== undefined ? Number(evalArg("offset") || 0) : 0;
      return ctx.itemIndex + (Number.isFinite(offset) ? offset : 0);
    }
    case "required": {
      const v = evalArg("value");
      const valid =
        v !== null &&
        v !== undefined &&
        !(typeof v === "string" && v.trim() === "") &&
        !(Array.isArray(v) && v.length === 0);
      return { valid };
    }
    case "regex": {
      const v = String(evalArg("value") ?? "");
      const pat = String(args.pattern ?? "");
      if (!pat || pat.length > 256) return { valid: false };
      try {
        return { valid: new RegExp(pat, "u").test(v) };
      } catch {
        return { valid: false };
      }
    }
    case "length": {
      const v = String(evalArg("value") ?? "");
      const len = [...v].length;
      const okMin = args.min === undefined || len >= Number(args.min);
      const okMax = args.max === undefined || len <= Number(args.max);
      return { valid: okMin && okMax };
    }
    case "numeric": {
      const n = Number(evalArg("value"));
      if (!Number.isFinite(n)) return { valid: false };
      const okMin = args.min === undefined || n >= Number(args.min);
      const okMax = args.max === undefined || n <= Number(args.max);
      return { valid: okMin && okMax };
    }
    case "email": {
      const v = String(evalArg("value") ?? "").trim();
      return { valid: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) };
    }
    case "formatString": {
      const template = String(evalArg("value") ?? "");
      return template.replace(/(\\)?\$\{([^}]+)\}/g, (match, escaped, expr) => {
        if (escaped) return "${" + expr + "}";
        const trimmed = expr.trim();
        if (trimmed === "now()") return new Date().toISOString();
        const val = getDataAtPointer(dataModel, trimmed, ctx.scopePath || "");
        return val === undefined || val === null ? "" : String(val);
      });
    }
    case "formatNumber": {
      const n = Number(evalArg("value"));
      if (!Number.isFinite(n)) return "";
      const decimals = args.decimals !== undefined ? Number(evalArg("decimals")) : undefined;
      const grouping = args.grouping !== undefined ? coerceBool(evalArg("grouping")) : true;
      return new Intl.NumberFormat(undefined, {
        useGrouping: grouping,
        ...(Number.isInteger(decimals) && decimals >= 0 && decimals <= 20
          ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
          : {}),
      }).format(n);
    }
    case "formatCurrency": {
      const n = Number(evalArg("value"));
      const currency = String(evalArg("currency") || "USD").toUpperCase();
      if (!Number.isFinite(n)) return "";
      const decimals = args.decimals !== undefined ? Number(evalArg("decimals")) : undefined;
      const grouping = args.grouping !== undefined ? coerceBool(evalArg("grouping")) : true;
      try {
        return new Intl.NumberFormat(undefined, {
          style: "currency",
          currency,
          useGrouping: grouping,
          ...(Number.isInteger(decimals) && decimals >= 0 && decimals <= 20
            ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
            : {}),
        }).format(n);
      } catch {
        return `${currency} ${n}`;
      }
    }
    case "formatDate": {
      const raw = evalArg("value");
      const fmt = String(evalArg("format") ?? "");
      const date = raw instanceof Date ? raw : new Date(typeof raw === "number" || typeof raw === "string" ? raw : NaN);
      return formatDateTR35(date, fmt);
    }
    case "pluralize": {
      const n = Number(evalArg("value") ?? 0);
      const key = n === 0 && args.zero !== undefined ? "zero" : n === 1 && args.one !== undefined ? "one" : n === 2 && args.two !== undefined ? "two" : "other";
      return String(evalArg(key) ?? evalArg("other") ?? "");
    }
    case "and": {
      const list = Array.isArray(args.values) ? args.values : [];
      return list.every((item) => coerceBool(resolveDynamicValue(item, dataModel, ctx, depth + 1)));
    }
    case "or": {
      const list = Array.isArray(args.values) ? args.values : [];
      return list.some((item) => coerceBool(resolveDynamicValue(item, dataModel, ctx, depth + 1)));
    }
    case "not":
      return !coerceBool(evalArg("value"));
    case "getThemeMode":
      return ctx.themeMode === "dark" ? "dark" : "light";
    default:
      return undefined;
  }
}

/**
 * Executes a renderer-side function call (`callRendererFunction`) strictly against functions
 * declared in the active catalogs. Enforces side-effect confirmations (`openUrl`, `copyToClipboard`)
 * through `handlers` and validates the return value against the catalog's declared `returnType`.
 */
export async function executeRendererFunctionCall(callMessage, {
  dataModel = {},
  surfaceCatalogId = A2UI_BASIC_CATALOG_ID,
  inlineCatalogs = [],
  themeMode = "light",
  userActivated = false,
  urlPolicy,
  onUrlBlocked,
  surfaceId,
  handlers = {},
} = {}) {
  const req = callMessage?.callRendererFunction || callMessage;
  const functionCallId = typeof req?.functionCallId === "string" ? req.functionCallId.trim() : "";
  const callFunction = req?.callFunction;
  if (!functionCallId || !isPlainObject(callFunction) || typeof callFunction["@call"] !== "string") {
    return buildRendererFunctionResponseEnvelope({
      functionCallId: functionCallId || "invalid",
      error: { code: "INVALID_CALL", message: "Missing functionCallId or callFunction." },
    });
  }
  const fnName = callFunction["@call"];
  const catalogId = callFunction.catalogId || surfaceCatalogId;
  const found = lookupCatalogFunction(fnName, catalogId, { surfaceCatalogId, inlineCatalogs });
  if (!found) {
    return buildRendererFunctionResponseEnvelope({
      functionCallId,
      error: {
        code: "UNKNOWN_FUNCTION",
        message: `Function "${fnName}" is not declared in active catalog "${catalogId}".`,
      },
    });
  }
  if (found.def.allowedCallers === "agentOnly") {
    return buildRendererFunctionResponseEnvelope({
      functionCallId,
      error: {
        code: "UNAUTHORIZED_CALLER",
        message: `Function "${fnName}" is agentOnly and cannot run on the renderer.`,
      },
    });
  }

  // Resolve dynamic args against the surface dataModel.
  const resolvedArgs = {};
  if (isPlainObject(callFunction.args)) {
    for (const [k, v] of Object.entries(callFunction.args)) {
      resolvedArgs[k] = resolveDynamicValue(v, dataModel, { themeMode });
    }
  }

  // Side-effecting functions require confirmation / user activation.
  if (fnName === "openUrl") {
    const confirm = handlers.confirmSideEffect;
    if (!userActivated && typeof confirm !== "function") {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "USER_ACTIVATION_REQUIRED", message: "openUrl requires explicit user confirmation." },
      });
    }
    const result = checkA2uiOpenUrl(resolvedArgs.url, { urlPolicy, onUrlBlocked, surfaceId: surfaceId ?? req.surfaceId });
    if (result.error) return buildRendererFunctionResponseEnvelope({ functionCallId, error: result.error });
    try {
      // Only ask for confirmation of the destination we will actually open.
      if (confirm && !await confirm({ name: fnName, catalogId, args: { url: result.url } })) {
        return buildRendererFunctionResponseEnvelope({ functionCallId, error: { code: "USER_DECLINED", message: "User declined opening URL." } });
      }
      await handlers.openUrl(result.url);
      return buildRendererFunctionResponseEnvelope({ functionCallId, value: null });
    } catch {
      return buildRendererFunctionResponseEnvelope({ functionCallId, error: { code: "EXECUTION_ERROR", message: "Could not open the link." } });
    }
  }

  if (fnName === "openSpace") {
    const space = typeof resolvedArgs.space === "string" ? resolvedArgs.space.trim() : "";
    if (!space) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "INVALID_ARGS", message: "openSpace requires a non-empty space string." },
      });
    }
    const panel = typeof resolvedArgs.panel === "string" && resolvedArgs.panel.trim() ? resolvedArgs.panel.trim() : undefined;
    if (typeof handlers.confirmSideEffect === "function") {
      const ok = await handlers.confirmSideEffect({ name: fnName, catalogId, args: resolvedArgs });
      if (!ok) {
        return buildRendererFunctionResponseEnvelope({
          functionCallId,
          error: { code: "USER_DECLINED", message: "User declined opening space." },
        });
      }
    } else if (!userActivated) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "USER_ACTIVATION_REQUIRED", message: "openSpace requires user activation." },
      });
    }
    if (typeof handlers.openSpace === "function") {
      try {
        await handlers.openSpace(panel ? { space, panel } : { space });
      } catch (err) {
        return buildRendererFunctionResponseEnvelope({
          functionCallId,
          error: { code: "SPACE_ACCESS_DENIED", message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return buildRendererFunctionResponseEnvelope({ functionCallId, value: null });
  }

  if (fnName === "copyToClipboard") {
    const text = typeof resolvedArgs.text === "string" ? resolvedArgs.text : "";
    if (typeof handlers.confirmSideEffect === "function") {
      const ok = await handlers.confirmSideEffect({ name: fnName, catalogId, args: resolvedArgs });
      if (!ok) {
        return buildRendererFunctionResponseEnvelope({
          functionCallId,
          error: { code: "USER_DECLINED", message: "User declined clipboard copy." },
        });
      }
    } else if (!userActivated) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "USER_ACTIVATION_REQUIRED", message: "copyToClipboard requires user activation." },
      });
    }
    const copied = typeof handlers.copyToClipboard === "function" ? Boolean(await handlers.copyToClipboard(text)) : false;
    return buildRendererFunctionResponseEnvelope({ functionCallId, value: copied });
  }

  // Pure built-in Basic & Botkins renderer functions
  const pureValue = evaluateFunctionCall({ "@call": fnName, args: resolvedArgs }, dataModel, { themeMode }, 0);
  if (pureValue !== undefined) {
    const check = validateFunctionReturnValue(pureValue, found.def);
    if (!check.valid) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "INVALID_RETURN", message: check.message },
      });
    }
    return buildRendererFunctionResponseEnvelope({ functionCallId, value: pureValue });
  }

  // Custom renderer handler provided by host/client for inline catalog functions
  if (typeof handlers.custom === "function") {
    const res = await handlers.custom({ name: fnName, catalogId, args: resolvedArgs });
    const check = validateFunctionReturnValue(res, found.def);
    if (!check.valid) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "INVALID_RETURN", message: check.message },
      });
    }
    return buildRendererFunctionResponseEnvelope({ functionCallId, value: res });
  }

  return buildRendererFunctionResponseEnvelope({
    functionCallId,
    error: { code: "NOT_IMPLEMENTED", message: `Renderer has no handler for "${fnName}".` },
  });
}

/** Evaluates a component's `@checks` rules and returns the list of failing error messages. */
export function evaluateChecks(component, dataModel, ctx = {}) {
  const checks = Array.isArray(component?.["@checks"]) ? component["@checks"] : [];
  const errors = [];
  for (const rule of checks) {
    const res = resolveDynamicValue(rule.condition, dataModel, ctx);
    const ok = coerceBool(res);
    if (!ok) {
      errors.push((isPlainObject(res) && typeof res.message === "string" && res.message) || rule.message || "Invalid value");
    }
  }
  return errors;
}

/** Resolves an Action's event context against the surface's current data model. */
export function resolveActionEvent(action, dataModel, ctx = {}) {
  if (!action?.event) return null;
  const resolvedContext = {};
  if (isPlainObject(action.event.context)) {
    for (const [k, v] of Object.entries(action.event.context)) {
      resolvedContext[k] = resolveDynamicValue(v, dataModel, ctx);
    }
  }
  const userMessage = action.event.userMessage !== undefined ? resolveDynamicString(action.event.userMessage, dataModel, ctx) : undefined;
  return {
    name: action.event.name,
    ...(userMessage ? { userMessage } : {}),
    context: resolvedContext,
  };
}

// Unbound controls need a stable JSON Pointer too. A List can render the same component in many scopes.
export function a2uiAnswerField(comp, field, data, ctx) {
  const initial = field === "selected" ? comp.selected ?? comp.selectedId : comp[field];
  const binding = field === "answers" ? comp.answersPath : initial?.["@path"];
  const scope = ctx.scopePath || "";
  if (typeof binding === "string") {
    const path = binding.startsWith("/") ? binding : `${scope.replace(/\/$/, "")}/${binding}`;
    return { path, value: getDataAtPointer(data, path) };
  }
  // Each property must fit the model's 128-character key limit, even with long IDs.
  const key = JSON.stringify([comp.id, scope]).match(/[^]{1,120}/g)
    .map(part => `k${part.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("/");
  const path = `/_botkinsAnswers/${key}/${field}`;
  return { path, value: getDataAtPointer(data, path) ?? initial };
}

export function a2uiActionReceipt(surface, source, action, ctx) {
  const name = action?.event?.name?.trim();
  if (!name || !surface.acted) return undefined;
  const prefix = `${surface.surfaceId}:${source}:${name}`;
  return surface.acted[`${prefix}:${ctx.itemIndex ?? 0}`.slice(0, 128)] ??
    (ctx.itemIndex === undefined ? surface.acted[prefix] : undefined);
}

export function resolveDecisionStatus(surface, comp, data, ctx) {
  const status = resolveDynamicString(comp.status, data, ctx) || "pending";
  if (status === "pending" && comp.component === "ActionRow" && !comp.status?.["@path"]) {
    // A choice such as Keep has no event receipt. Read its scoped data-only answer.
    const saved = a2uiAnswerField(comp, "status", data, ctx).value;
    if (saved === "confirmed" || saved === "dismissed") return saved;
  }
  if (status !== "pending" || !surface.acted) return status;
  if (comp.component === "ApprovalCard") {
    if (a2uiActionReceipt(surface, `${comp.id}:approve`, comp.approveAction, ctx)) return "approved";
    if (a2uiActionReceipt(surface, `${comp.id}:reject`, comp.rejectAction, ctx)) return "rejected";
  } else if (Array.isArray(comp.actions) && !comp.status?.["@path"]) {
    const choice = comp.actions.find((a, i) => a && a2uiActionReceipt(surface, `${comp.id}:${a.id ?? i}`, a.action, ctx));
    if (choice) return choice.nextStatus ?? (choice.action.event.name === "dismiss" ? "dismissed" : "confirmed");
  }
  return status;
}

export function resolveQuestionCardState(surface, comp, data, ctx) {
  const step = a2uiAnswerField(comp, "activeIndex", data, ctx);
  const draft = a2uiAnswerField(comp, "answers", data, ctx);
  const status = a2uiAnswerField(comp, "status", data, ctx);
  const submit = comp.submitAction ?? { event: { name: "question_card.submit" } };
  const sent = a2uiActionReceipt(surface, comp.id, submit, ctx) ?? a2uiActionReceipt(surface, `${comp.id}:submit`, submit, ctx);
  const dismissed = a2uiActionReceipt(surface, comp.id, comp.dismissAction, ctx);
  const raw = sent?.answers ?? draft.value;
  const answers = {};
  if (isPlainObject(raw)) {
    for (const [id, answer] of Object.entries(raw)) {
      if (!isPlainObject(answer) || FORBIDDEN_KEYS.has(id)) continue;
      if (typeof answer.optionId === "string" && answer.optionId.trim()) answers[id] = { optionId: answer.optionId.trim() };
      else if (typeof answer.customText === "string" && answer.customText) answers[id] = { customText: answer.customText };
    }
  }
  return {
    stepPath: step.path, answersPath: draft.path, statusPath: status.path,
    activeIndex: Math.trunc(resolveDynamicNumber(step.value, data, ctx)),
    answers, hasAnswers: isPlainObject(raw),
    status: sent ? "submitted" : dismissed ? "dismissed" : resolveDynamicString(status.value, data, ctx).trim().toLowerCase() || "pending",
  };
}

// A control is not necessarily a request. Chat launchers, live sheets and the host's
// Inbox projection must agree, even for saved cards from an older client.
// A single switch or slider on a receipt or tracker is an optional preference, not a form.
const answerInputs = new Set(["TextField", "ChoicePicker", "DateTimeInput"]);
const approvalEvent = /^(?:approve|reject|deny)(?:$|[._:-])/i;
const answerEvent = /^(?:submit|answer|accept|decline|choose|select|respond|yes|no)(?:$|[._:-])/i;
const utilityEvent = /^(?:open|view|copy|refresh|track|show|preview|navigate|mark[._-]read)(?:$|[._:-])/i;
const acknowledgement = value => /^(?:ok(?:ay)?|got it|understood|noted|thanks|thank you|ack|acknowledged?|dismiss|close|sounds good|👍)[.!\s]*$/i.test(value.trim());

// Plain Output cards also carry workflow provenance. Only these modes handle a response.
const workflowAction = surface => surface.workflow?.onAction === "resume" || surface.workflow?.onAction === "trigger";

// A legacy FYI encoded as a one-option quiz should not acquire a Send button.
// Only collapse a pure acknowledgment, never a workflow, custom answer or consent.
export function isA2uiAcknowledgement(surface, card, data, ctx) {
  const submit = card.submitAction?.event?.name?.trim().toLowerCase() ?? "";
  if (workflowAction(surface) || surface.dispatch?.prompt?.trim() || card.confirm || approvalEvent.test(submit) ||
      submit === "dispatch" || isDestructiveA2uiAction({ action: card.submitAction })) return false;
  const questions = resolveDynamicValue(card.questions, data, ctx);
  return Array.isArray(questions) && questions.length > 0 && questions.every(q =>
    q?.allowCustom !== true && Array.isArray(q?.options) && q.options.length > 0 &&
    q.options.every(o => acknowledgement(resolveDynamicString(o?.label, data, ctx))));
}

function stepResolved(step, completed, model, ctx) {
  const status = resolveDynamicString(step.status, model, ctx).trim();
  // A bound status can reopen a step. A static "pending" yields to the saved completion.
  if (status && typeof step.status?.["@path"] === "string") return isCardDeckStepResolved(status);
  if (isCardDeckStepResolved(status)) return true;
  if (Array.isArray(completed)) return completed.includes(step.id);
  const saved = completed?.[step.id];
  return saved === true || isCardDeckStepResolved(saved);
}

export function pendingA2uiDecisions(surface, data = surface.dataModel) {
  return waitingParts(surface, data).decisions;
}

const declineEvent = /^(?:(?:reject|deny|decline|dismiss)(?:$|[._:-])|(?:cancel|no|not[._-]now|no[._-]thanks)$)/i;
const declineLabel = /^(?:reject|deny|decline|dismiss|cancel|no|no,? thanks|not now)[.!\s]*$/i;

/**
 * The words of the app's own way out of a card, or null when it needs none: it waits for nothing, or the
 * bot gave each open decision a no. One rule and one control for every card, on phone and desktop. The
 * host ends what waits (`bk-cards/src/dismiss.rs`). A member gets it only on a card a member may answer.
 */
export function a2uiWayOut(surface, data = surface.dataModel, member = false) {
  // A Link review has its own Cancel, which also releases the payment.
  if (surface.surfaceId.startsWith("payment_approval_")) return null;
  const { decisions, declinable, picker } = waitingParts(surface, data);
  if (member && (surface.allowMembers !== true || decisions.some(d => !d.shared || d.dispatch))) return null;
  const open = decisions.filter(d => !declinable.has(d));
  if (!open.length) return picker && !decisions.length ? "Not now" : null;
  return open.some(d => d.kind === "approval") ? "Decline" : "Not now";
}

/** The action that the way out sends. No component of a bot can have this id. */
export const a2uiWayOutAction = surface => ({ version: "1.0", surfaceId: surface.surfaceId, sourceComponentId: "botkins:dismiss", name: "dismiss" });

/** What a card is called on the one line that is left of it: its own title or question, without the choices. */
export function a2uiCardTitle(surface, data = surface.dataModel) {
  const components = new Map((surface.components ?? []).map(c => [c.id, c]));
  let root = components.get("root");
  for (let depth = 0; root?.component === "Card" && depth < 10; depth++) root = components.get(root.child);
  const questions = root?.component === "QuestionCard" ? resolveDynamicValue(root.questions, data) : undefined;
  const own = resolveDynamicString(Array.isArray(questions) ? questions[0]?.prompt : root?.title, data).trim();
  return own || summarizeA2uiSurface({ ...surface, dataModel: data }).lines[0] || "Interactive card";
}

const pickers = new Set(["OptionList", "CompareCards", "SlotGrid", "ChoicePicker"]);

/**
 * What a card waits for: its decisions, which of them the bot already gave a no, and whether it has a
 * picker with something to send. A picker alone asks for no response sheet or Inbox row.
 */
function waitingParts(surface, data) {
  const none = { decisions: [], declinable: new Set(), picker: false };
  if (surface.deleted || (surface.state && surface.state !== "open")) return none;
  if (surface.hostPlan && surface.hostPlan.status !== "draft") return none;
  const components = new Map(surface.components?.map(c => [c.id, c]));
  const checkout = surface.surfaceId.startsWith("payment_approval_");
  if (checkout && surface.hostPayment === false) return none;
  // A newer catalog can force the renderer into its summary view. In that case only
  // actions actually exposed by the summary may open a sheet. A link is not a submit.
  const fallback = surface.catalogId && hasUnsupportedA2uiComponent(surface)
    ? summarizeA2uiSurface({ ...surface, dataModel: data }).actions : null;
  const decisions = [];
  const declinable = new Set();
  let picker = false;
  let dismissable = false;
  const scopes = new Map();
  const pending = (ctx, kind, id, choices, declines) => {
    let actionable = false;
    let shared = false;
    let dispatch = false;
    for (const [source, action] of choices) {
      const name = action?.event?.name?.trim().toLowerCase();
      if (!name || name === "noop" || name === "dismiss" || (!checkout && name.startsWith("payment_"))) continue;
      if (name === "dispatch" && !surface.dispatch?.prompt && !action.event.context?.prompt) continue;
      if (a2uiActionReceipt(surface, source, action, ctx)) return;
      if (fallback && !fallback.some(a => a.componentId === source && a.scopePath === ctx.scopePath && a.action === action)) continue;
      if (name === "dispatch") dispatch = true;
      else if (surface.allowMembers === true && !checkout) shared = true;
      actionable = true;
    }
    if (!actionable) return;
    decisions.push({ kind, id, scopePath: ctx.scopePath, shared, dispatch });
    if (declines) declinable.add(decisions[decisions.length - 1]);
  };

  // Walk rendered references, not the flat component catalog. An update can leave
  // old buttons in it. Repeated fields and receipts belong to their own row.
  function visit(id, ctx, depth) {
    const c = components.get(id);
    if (!c || depth > 24) return;
    let scope = scopes.get(ctx.scopePath);
    if (!scope) {
      scope = { ctx, seen: new Set(), buttons: [], form: false, preference: false, declines: false, pickers: [] };
      scopes.set(ctx.scopePath, scope);
    }
    if (scope.seen.has(id)) return;
    scope.seen.add(id);
    const child = childId => visit(childId, ctx, depth + 1);
    const label = value => resolveDynamicString(value, data, ctx).trim();
    const wordsOf = control => control.labelTemplate !== undefined ? interpolateA2uiTemplate(label(control.labelTemplate), data, ctx)
      : label(control.label ?? components.get(control.child)?.text);
    const declines = control => {
      const name = control.action?.event?.name?.trim().toLowerCase() ?? "";
      if (name === "dismiss") dismissable = true;
      // A choice that is only kept in the card's data leaves a workflow waiting.
      return (control.nextStatus === "dismissed" && (!!name || !workflowAction(surface))) || (!!name && name !== "noop" && (declineEvent.test(name) || declineLabel.test(wordsOf(control))));
    };
    const optional = control => {
      const name = control.action?.event?.name?.trim().toLowerCase();
      if (!name || name === "noop" || name === "dismiss" || name === "open_frame" || name === "goal_letter_mark_read") return true;
      if (workflowAction(surface) || name === "dispatch" || approvalEvent.test(name) || answerEvent.test(name) ||
          isDestructiveA2uiAction(control)) return false;
      const text = wordsOf(control);
      return utilityEvent.test(name) || acknowledgement(text) || acknowledgement(name) || /^(?:ack|acknowledged?|dismiss|got_it)[._:-]/.test(name);
    };
    if (c.component === "CardDeck" && c.steps?.length) {
      const completed = getDataAtPointer(data, c.completedPath, ctx.scopePath);
      const open = c.steps.filter(step => !stepResolved(step, completed, data, ctx));
      for (const step of open) child(step.child);
      if (!open.length && !optional({ action: c.completeAction, label: c.completeActionLabel, confirm: c.confirm })) {
        pending(ctx, "form", id, [[`${id}:complete`, c.completeAction]]);
      }
      return;
    }
    if (pickers.has(c.component)) scope.pickers.push(c);
    // A modal or sheet trigger is local navigation, not a request to open a second sheet.
    if (c.component === "Modal" || (c.component === "OptionList" && c.presentation === "sheet")) return;
    if (c.component === "ApprovalCard" || c.component === "ActionRow") {
      if (resolveDecisionStatus(surface, c, data, ctx) !== "pending") return;
    }
    child(c.child);
    for (const tab of c.tabs ?? []) child(tab.child);
    if (Array.isArray(c.children)) c.children.forEach(child);
    else if (c.children?.componentId) {
      const { componentId, path } = c.children;
      const items = getDataAtPointer(data, path, ctx.scopePath);
      if (Array.isArray(items)) {
        const base = path.startsWith("/") ? path.replace(/\/$/, "") : `${ctx.scopePath}/${path}`;
        for (let i = 0; i < Math.min(items.length, 50); i++) {
          visit(componentId, { scopePath: `${base}/${i}`, itemIndex: i }, depth + 1);
        }
      }
    }
    if (checkout) {
      if (c.component === "Button" && (id === "payment_wallet" || id === "payment_review") && c.action?.event?.name === id) {
        scope.buttons.push(c);
      }
      return;
    }
    if (answerInputs.has(c.component)) scope.form = true;
    if (c.component === "CheckBox" || c.component === "Slider") scope.preference = true;
    if (c.component === "Button" && declines(c)) scope.declines = true;
    if (c.component === "Button" && !optional(c)) scope.buttons.push(c);
    if (c.component === "ApprovalCard") pending(ctx, "approval", id, [[`${id}:approve`, c.approveAction], [`${id}:reject`, c.rejectAction]], !!c.rejectAction);
    if (c.component === "QuestionCard") {
      if (resolveQuestionCardState(surface, c, data, ctx).status !== "pending") return;
      const questions = resolveDynamicValue(c.questions, data, ctx);
      if (!Array.isArray(questions)) return;
      const visible = questions.slice(0, 12).some(q => label(q?.prompt) && Array.isArray(q.options) && q.options.slice(0, 9).some(o => label(o?.label)));
      if (!visible || isA2uiAcknowledgement(surface, c, data, ctx)) return;
      pending(ctx, "question", id, [[id, c.submitAction ?? { event: { name: "question_card.submit" } }]],
        resolveDynamicBoolean(c.allowDismiss, data, ctx));
    }
    if (c.component === "ActionRow" && Array.isArray(c.actions)) {
      pending(ctx, "action", id, c.actions.flatMap((a, i) => !a || optional(a) ? [] : [[`${id}:${a.id ?? i}`, a.action]]),
        c.actions.some(a => a && declines(a)));
    }
  }
  visit("root", { scopePath: "" }, 0);
  for (const { ctx, form, preference, buttons, declines, pickers } of scopes.values()) {
    // A picker's receipt names the choice after the component.
    const sends = pickers.length && !declines ? [...pickers, ...buttons].filter(c => c.action?.event?.name && c.action.event.name !== "noop") : [];
    if (sends.length && !Object.keys(surface.acted ?? {}).some(key => sends.some(c => key.startsWith(`${surface.surfaceId}:${c.id}:`)))) picker = true;
    if (!buttons.length) continue;
    // Standalone shortcuts remain usable inline. Only submission and decision controls
    // should interrupt the conversation. Group alternative buttons as one answer.
    const approval = checkout || buttons.some(c => approvalEvent.test(c.action.event.name.trim()));
    const answers = checkout ? buttons : buttons.filter(c => {
      const name = c.action.event.name.trim();
      if (surface.hostPlan) return name === "plan_accept" || name === "plan_change";
      return approvalEvent.test(name) || answerEvent.test(name) || /^(?:confirm|dispatch)$/i.test(name) ||
        workflowAction(surface) || (preference && /^(?:save|send|apply)$/i.test(name));
    });
    // A "request changes" alternative settles the same form as Approve or Deny.
    // Navigation, dismissal and refresh actions were excluded before grouping.
    const choices = form ? buttons : answers;
    pending(ctx, approval ? "approval" : form || preference ? "form" : "action", "root", choices.map(c => [c.id, c.action]), declines);
  }
  // A Dismiss button closes the whole card.
  if (dismissable) decisions.forEach(d => declinable.add(d));
  return { decisions, declinable, picker: picker && !dismissable };
}

// ── Surface State Application & Integrity Checks ───────────────────────────

function childRefsOfComponent(c, registry, surfaceCatalogId) {
  const refs = [];
  // Only declared slots are references in custom catalogs. A field named content
  // can just as easily be prose, and a field named children can be a single ID.
  const cat = registry?.get(c["@catalogId"] || surfaceCatalogId);
  const def = cat && !cat.builtin ? cat.components?.[c.component] : null;
  if (def?.childSlots) {
    for (const [field, kind] of Object.entries(def.childSlots)) {
      const value = c[field];
      if (kind === "single" && typeof value === "string") refs.push({ field, id: value });
      else if (kind === "list" && Array.isArray(value)) {
        for (const id of value) refs.push({ field, id });
      } else if (kind === "list" && typeof value?.componentId === "string") {
        refs.push({ field: `${field}.componentId`, id: value.componentId });
      }
    }
    return refs;
  }
  if (typeof c.child === "string") refs.push({ field: "child", id: c.child });
  if (Array.isArray(c.children)) {
    for (const cid of c.children) refs.push({ field: "children", id: cid });
  } else if (isPlainObject(c.children) && typeof c.children.componentId === "string") {
    refs.push({ field: "children.componentId", id: c.children.componentId });
  }
  if (Array.isArray(c.tabs)) {
    for (const tab of c.tabs) {
      if (typeof tab?.child === "string") refs.push({ field: "tabs.child", id: tab.child });
    }
  }
  if (c.component === "CardDeck" && Array.isArray(c.steps)) {
    for (const step of c.steps) {
      if (isPlainObject(step) && typeof step.child === "string") {
        refs.push({ field: "steps.child", id: step.child });
      }
    }
  }
  if (typeof c.trigger === "string") refs.push({ field: "trigger", id: c.trigger });
  if (typeof c.content === "string") refs.push({ field: "content", id: c.content });

  return refs;
}

/**
 * Verifies component tree integrity: unique IDs, root exists, all referenced child IDs exist,
 * no cycles, and catalog composition constraints (`allowedParents` / `allowedChildren`).
 * Returns `{ valid, errors }`.
 */
export function validateSurfaceTree(surface, registry = null, legacyComponentIds) {
  const errors = [];
  const components = Array.isArray(surface?.components) ? surface.components : [];
  const surfaceCatalogId = surface?.catalogId || A2UI_BASIC_CATALOG_ID;
  const reg = registry || buildCatalogRegistry(surface?.inlineCatalogs || []);
  const byId = new Map();
  for (const [index, c] of components.entries()) {
    const error = componentIdError(c.id, `components[${index}].id`, legacyComponentIds);
    if (error) errors.push(error);
    if (byId.has(c.id)) errors.push(`Duplicate component id "${c.id}".`);
    byId.set(c.id, c);
  }
  if (!byId.has("root")) {
    errors.push('Surface must contain a component with id "root" (the top of the tree, usually a Column).');
  }

  const defOf = (c) => {
    const cat = reg.get(c["@catalogId"] || surfaceCatalogId);
    return cat && !cat.builtin ? cat.components?.[c.component] : null;
  };

  for (const c of components) {
    const refs = childRefsOfComponent(c, reg, surfaceCatalogId);
    const parentDef = defOf(c);
    for (const { field, id: targetId } of refs) {
      const target = byId.get(targetId);
      if (!target) {
        errors.push(`Component "${c.id}" references missing ${field} "${targetId}". Add a component with "id": "${targetId}" or change the reference.`);
        continue;
      }
      if (parentDef?.allowedChildren && !parentDef.allowedChildren.includes(target.component)) {
        errors.push(`UNALLOWED_CHILD: Component "${target.component}" is not allowed inside "${c.component}".`);
      }
      const childDef = defOf(target);
      if (childDef?.allowedParents && !childDef.allowedParents.includes(c.component)) {
        errors.push(`UNALLOWED_PARENT: Component "${target.component}" is not allowed as a child of "${c.component}".`);
      }
    }
  }

  // Root parent is implicit "Surface"
  const root = byId.get("root");
  if (root) {
    const rootDef = defOf(root);
    if (rootDef?.allowedParents && !rootDef.allowedParents.includes("Surface")) {
      errors.push(`UNALLOWED_PARENT: Component "${root.component}" is not allowed as a child of "Surface".`);
    }
  }

  // Cycle check from root
  const visiting = new Set();
  const visited = new Set();
  const walk = (id) => {
    if (visiting.has(id)) {
      errors.push(`Component cycle detected involving "${id}".`);
      return;
    }
    if (visited.has(id)) return;
    const c = byId.get(id);
    if (!c) return;
    visiting.add(id);
    for (const { id: r } of childRefsOfComponent(c, reg, surfaceCatalogId)) walk(r);
    visiting.delete(id);
    visited.add(id);
  };
  if (byId.has("root")) walk("root");
  return { valid: errors.length === 0, errors };
}

/**
 * Applies a validated sequence of A2UI v1.0 messages to a map of surfaces (`surfaceId -> A2uiSurface`).
 * Enforces v1.0 lifecycle rules (no duplicate createSurface without deleteSurface, updates require
 * existing surface, bot ownership for updates, and surface component limits), plus queues
 * `callRendererFunction` / records `agentFunctionResponse` messages on the surface or result.
 */
export function applyA2uiMessages(existingSurfaces, rawMessages, meta = {}, options = {}) {
  const inlineCatalogs = Array.isArray(meta.inlineCatalogs)
    ? meta.inlineCatalogs.map((c) => validateCatalogDefinition(c))
    : [];
  const allCatalogs = [...(options.extraCatalogs || []), ...inlineCatalogs];
  const map = new Map();
  const surfaceCatalogById = new Map();
  const previousComponentIds = new Map();
  for (const s of existingSurfaces ?? []) {
    map.set(s.surfaceId, structuredClone(s));
    if (!s.deleted) {
      const legacy = (s.components ?? []).filter(c => !UAX31_IDENT_RE.test(c.id)).map(c => c.id);
      if (legacy.length) previousComponentIds.set(s.surfaceId, new Set(legacy));
    }
    surfaceCatalogById.set(s.surfaceId, s.catalogId || A2UI_BASIC_CATALOG_ID);
    if (Array.isArray(s.inlineCatalogs)) allCatalogs.push(...s.inlineCatalogs);
  }
  const registry = buildCatalogRegistry(allCatalogs);
  const messages = validateA2uiMessages(rawMessages, { ...options, registry, surfaceCatalogById, previousComponentIds });
  const touchedIds = new Set();
  const createdIds = new Set();
  const deletedIds = new Set();
  const rendererFunctionCalls = [];
  const agentFunctionResponses = [];
  const now = meta.now ?? Date.now();

  for (const msg of messages) {
    if (msg.createSurface) {
      const cs = msg.createSurface;
      const existing = map.get(cs.surfaceId);
      if (existing && !existing.deleted) {
        throw new Error(`INTEGRITY_ERROR: Surface "${cs.surfaceId}" already exists. Send deleteSurface first or use updateComponents/updateDataModel.`);
      }
      const surface = {
        surfaceId: cs.surfaceId,
        version: A2UI_VERSION,
        catalogId: cs.catalogId || A2UI_BASIC_CATALOG_ID,
        sendDataModel: cs.sendDataModel === true,
        components: cs.components ? structuredClone(cs.components) : [],
        dataModel: cs.dataModel ? structuredClone(cs.dataModel) : {},
        ...(inlineCatalogs.length ? { inlineCatalogs: structuredClone(inlineCatalogs) } : {}),
        ...(cs.metadata ? { metadata: cs.metadata } : {}),
        ...(meta.botId ? { ownerBotId: meta.botId } : {}),
        ...(meta.allowMembers === true ? { allowMembers: true } : {}),
        ...(meta.workflow ? { workflow: structuredClone(meta.workflow) } : {}),
        ...(meta.dispatch ? { dispatch: structuredClone(meta.dispatch) } : {}),
        createdAt: now,
        updatedAt: now,
      };
      map.set(cs.surfaceId, surface);
      createdIds.add(cs.surfaceId);
      deletedIds.delete(cs.surfaceId);
      touchedIds.add(cs.surfaceId);
    } else if (msg.updateComponents) {
      const uc = msg.updateComponents;
      const surface = map.get(uc.surfaceId);
      if (!surface || surface.deleted) {
        throw new Error(`Surface "${uc.surfaceId}" does not exist. Send createSurface first.`);
      }
      if (meta.botId && surface.ownerBotId && surface.ownerBotId !== meta.botId) {
        throw new Error(`Surface "${uc.surfaceId}" belongs to another bot and cannot be updated.`);
      }
      const byId = new Map(surface.components.map((c) => [c.id, c]));
      for (const comp of uc.components) {
        byId.set(comp.id, structuredClone(comp));
      }
      if (byId.size > A2UI_LIMITS.maxComponents) {
        throw new Error(`Surface "${uc.surfaceId}" exceeds maximum of ${A2UI_LIMITS.maxComponents} components.`);
      }
      surface.components = [...byId.values()];
      surface.updatedAt = now;
      touchedIds.add(uc.surfaceId);
    } else if (msg.updateDataModel) {
      const ud = msg.updateDataModel;
      const surface = map.get(ud.surfaceId);
      if (!surface || surface.deleted) {
        throw new Error(`Surface "${ud.surfaceId}" does not exist. Send createSurface first.`);
      }
      if (meta.botId && surface.ownerBotId && surface.ownerBotId !== meta.botId) {
        throw new Error(`Surface "${ud.surfaceId}" belongs to another bot and cannot be updated.`);
      }
      surface.dataModel = setDataAtPointer(surface.dataModel, ud.path || "/", ud.value);
      surface.updatedAt = now;
      touchedIds.add(ud.surfaceId);
    } else if (msg.deleteSurface) {
      const ds = msg.deleteSurface;
      const surface = map.get(ds.surfaceId);
      if (!surface || surface.deleted) {
        throw new Error(`Surface "${ds.surfaceId}" does not exist.`);
      }
      if (meta.botId && surface.ownerBotId && surface.ownerBotId !== meta.botId) {
        throw new Error(`Surface "${ds.surfaceId}" belongs to another bot and cannot be deleted.`);
      }
      surface.deleted = true;
      surface.updatedAt = now;
      deletedIds.add(ds.surfaceId);
      touchedIds.add(ds.surfaceId);
    } else if (msg.callRendererFunction) {
      rendererFunctionCalls.push(msg.callRendererFunction);
      if (msg.callRendererFunction.surfaceId && map.has(msg.callRendererFunction.surfaceId)) {
        const surface = map.get(msg.callRendererFunction.surfaceId);
        if (meta.botId && surface.ownerBotId && surface.ownerBotId !== meta.botId) {
          throw new Error(`Surface "${surface.surfaceId}" belongs to another bot.`);
        }
        const pending = Array.isArray(surface.pendingRendererCalls) ? [...surface.pendingRendererCalls] : [];
        if (!pending.some((c) => c.functionCallId === msg.callRendererFunction.functionCallId)) {
          pending.push({ ...structuredClone(msg.callRendererFunction), createdAt: now });
        }
        surface.pendingRendererCalls = pending.slice(-A2UI_LIMITS.maxFunctionCallsPerSurface);
        surface.updatedAt = now;
        touchedIds.add(surface.surfaceId);
      }
    } else if (msg.agentFunctionResponse) {
      agentFunctionResponses.push(msg.agentFunctionResponse);
    }
  }

  // Validate tree integrity for every non-deleted touched surface that was created or had component
  // updates, reporting the problems of all of them together.
  const treeProblems = [];
  for (const id of touchedIds) {
    const surface = map.get(id);
    if (!surface || surface.deleted) continue;
    if (!surface.components.length) {
      treeProblems.push(`Surface "${id}" has no components. Include components with a "root" component.`);
      continue;
    }
    const legacyIds = createdIds.has(id) ? options.legacyComponentIds : previousComponentIds.get(id);
    const treeCheck = validateSurfaceTree(surface, registry, legacyIds);
    if (!treeCheck.valid) treeProblems.push(...treeCheck.errors.map((e) => `Surface "${id}" tree error: ${e}`));
    if (byteSize(surface) > A2UI_LIMITS.maxPayloadBytes) {
      treeProblems.push(`Surface "${id}" exceeds maximum stored size of ${A2UI_LIMITS.maxPayloadBytes} bytes.`);
    }
  }
  throwProblems(treeProblems);

  return {
    surfaces: map,
    createdIds: [...createdIds],
    updatedIds: [...touchedIds].filter((id) => !createdIds.has(id) && !deletedIds.has(id)),
    deletedIds: [...deletedIds],
    touchedIds: [...touchedIds],
    rendererFunctionCalls,
    agentFunctionResponses,
  };
}

// ── Plain-text fallback extraction (for notifications, unknown catalogs, rich-cards-off) ──

/** Checks whether a surface uses any component or catalog not natively rendered by Desktop/Mobile. */
export function hasUnsupportedA2uiComponent(surface) {
  if (!surface || !Array.isArray(surface.components)) return false;
  const defaultCatalog = surface.catalogId || A2UI_BASIC_CATALOG_ID;
  for (const c of surface.components) {
    const catId = c["@catalogId"] || defaultCatalog;
    if (catId === A2UI_BASIC_CATALOG_ID && A2UI_BASIC_COMPONENTS.has(c.component)) continue;
    if (catId === A2UI_BOTKINS_CATALOG_ID && (A2UI_BOTKINS_COMPONENTS.has(c.component) || A2UI_BASIC_COMPONENTS.has(c.component))) continue;
    return true;
  }
  return false;
}

/**
 * Extracts a concise plain-text summary and clickable action descriptors from a surface.
 * Used for `message.text` fallbacks, rich-cards-off rendering, and unknown-catalog fallback.
 */
export function summarizeA2uiSurface(surface, urls) {
  if (!surface || surface.deleted || !Array.isArray(surface.components)) {
    return { lines: [], actions: [], text: "" };
  }
  const byId = new Map(surface.components.map((c) => [c.id, c]));
  const data = surface.dataModel || {};
  const lines = [];
  const actions = [];
  const seen = new Set();

  const labelOf = (compId, ctx) => {
    const c = byId.get(compId);
    if (!c) return "";
    if (c.component === "Text") return resolveDynamicString(c.text, data, ctx).trim();
    if (c.component === "Icon") return typeof c.name === "string" ? c.name : "Action";
    if (c.component === "Row" || c.component === "Column") {
      if (Array.isArray(c.children)) {
        return c.children.map((id) => labelOf(id, ctx)).filter(Boolean).join(" ").trim();
      }
    }
    return c["@accessibility"]?.label ? resolveDynamicString(c["@accessibility"].label, data, ctx).trim() : "";
  };

  const visit = (id, ctx = {}, depth = 0) => {
    if (depth > 20 || !id) return;
    const visitKey = `${id}@${ctx.scopePath || ""}`;
    if (seen.has(visitKey)) return;
    seen.add(visitKey);
    const original = byId.get(id);
    if (!original) return;
    const catalogId = original["@catalogId"] || surface.catalogId;
    const catalog = surface.inlineCatalogs?.find(cat => cat.catalogId === catalogId);
    const c = catalog ? (urls ??= createA2uiSurfaceUrls({ surfaceId: surface.surfaceId })).properties(original, catalog, data, ctx) : original;
    switch (c.component) {
      case "Text": {
        const s = resolveDynamicString(c.text, data, ctx).trim();
        if (s) lines.push(s);
        break;
      }
      case "Image": {
        const desc = c.description ? resolveDynamicString(c.description, data, ctx).trim() : "";
        if (desc) lines.push(`[Image: ${desc}]`);
        break;
      }
      case "Video": {
        lines.push("[Video]");
        break;
      }
      case "AudioPlayer": {
        const desc = c.description ? resolveDynamicString(c.description, data, ctx).trim() : "";
        lines.push(desc ? `[Audio: ${desc}]` : "[Audio]");
        break;
      }
      case "Button": {
        const templated = c.labelTemplate !== undefined
          ? interpolateA2uiTemplate(resolveDynamicString(c.labelTemplate, data, ctx), data, ctx).trim()
          : "";
        const label = templated || labelOf(c.child, ctx) || c.action?.event?.name || c.action?.functionCall?.["@call"] || "Action";
        if (a2uiActionReceipt(surface, c.id, c.action, ctx)) {
          lines.push(`${label} [Sent]`);
          break;
        }
        actions.push({
          componentId: c.id,
          label,
          title: label,
          variant: c.variant || "default",
          tone: typeof c.tone === "string" ? c.tone : undefined,
          confirm: c.confirm,
          action: c.action,
          scopePath: ctx.scopePath || "",
          itemIndex: ctx.itemIndex,
        });
        break;
      }
      case "TextField":
      case "CheckBox":
      case "ChoicePicker":
      case "Slider":
      case "DateTimeInput": {
        const label = c.label ? resolveDynamicString(c.label, data, ctx).trim() : c.id;
        const val = resolveDynamicValue(c.component === "ChoicePicker" ? a2uiAnswerField(c, "value", data, ctx).value : c.value, data, ctx);
        const formatted = Array.isArray(val) ? val.join(", ") : val === undefined || val === null ? "" : String(val);
        lines.push(formatted ? `${label}: ${formatted}` : label);
        break;
      }
      case "BotAvatar": {
        const n = resolveDynamicString(c.name, data, ctx).trim();
        const r = c.role ? resolveDynamicString(c.role, data, ctx).trim() : "";
        if (n) lines.push(r ? `${n} — ${r}` : n);
        break;
      }
      case "Badge":
      case "StatusBadge": {
        const l = resolveDynamicString(c.label, data, ctx).trim();
        if (l) lines.push(`[${l}]`);
        break;
      }
      case "Metric": {
        const l = resolveDynamicString(c.label, data, ctx).trim();
        const v = resolveDynamicString(c.value, data, ctx).trim();
        const d = c.delta ? resolveDynamicString(c.delta, data, ctx).trim() : "";
        lines.push(`${l}: ${v}${d ? ` (${d})` : ""}`);
        break;
      }
      case "Progress": {
        const l = resolveDynamicString(c.label, data, ctx).trim();
        const v = resolveDynamicNumber(c.value, data, ctx);
        const m = resolveDynamicNumber(c.max, data, ctx) || 100;
        const vl = c.valueLabel !== undefined ? resolveDynamicString(c.valueLabel, data, ctx).trim() : "";
        lines.push(vl ? `${l}: ${vl}` : `${l}: ${v}/${m}`);
        break;
      }
      case "Chart": {
        const t = c.title ? resolveDynamicString(c.title, data, ctx).trim() : "Chart";
        lines.push(`[${c.kind === "line" ? "Line" : "Bar"} chart: ${t}]`);
        break;
      }
      case "Table": {
        const t = c.title ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const colsRaw = resolveDynamicValue(c.columns, data, ctx);
        const rowsRaw = resolveDynamicValue(c.rows, data, ctx);
        const { columns, rows } = normalizeA2uiTable(colsRaw, rowsRaw);
        if (t) lines.push(t);
        if (columns.length > 0 || rows.length > 0) {
          lines.push(`${columns.join(" | ")} (${rows.length} rows)`);
        }
        break;
      }
      case "TaskCard": {
        const t = resolveDynamicString(c.title, data, ctx).trim();
        const s = c.summary ? resolveDynamicString(c.summary, data, ctx).trim() : "";
        if (t) lines.push(s ? `${t} — ${s}` : t);
        if (c.action) {
          actions.push({
            componentId: c.id,
            label: c.actionLabel ? resolveDynamicString(c.actionLabel, data, ctx).trim() : "Open task",
            variant: "primary",
            action: c.action,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        if (c.child) visit(c.child, ctx, depth + 1);
        break;
      }
      case "NutritionFacts": {
        const nf = resolveNutritionFacts(c, data, ctx);
        lines.push(nf.subtitle ? `${nf.title}: ${nf.subtitle}` : nf.title);
        if (nf.servings) lines.push(nf.servings);
        if (nf.servingSize) lines.push(`Serving size: ${nf.servingSize}`);
        if (nf.calories) lines.push(`Calories: ${nf.calories}`);
        for (const row of [...nf.nutrients, ...nf.vitamins]) {
          const amt = row.amount ? ` ${row.amount}` : "";
          const dv = row.dailyValue ? ` (${row.dailyValue} DV)` : "";
          lines.push(`${"  ".repeat(row.indent)}${row.name}${amt}${dv}`);
        }
        break;
      }
      case "ApprovalCard": {
        const t = resolveDynamicString(c.title, data, ctx).trim();
        const s = c.summary ? resolveDynamicString(c.summary, data, ctx).trim() : "";
        if (t) lines.push(s ? `${t} — ${s}` : t);
        const status = resolveDecisionStatus(surface, c, data, ctx);
        if (status !== "pending") lines.push(status);
        if (status === "pending" && c.approveAction) {
          actions.push({
            componentId: `${c.id}:approve`,
            label: c.approveLabel ? resolveDynamicString(c.approveLabel, data, ctx).trim() : "Approve",
            variant: "primary",
            action: c.approveAction,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        if (status === "pending" && c.rejectAction) {
          actions.push({
            componentId: `${c.id}:reject`,
            label: c.rejectLabel ? resolveDynamicString(c.rejectLabel, data, ctx).trim() : "Reject",
            variant: "default",
            action: c.rejectAction,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        if (c.child) visit(c.child, ctx, depth + 1);
        break;
      }
      case "ScheduleStrip": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        if (heading) lines.push(heading);
        const items = resolveDynamicValue(c.items, data, ctx);
        if (Array.isArray(items)) {
          for (const item of items.slice(0, 12)) {
            if (!isPlainObject(item)) continue;
            const time = resolveDynamicString(item.time, data, ctx).trim();
            const title = resolveDynamicString(item.title, data, ctx).trim();
            const dur = item.duration !== undefined ? resolveDynamicString(item.duration, data, ctx).trim() : "";
            if (title) lines.push(`${time ? `${time} ` : ""}${title}${dur ? ` (${dur})` : ""}`);
          }
        }
        break;
      }
      case "Checklist": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const items = resolveDynamicValue(c.items, data, ctx);
        const list = Array.isArray(items) ? items.filter(isPlainObject) : [];
        const doneCount = list.filter((it) => coerceBool(resolveDynamicValue(it.done, data, ctx))).length;
        if (heading) lines.push(`${heading} (${doneCount}/${list.length})`);
        for (const item of list.slice(0, 12)) {
          const done = coerceBool(resolveDynamicValue(item.done, data, ctx));
          const lbl = resolveDynamicString(item.label, data, ctx).trim();
          if (lbl) lines.push(`[${done ? "x" : " "}] ${lbl}`);
        }
        break;
      }
      case "ActionRow": {
        const title = resolveDynamicString(c.title, data, ctx).trim();
        const subtitle = c.subtitle !== undefined ? resolveDynamicString(c.subtitle, data, ctx).trim() : "";
        const status = resolveDecisionStatus(surface, c, data, ctx);
        if (title) lines.push(`${title}${subtitle ? ` (${subtitle})` : ""}${status && status !== "pending" ? ` [${status}]` : ""}`);
        if (status === "pending" && Array.isArray(c.actions)) {
          c.actions.forEach((act, ai) => {
            if (!isPlainObject(act) || !act.action) return;
            const lbl = act.labelTemplate !== undefined
              ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, data, ctx), data, ctx).trim()
              : resolveDynamicString(act.label, data, ctx).trim();
            actions.push({
              componentId: `${c.id}:${act.id || ai}`,
              label: lbl || act.action?.event?.name || "Action",
              title,
              variant: act.variant || "default",
              tone: typeof act.tone === "string" ? act.tone : undefined,
              confirm: act.confirm,
              action: act.action,
              scopePath: ctx.scopePath || "",
              itemIndex: ctx.itemIndex,
            });
          });
        }
        break;
      }
      case "PipelineStepper": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        if (heading) lines.push(heading);
        const steps = resolveDynamicValue(c.steps, data, ctx);
        if (Array.isArray(steps)) {
          const summary = steps
            .filter(isPlainObject)
            .map((s) => `${resolveDynamicString(s.label, data, ctx).trim()}: ${s.status || "idle"}`)
            .filter(Boolean)
            .join(" -> ");
          if (summary) lines.push(summary);
        }
        break;
      }
      case "TriageList": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        if (heading) lines.push(heading);
        const items = resolveDynamicValue(c.items, data, ctx);
        if (Array.isArray(items)) {
          for (const item of items.slice(0, 12)) {
            if (!isPlainObject(item)) continue;
            const title = resolveDynamicString(item.title, data, ctx).trim();
            const sub = item.subtitle !== undefined ? resolveDynamicString(item.subtitle, data, ctx).trim() : "";
            if (title) lines.push(sub ? `${title}: ${sub}` : title);
          }
        }
        break;
      }
      case "ControlGrid": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        if (heading) lines.push(heading);
        const tiles = resolveDynamicValue(c.tiles, data, ctx);
        if (Array.isArray(tiles)) {
          for (const tile of tiles.slice(0, 16)) {
            if (!isPlainObject(tile)) continue;
            const lbl = resolveDynamicString(tile.label, data, ctx).trim();
            const val = resolveDynamicValue(tile.value, data, ctx);
            const unit = tile.unit !== undefined ? resolveDynamicString(tile.unit, data, ctx).trim() : "";
            if (lbl) lines.push(`${lbl}: ${val === undefined || val === null ? "" : String(val)}${unit}`);
          }
        }
        break;
      }
      case "CompareCards": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        if (heading) lines.push(heading);
        const selected = resolveDynamicString(a2uiAnswerField(c, "selected", data, ctx).value, data, ctx).trim();
        const options = resolveDynamicValue(c.options, data, ctx);
        if (Array.isArray(options)) {
          for (const opt of options.slice(0, 8)) {
            if (!isPlainObject(opt)) continue;
            const title = resolveDynamicString(opt.title, data, ctx).trim();
            const price = opt.price !== undefined ? resolveDynamicString(opt.price, data, ctx).trim() : "";
            const isSel = selected && (opt.value === selected || opt.id === selected);
            if (title) lines.push(`${isSel ? "* " : ""}${title}${price ? ` (${price})` : ""}`);
          }
        }
        break;
      }
      case "SlotGrid": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const selected = resolveDynamicString(a2uiAnswerField(c, "selected", data, ctx).value, data, ctx).trim();
        if (heading) lines.push(selected ? `${heading} (Selected: ${selected})` : heading);
        const days = resolveDynamicValue(c.days, data, ctx);
        if (Array.isArray(days)) {
          for (const day of days.slice(0, 7)) {
            if (!isPlainObject(day)) continue;
            const dayLabel = resolveDynamicString(day.label, data, ctx).trim();
            const slots = Array.isArray(day.slots)
              ? day.slots.filter(isPlainObject).map((s) => resolveDynamicString(s.label, data, ctx).trim()).filter(Boolean)
              : [];
            if (dayLabel) lines.push(`${dayLabel}: ${slots.join(", ")}`);
          }
        }
        break;
      }
      case "CardDeck": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const sub = c.subtitle !== undefined ? resolveDynamicString(c.subtitle, data, ctx).trim() : "";
        if (heading) lines.push(sub ? `${heading}: ${sub}` : heading);
        const completedMap = typeof c.completedPath === "string" ? getDataAtPointer(data, c.completedPath, ctx.scopePath || "") : null;
        let totalSteps = 0;
        let resolvedSteps = 0;
        if (Array.isArray(c.steps)) {
          c.steps.forEach((step, idx) => {
            if (!isPlainObject(step)) return;
            totalSteps += 1;
            const lbl = resolveDynamicString(step.label, data, ctx).trim();
            const mapStatus = isPlainObject(completedMap)
              ? typeof completedMap[step.id] === "string"
                ? completedMap[step.id].trim()
                : completedMap[step.id] === true
                  ? "done"
                  : ""
              : Array.isArray(completedMap) && completedMap.includes(step.id)
                ? "done"
                : "";
            const stepStatusIsBound = isPlainObject(step.status) && typeof step.status["@path"] === "string";
            const rawStepStatus = step.status !== undefined ? resolveDynamicString(step.status, data, ctx).trim() : "";
            const st = stepStatusIsBound
              ? rawStepStatus || mapStatus
              : isCardDeckStepResolved(rawStepStatus)
                ? rawStepStatus
                : mapStatus || rawStepStatus;
            const resolved = isCardDeckStepResolved(st);
            if (resolved) resolvedSteps += 1;
            if (lbl) lines.push(`${idx + 1}. [${resolved ? "x" : " "}] ${lbl}`);
            if (typeof step.child === "string") visit(step.child, ctx, depth + 1);
          });
        }
        if (c.completeAction && totalSteps > 0 && resolvedSteps === totalSteps) {
          const completeLbl = c.completeActionLabel ? resolveDynamicString(c.completeActionLabel, data, ctx).trim() : "Finish";
          actions.push({
            componentId: `${c.id}:complete`,
            label: completeLbl || "Finish",
            title: heading || completeLbl || "Finish",
            variant: "primary",
            ...(typeof c.tone === "string" ? { tone: c.tone } : {}),
            ...(c.confirm !== undefined ? { confirm: c.confirm } : {}),
            action: c.completeAction,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        break;
      }
      case "HeroArtifact": {
        const parts = [];
        const eyebrow = c.eyebrow !== undefined ? resolveDynamicString(c.eyebrow, data, ctx).trim() : "";
        const title = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const value = c.value !== undefined ? resolveDynamicString(c.value, data, ctx).trim() : "";
        const badge = c.badge !== undefined ? resolveDynamicString(c.badge, data, ctx).trim() : "";
        const meta = c.meta !== undefined ? resolveDynamicString(c.meta, data, ctx).trim() : "";
        if (eyebrow) parts.push(eyebrow);
        if (title) parts.push(title);
        if (value) parts.push(value);
        if (badge) parts.push(`[${badge}]`);
        if (meta) parts.push(`(${meta})`);
        if (parts.length > 0) lines.push(parts.join(" "));
        const sub = c.subtitle !== undefined ? resolveDynamicString(c.subtitle, data, ctx).trim() : "";
        if (sub) lines.push(sub);
        break;
      }
      case "OptionList": {
        const heading = c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "";
        const selected = resolveDynamicString(a2uiAnswerField(c, "selected", data, ctx).value, data, ctx).trim();
        if (heading) lines.push(selected ? `${heading} (Selected: ${selected})` : heading);
        const options = resolveDynamicValue(c.options, data, ctx);
        if (Array.isArray(options)) {
          for (const opt of options.slice(0, 12)) {
            if (!isPlainObject(opt)) continue;
            const title = resolveDynamicString(opt.title ?? opt.label, data, ctx).trim();
            const badge = opt.badge !== undefined
              ? resolveDynamicString(opt.badge, data, ctx).trim()
              : opt.chip !== undefined
                ? resolveDynamicString(opt.chip, data, ctx).trim()
                : "";
            const val = opt.value !== undefined ? resolveDynamicString(opt.value, data, ctx).trim() : String(opt.id ?? "");
            const isSel = selected && (val === selected || String(opt.id ?? "") === selected);
            if (title) lines.push(`${isSel ? "* " : ""}${title}${badge ? ` (${badge})` : ""}`);
          }
        }
        if (typeof c.trigger === "string") visit(c.trigger, ctx, depth + 1);
        if (c.action) {
          const confirmLbl = c.confirmLabelTemplate !== undefined
            ? interpolateA2uiTemplate(resolveDynamicString(c.confirmLabelTemplate, data, ctx), data, ctx).trim()
            : c.confirmLabel !== undefined
              ? resolveDynamicString(c.confirmLabel, data, ctx).trim()
              : c.triggerLabel !== undefined
                ? resolveDynamicString(c.triggerLabel, data, ctx).trim()
                : "Confirm";
          actions.push({
            componentId: c.id,
            label: confirmLbl || "Confirm",
            title: heading || confirmLbl || "OptionList",
            variant: "primary",
            ...(typeof c.tone === "string" ? { tone: c.tone } : {}),
            ...(c.confirm !== undefined ? { confirm: c.confirm } : {}),
            action: c.action,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        break;
      }
      case "Collapsible": {
        const lbl = resolveDynamicString(c.label, data, ctx).trim();
        if (lbl) lines.push(lbl);
        if (typeof c.child === "string") visit(c.child, ctx, depth + 1);
        if (Array.isArray(c.children)) {
          for (const cid of c.children) visit(cid, ctx, depth + 1);
        } else if (isPlainObject(c.children) && typeof c.children.path === "string") {
          const arr = getDataAtPointer(data, c.children.path, ctx.scopePath || "");
          if (Array.isArray(arr)) {
            const base = c.children.path.startsWith("/")
              ? c.children.path.replace(/\/$/, "")
              : `${(ctx.scopePath || "").replace(/\/$/, "")}/${c.children.path}`;
            arr.slice(0, 50).forEach((_, idx) => {
              visit(c.children.componentId, { scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1);
            });
          }
        }
        break;
      }
      case "Banner": {
        const hv = c.heroValue !== undefined ? resolveDynamicString(c.heroValue, data, ctx).trim() : "";
        const hs = c.heroSubtitle !== undefined ? resolveDynamicString(c.heroSubtitle, data, ctx).trim() : "";
        if (hv || hs) lines.push([hv, hs].filter(Boolean).join(" · "));
        const rawStats = resolveDynamicValue(c.stats, data, ctx);
        if (Array.isArray(rawStats) && rawStats.length) {
          const statParts = rawStats.slice(0, 3).map((st) => {
            if (!isPlainObject(st)) return "";
            const v = resolveDynamicString(st.value, data, ctx).trim();
            const l = resolveDynamicString(st.label, data, ctx).trim();
            return [v, l].filter(Boolean).join(" ");
          }).filter(Boolean);
          if (statParts.length) lines.push(statParts.join(" · "));
        }
        const rawSegs = resolveDynamicValue(c.segments, data, ctx);
        if (Array.isArray(rawSegs) && rawSegs.length) {
          const segLabels = rawSegs
            .map((s) => (isPlainObject(s) && s.label !== undefined ? resolveDynamicString(s.label, data, ctx).trim() : ""))
            .filter(Boolean)
            .slice(0, 6);
          if (segLabels.length) lines.push(segLabels.join(" · "));
        }
        break;
      }
      case "QuestionCard": {
        const rawQuestions = resolveDynamicValue(c.questions, data, ctx);
        const questions = Array.isArray(rawQuestions) ? rawQuestions.filter(isPlainObject).slice(0, 12) : [];
        const { status, answers, hasAnswers } = resolveQuestionCardState(surface, c, data, ctx);
        if (status === "dismissed") {
          lines.push("Dismissed");
          break;
        }
        if (status === "submitted") {
          const title = c.submittedTitle !== undefined ? resolveDynamicString(c.submittedTitle, data, ctx).trim() : "Answers sent";
          if (title) lines.push(title);
          if (hasAnswers) for (const q of questions) {
            const answer = answers[q.id];
            const option = Array.isArray(q.options) && q.options.find(o => o?.id === answer?.optionId);
            lines.push(`${resolveDynamicString(q.prompt, data, ctx)}: ${resolveDynamicString(option?.label, data, ctx) || answer?.customText?.trim() || "Skipped"}`);
          }
        } else if (questions.length > 0) {
          questions.forEach((q, idx) => {
            const prompt = q.prompt !== undefined ? resolveDynamicString(q.prompt, data, ctx).trim() : "";
            const optLabels = Array.isArray(q.options)
              ? q.options
                  .filter(isPlainObject)
                  .slice(0, 9)
                  .map((o) => resolveDynamicString(o.label, data, ctx).trim())
                  .filter(Boolean)
              : [];
            if (prompt) {
              const prefix = questions.length > 1 ? `${idx + 1}/${questions.length} ` : "";
              lines.push(optLabels.length ? `${prefix}${prompt} (${optLabels.join(", ")})` : `${prefix}${prompt}`);
            }
          });
        }
        if (c.submitAction && status !== "submitted") {
          actions.push({
            componentId: `${c.id}:submit`,
            label: c.submitLabel !== undefined ? resolveDynamicString(c.submitLabel, data, ctx).trim() : "Send",
            variant: "primary",
            action: c.submitAction,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        break;
      }
      case "Card":
        visit(c.child, ctx, depth + 1);
        break;
      case "Row":
      case "Column":
      case "List":
        if (Array.isArray(c.children)) {
          for (const cid of c.children) visit(cid, ctx, depth + 1);
        } else if (isPlainObject(c.children) && typeof c.children.path === "string") {
          const arr = getDataAtPointer(data, c.children.path, ctx.scopePath || "");
          if (Array.isArray(arr)) {
            const base = c.children.path.startsWith("/")
              ? c.children.path.replace(/\/$/, "")
              : `${(ctx.scopePath || "").replace(/\/$/, "")}/${c.children.path}`;
            arr.slice(0, 50).forEach((_, idx) => {
              visit(c.children.componentId, { scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1);
            });
          }
        }
        break;
      case "Tabs":
        if (Array.isArray(c.tabs)) {
          for (const tab of c.tabs) {
            const t = resolveDynamicString(tab.title, data, ctx).trim();
            if (t) lines.push(t);
            visit(tab.child, ctx, depth + 1);
          }
        }
        break;
      case "Modal":
        visit(c.trigger, ctx, depth + 1);
        visit(c.content, ctx, depth + 1);
        break;
      default: {
        // Generic fallback for unknown custom catalog components so they never crash and remain usable.
        const label =
          (c.title !== undefined ? resolveDynamicString(c.title, data, ctx).trim() : "") ||
          (c.label !== undefined ? resolveDynamicString(c.label, data, ctx).trim() : "") ||
          (c.text !== undefined ? resolveDynamicString(c.text, data, ctx).trim() : "") ||
          (c["@accessibility"]?.label ? resolveDynamicString(c["@accessibility"].label, data, ctx).trim() : "");
        if (label) lines.push(label);
        if (c.action) {
          actions.push({
            componentId: c.id,
            label: label || c.action?.event?.name || c.action?.functionCall?.["@call"] || c.component,
            variant: "default",
            action: c.action,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        if (typeof c.child === "string") visit(c.child, ctx, depth + 1);
        if (Array.isArray(c.children)) {
          for (const cid of c.children) if (typeof cid === "string") visit(cid, ctx, depth + 1);
        }
        break;
      }
    }
  };

  visit("root");
  const text = lines.slice(0, 20).join("\n");
  return { lines, actions, text };
}

/** Validates an incoming A2UI renderer-to-agent action payload from a client over the Link. */
export function validateA2uiActionPayload(payload) {
  if (!isPlainObject(payload)) throw new Error("A2UI action payload must be an object.");
  const surfaceId = typeof payload.surfaceId === "string" ? payload.surfaceId.trim() : "";
  const sourceComponentId = typeof payload.sourceComponentId === "string" ? payload.sourceComponentId.trim() : "";
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!surfaceId || surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) throw new Error("Invalid surfaceId.");
  if (!sourceComponentId || sourceComponentId.length > A2UI_LIMITS.maxComponentIdLength) throw new Error("Invalid sourceComponentId.");
  if (!name || name.length > 128) throw new Error("Invalid action name.");
  const actionId = typeof payload.actionId === "string" && payload.actionId.trim()
    ? payload.actionId.trim().slice(0, 128)
    : `${surfaceId}:${sourceComponentId}:${name}`;
  const userMessage = typeof payload.userMessage === "string" ? payload.userMessage.trim().slice(0, 1000) : undefined;
  const timestamp = typeof payload.timestamp === "string" && payload.timestamp.trim()
    ? payload.timestamp.trim().slice(0, 64)
    : new Date().toISOString();
  const context = payload.context !== undefined ? sanitizeJsonValue(payload.context) : {};
  if (!isPlainObject(context)) throw new Error("Action context must be a JSON object.");
  if (byteSize(context) > A2UI_LIMITS.maxActionContextBytes) {
    throw new Error(`Action context exceeds ${A2UI_LIMITS.maxActionContextBytes} bytes.`);
  }
  let dataModel;
  if (name === "plan_save" && surfaceId.startsWith("plan_") && sourceComponentId === "save") {
    // Documents travel only on the dedicated owner action, never in a surface's shared model.
    const markdown = payload.dataModel?.markdown;
    if (typeof markdown !== "string" || !markdown.trim() || new TextEncoder().encode(markdown).byteLength > PLAN_DOCUMENT_BYTES)
      throw new Error("The plan must contain text and fit in 128 KB.");
    dataModel = { markdown };
  } else if (payload.dataModel !== undefined) {
    if (!isPlainObject(payload.dataModel)) throw new Error("Action dataModel must be a JSON object.");
    dataModel = sanitizeJsonValue(payload.dataModel);
    if (byteSize(dataModel) > A2UI_LIMITS.maxDataModelBytes) {
      throw new Error(`Action dataModel exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
    }
  }
  return {
    version: A2UI_VERSION,
    surfaceId,
    sourceComponentId,
    name,
    actionId,
    ...(userMessage ? { userMessage } : {}),
    timestamp,
    context,
    ...(dataModel !== undefined ? { dataModel } : {}),
    isBuiltin: BUILTIN_ACTION_NAMES.has(name.toLowerCase()),
  };
}

/** Validates an incoming `chat.a2uiFunction` Link RPC payload (`callAgentFunction` or `rendererFunctionResponse`). */
export function validateA2uiFunctionRpcPayload(payload) {
  if (!isPlainObject(payload)) throw new Error("A2UI function payload must be an object.");
  const kind = payload.kind;
  if (kind === "callAgentFunction") {
    const surfaceId = typeof payload.surfaceId === "string" ? payload.surfaceId.trim() : "";
    const functionCallId = typeof payload.functionCallId === "string" ? payload.functionCallId.trim() : "";
    if (!surfaceId || surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) throw new Error("Invalid surfaceId.");
    if (!functionCallId || functionCallId.length > 128) throw new Error("Invalid functionCallId.");
    validateFunctionCall(payload.callFunction, "callAgentFunction.callFunction");
    const timeoutMs = typeof payload.timeoutMs === "number" && Number.isFinite(payload.timeoutMs)
      ? Math.max(50, Math.min(A2UI_LIMITS.maxFunctionTimeoutMs, Math.floor(payload.timeoutMs)))
      : A2UI_LIMITS.defaultFunctionTimeoutMs;
    let dataModel;
    if (payload.dataModel !== undefined) {
      if (!isPlainObject(payload.dataModel)) throw new Error("dataModel must be a JSON object.");
      dataModel = sanitizeJsonValue(payload.dataModel);
      if (byteSize(dataModel) > A2UI_LIMITS.maxDataModelBytes) {
        throw new Error(`dataModel exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
      }
    }
    return {
      kind: "callAgentFunction",
      version: A2UI_VERSION,
      surfaceId,
      functionCallId,
      callFunction: sanitizeJsonValue(payload.callFunction),
      timeoutMs,
      ...(dataModel !== undefined ? { dataModel } : {}),
    };
  }
  if (kind === "rendererFunctionResponse") {
    const surfaceId = typeof payload.surfaceId === "string" && payload.surfaceId.trim() ? payload.surfaceId.trim() : undefined;
    const response = validateFunctionResponseBody(payload.response ?? payload, "rendererFunctionResponse");
    return {
      kind: "rendererFunctionResponse",
      version: A2UI_VERSION,
      ...(surfaceId ? { surfaceId } : {}),
      response,
    };
  }
  throw new Error('A2UI function RPC kind must be "callAgentFunction" or "rendererFunctionResponse".');
}

const MAX_DATA_PATCHES = 50;

function validateSingleDataPatch(raw, label) {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!path || !path.startsWith("/") || path.length > 512) {
    throw new Error(`${label}.path must be a non-empty JSON Pointer starting with "/".`);
  }
  const tokens = splitPointer(path);
  if (tokens.length === 0) throw new Error(`${label}.path must target a data model property.`);
  for (const token of tokens) {
    if (FORBIDDEN_KEYS.has(token)) throw new Error(`Forbidden path segment "${token}".`);
  }
  if (!Object.hasOwn(raw, "value") || raw.value === undefined) {
    throw new Error(`${label}.value is required (use null to delete).`);
  }
  const value = sanitizeJsonValue(raw.value);
  return { path, value };
}

/**
 * Validates an incoming zero-LLM `chat.a2uiPatchData` Link RPC payload.
 * Accepts either `{ surfaceId, path, value }` or `{ surfaceId, patches: [{ path, value }, ...] }`.
 */
export function validateA2uiPatchDataPayload(payload) {
  if (!isPlainObject(payload)) throw new Error("A2UI data patch payload must be an object.");
  const surfaceId = typeof payload.surfaceId === "string" ? payload.surfaceId.trim() : "";
  if (!surfaceId || surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) throw new Error("Invalid surfaceId.");
  let patches;
  if (payload.patches !== undefined) {
    if (!Array.isArray(payload.patches) || payload.patches.length === 0 || payload.patches.length > MAX_DATA_PATCHES) {
      throw new Error(`patches must be a non-empty array of up to ${MAX_DATA_PATCHES} entries.`);
    }
    patches = payload.patches.map((entry, idx) => validateSingleDataPatch(entry, `patches[${idx}]`));
  } else {
    patches = [validateSingleDataPatch(payload, "patch")];
  }
  if (byteSize(patches) > A2UI_LIMITS.maxDataModelBytes) {
    throw new Error(`A2UI data patch exceeds ${A2UI_LIMITS.maxDataModelBytes} bytes.`);
  }
  return {
    version: A2UI_VERSION,
    surfaceId,
    patches,
    ...(patches.length === 1 ? { path: patches[0].path, value: patches[0].value } : {}),
  };
}

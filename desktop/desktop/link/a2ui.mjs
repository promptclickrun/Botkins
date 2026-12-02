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

export const A2UI_VERSION = "1.0";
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
  "DailyBrief",
]);

export const A2UI_DAILY_BRIEF_WEATHER_TONES = new Set([
  "dawn",
  "day",
  "dusk",
  "night",
  "clear",
  "cloudy",
  "rain",
]);

export const A2UI_DAILY_BRIEF_EVENT_KINDS = new Set([
  "event",
  "in_person",
  "focus",
  "break",
  "free",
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
      ...(Array.isArray(inlineCatalogs) && inlineCatalogs.length ? { inlineCatalogs } : {}),
    },
  };
}

const BUILTIN_ACTION_NAMES = new Set(["dispatch", "dismiss"]);
const UAX31_IDENT_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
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
 * Parses a Botkins space deep link (`botkins://space/<id>?panel=<key>`).
 * Returns `{ space, panel? }` when valid, or `null` otherwise.
 */
export function parseSpaceDeepLink(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || /[\u0000-\u001f]/.test(s)) return null;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return null;
  }
  if (parsed.protocol !== "botkins:") return null;
  if (parsed.hostname.toLowerCase() !== "space") return null;
  const trimmedPath = parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (!trimmedPath || trimmedPath.includes("/")) return null;
  let space;
  try {
    space = decodeURIComponent(trimmedPath).trim();
  } catch {
    return null;
  }
  if (!space) return null;
  const panelRaw = parsed.searchParams.get("panel");
  const panel = typeof panelRaw === "string" && panelRaw.trim() ? panelRaw.trim() : undefined;
  return panel ? { space, panel } : { space };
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

/**
 * Checks that a URL is safe for external openLink or image display.
 * When `allowDeepLink` is true (e.g. `openUrl`), valid `botkins://space/<id>?panel=<key>` deep links are allowed.
 * For Video/AudioPlayer inline playback, use `isSafeA2uiMediaUrl`.
 */
export function isSafeA2uiUrl(raw, { allowDataImage = false, allowDeepLink = false } = {}) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 4096 || /[\u0000-\u001f]/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (allowDeepLink && parseSpaceDeepLink(s) !== null) return true;
  if (allowDataImage && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)) return true;
  return false;
}

/**
 * Checks whether a Video/AudioPlayer URL is safe for inline playback:
 * only `https://` or a Botkins-served media URL (`botkins-media://`, `/media/`, `/artifacts/`, or
 * localhost loopback served by Botkins). Explicitly rejects `data:` (including `data:video/*` and `data:audio/*`),
 * `file:`, `javascript:`, and arbitrary unencrypted `http:` URLs.
 */
export function isSafeA2uiMediaUrl(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 4096 || /[\u0000-\u001f]/.test(s)) return false;
  if (/^data:/i.test(s) || /^javascript:/i.test(s) || /^file:/i.test(s)) return false;
  if (/^https:\/\//i.test(s)) return true;
  if (/^botkins-media:\/\//i.test(s)) return true;
  if (/^\/(?:media|artifacts|api\/media)\//i.test(s) && !s.includes("..")) return true;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/(?:media|artifacts|api\/media|files)\//i.test(s) && !s.includes("..")) return true;
  return false;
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
    throw new Error(`${where} must be a ${kind}, {"@path": "..."}, or {"@call": "..."}.`);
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
  throw new Error(`${where} must be a ${kind}, {"@path": "..."}, or {"@call": "..."}.`);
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
  DailyBrief: new Set([
    ...COMMON_PROPS,
    "eyebrow",
    "locationWeather",
    "title",
    "lead",
    "date",
    "timezone",
    "weather",
    "stats",
    "showHorizonBar",
    "allDay",
    "events",
    "hideQuietByDefault",
    "selectedConflictsPath",
    "notes",
    "notesStatePath",
    "actions",
  ]),
};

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

function validateBotkinsComponent(comp, where) {
  const type = comp.component;
  const allowed = BOTKINS_COMPONENT_ALLOWED_PROPS[type];
  for (const key of Object.keys(comp)) {
    if (!allowed.has(key)) throw new Error(`${where} (${type}) has unknown property "${key}".`);
  }
  if (type !== "HeroArtifact" && comp.tone !== undefined && !TONE_VALUES.has(comp.tone)) {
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
    case "DailyBrief":
      if (comp.eyebrow !== undefined) validateDynamic(comp.eyebrow, "string", `${where}.eyebrow`);
      if (comp.locationWeather !== undefined) validateDynamic(comp.locationWeather, "string", `${where}.locationWeather`);
      if (comp.title === undefined) throw new Error(`${where} (DailyBrief) requires "title".`);
      validateDynamic(comp.title, "string", `${where}.title`);
      if (comp.lead !== undefined) validateDynamic(comp.lead, "string", `${where}.lead`);
      if (comp.date !== undefined) validateDynamic(comp.date, "string", `${where}.date`);
      if (comp.timezone !== undefined) validateDynamic(comp.timezone, "string", `${where}.timezone`);
      if (comp.weather !== undefined) {
        if (isPlainObject(comp.weather) && ("@path" in comp.weather || "@call" in comp.weather)) {
          validateDynamic(comp.weather, "any", `${where}.weather`);
        } else if (isPlainObject(comp.weather)) {
          for (const k of Object.keys(comp.weather)) {
            if (!["temp", "condition", "detail", "tone"].includes(k)) {
              throw new Error(`${where}.weather has unknown property "${k}".`);
            }
          }
          if (comp.weather.temp === undefined) throw new Error(`${where}.weather requires "temp".`);
          validateDynamic(comp.weather.temp, "string", `${where}.weather.temp`);
          if (comp.weather.condition === undefined) throw new Error(`${where}.weather requires "condition".`);
          validateDynamic(comp.weather.condition, "string", `${where}.weather.condition`);
          if (comp.weather.detail !== undefined) validateDynamic(comp.weather.detail, "string", `${where}.weather.detail`);
          if (comp.weather.tone !== undefined && !A2UI_DAILY_BRIEF_WEATHER_TONES.has(comp.weather.tone)) {
            throw new Error(
              `${where}.weather invalid tone "${comp.weather.tone}". Expected one of: ${[...A2UI_DAILY_BRIEF_WEATHER_TONES].join(", ")}.`,
            );
          }
        } else {
          throw new Error(`${where}.weather must be an object or {"@path": "..."}.`);
        }
      }
      if (comp.stats !== undefined) validateDynamic(comp.stats, "array", `${where}.stats`);
      if (comp.showHorizonBar !== undefined) validateDynamic(comp.showHorizonBar, "boolean", `${where}.showHorizonBar`);
      if (comp.allDay !== undefined) validateDynamic(comp.allDay, "array", `${where}.allDay`);
      if (comp.events === undefined) throw new Error(`${where} (DailyBrief) requires "events".`);
      if (isPlainObject(comp.events) && ("@path" in comp.events || "@call" in comp.events)) {
        validateDynamic(comp.events, "array", `${where}.events`);
      } else if (Array.isArray(comp.events)) {
        if (comp.events.length > 80) throw new Error(`${where}.events allows at most 80 items.`);
        const eventKeys = new Set([
          "id",
          "start",
          "end",
          "duration",
          "title",
          "meta",
          "calendar",
          "kind",
          "anchorLabel",
          "conflictGroup",
          "location",
          "phone",
          "url",
          "notes",
        ]);
        comp.events.forEach((ev, ei) => {
          const ew = `${where}.events[${ei}]`;
          if (!isPlainObject(ev)) throw new Error(`${ew} must be an object.`);
          for (const k of Object.keys(ev)) {
            if (!eventKeys.has(k)) throw new Error(`${ew} has unknown property "${k}".`);
          }
          if (typeof ev.id !== "string" || !ev.id.trim()) throw new Error(`${ew}.id must be a non-empty string.`);
          if (ev.start === undefined) throw new Error(`${ew} requires "start".`);
          validateDynamic(ev.start, "string", `${ew}.start`);
          if (ev.title === undefined) throw new Error(`${ew} requires "title".`);
          validateDynamic(ev.title, "string", `${ew}.title`);
          for (const k of ["end", "duration", "meta", "calendar", "anchorLabel", "conflictGroup", "location", "phone", "url", "notes"]) {
            if (ev[k] !== undefined) validateDynamic(ev[k], "string", `${ew}.${k}`);
          }
          if (ev.kind !== undefined && !A2UI_DAILY_BRIEF_EVENT_KINDS.has(ev.kind)) {
            throw new Error(
              `${ew} invalid kind "${ev.kind}". Expected one of: ${[...A2UI_DAILY_BRIEF_EVENT_KINDS].join(", ")}.`,
            );
          }
        });
      } else {
        throw new Error(`${where}.events must be an array or {"@path": "..."}.`);
      }
      if (comp.hideQuietByDefault !== undefined) validateDynamic(comp.hideQuietByDefault, "boolean", `${where}.hideQuietByDefault`);
      if (
        comp.selectedConflictsPath !== undefined &&
        (typeof comp.selectedConflictsPath !== "string" || !comp.selectedConflictsPath.startsWith("/"))
      ) {
        throw new Error(`${where} (DailyBrief) selectedConflictsPath must be a JSON Pointer starting with "/".`);
      }
      if (comp.notes !== undefined) validateDynamic(comp.notes, "array", `${where}.notes`);
      if (
        comp.notesStatePath !== undefined &&
        (typeof comp.notesStatePath !== "string" || !comp.notesStatePath.startsWith("/"))
      ) {
        throw new Error(`${where} (DailyBrief) notesStatePath must be a JSON Pointer starting with "/".`);
      }
      if (comp.actions !== undefined) {
        if (!Array.isArray(comp.actions) || comp.actions.length > 8) {
          throw new Error(`${where} (DailyBrief) actions must be an array of up to 8 items.`);
        }
        comp.actions.forEach((act, ai) => {
          const aw = `${where}.actions[${ai}]`;
          if (!isPlainObject(act)) throw new Error(`${aw} must be an object.`);
          for (const k of Object.keys(act)) {
            if (!["id", "label", "labelTemplate", "variant", "confirm", "action"].includes(k)) {
              throw new Error(`${aw} has unknown property "${k}".`);
            }
          }
          if (typeof act.id !== "string" || !act.id.trim()) {
            throw new Error(`${aw}.id must be a non-empty string.`);
          }
          if (act.label === undefined && act.labelTemplate === undefined) {
            throw new Error(`${aw} requires "label" or "labelTemplate".`);
          }
          if (act.label !== undefined) validateDynamic(act.label, "string", `${aw}.label`);
          if (act.labelTemplate !== undefined) validateDynamic(act.labelTemplate, "string", `${aw}.labelTemplate`);
          if (act.variant !== undefined && act.variant !== "primary" && act.variant !== "secondary") {
            throw new Error(`${aw} invalid variant "${act.variant}".`);
          }
          if (act.confirm !== undefined) validateActionConfirm(act.confirm, aw);
          if (act.action === undefined) throw new Error(`${aw} requires "action".`);
          validateAction(act.action, `${aw}.action`);
        });
      }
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
  if (typeof comp.id !== "string" || !comp.id.trim() || comp.id.length > A2UI_LIMITS.maxComponentIdLength) {
    throw new Error(`${where}.id must be a non-empty string (max ${A2UI_LIMITS.maxComponentIdLength} chars).`);
  }
  if (typeof comp.component !== "string" || !comp.component.trim()) {
    throw new Error(`${where}.component must be a non-empty string.`);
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
    const allowed = BASIC_COMPONENT_ALLOWED_PROPS[type];
    for (const key of Object.keys(comp)) {
      if (!allowed.has(key)) throw new Error(`${where} (${type}) has unknown property "${key}".`);
    }
    if (CHECKABLE_COMPONENTS.has(type)) validateChecks(comp["@checks"], where);

    switch (type) {
      case "Text":
        if (comp.text === undefined) throw new Error(`${where} (Text) requires "text".`);
        validateDynamic(comp.text, "string", `${where}.text`);
        if (comp.variant !== undefined && !["caption", "body", "h1", "h2", "h3", "h4", "h5"].includes(comp.variant)) {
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

    return comp;
  }

  // Inline / registered custom catalog validation
  if (catalog && !catalog.builtin && catalog.components && Object.hasOwn(catalog.components, type)) {
    validateCustomCatalogComponent(comp, catalog.components[type], where);
    return comp;
  }

  // Unknown catalog or unknown component
  if (!allowUnknownComponents) {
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

/** Validates a single A2UI v1.0 agent-to-renderer envelope message. */
export function validateA2uiMessage(raw, options = {}) {
  if (!isPlainObject(raw)) throw new Error("Each A2UI message must be a JSON object.");
  if (raw.version !== A2UI_VERSION) {
    throw new Error(`Unsupported A2UI version "${raw.version ?? ""}". Expected "1.0".`);
  }
  const keys = Object.keys(raw).filter((k) => k !== "version");
  if (keys.length !== 1 || !ENVELOPE_KINDS.includes(keys[0])) {
    throw new Error(`A2UI message must contain "version": "1.0" and exactly one of: ${ENVELOPE_KINDS.join(", ")}.`);
  }
  const kind = keys[0];
  const body = raw[kind];
  if (!isPlainObject(body)) throw new Error(`A2UI ${kind} payload must be an object.`);

  const registry = options.registry || buildCatalogRegistry(options.inlineCatalogs || options.extraCatalogs || []);

  if (kind === "createSurface") {
    if ("theme" in body) {
      throw new Error('A2UI v1.0 createSurface must not include "theme" (Botkins styles surfaces with its own theme tokens).');
    }
    const allowed = new Set(["surfaceId", "catalogId", "sendDataModel", "components", "dataModel", "metadata"]);
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`A2UI createSurface has unknown property "${k}".`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim() || body.surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) {
      throw new Error(`createSurface.surfaceId must be a non-empty string (max ${A2UI_LIMITS.maxSurfaceIdLength} chars).`);
    }
    if (body.catalogId !== undefined && typeof body.catalogId !== "string") {
      throw new Error("createSurface.catalogId must be a string.");
    }
    if (body.sendDataModel !== undefined && typeof body.sendDataModel !== "boolean") {
      throw new Error("createSurface.sendDataModel must be a boolean.");
    }
    if (body.metadata !== undefined) {
      if (!isPlainObject(body.metadata)) throw new Error("createSurface.metadata must be an object.");
      for (const k of Object.keys(body.metadata)) {
        if (k !== "extensions") throw new Error(`createSurface.metadata has unknown property "${k}".`);
      }
      validateExtensions(body.metadata.extensions, "createSurface.metadata");
    }
    const surfaceCatalogId = body.catalogId || A2UI_BASIC_CATALOG_ID;
    const compOpts = { ...options, surfaceCatalogId, registry };
    let components;
    if (body.components !== undefined) {
      if (!Array.isArray(body.components) || !body.components.length) {
        throw new Error("createSurface.components must be a non-empty array when provided.");
      }
      if (body.components.length > A2UI_LIMITS.maxComponents) {
        throw new Error(`createSurface.components exceeds maximum of ${A2UI_LIMITS.maxComponents}.`);
      }
      components = body.components.map((c, i) => validateA2uiComponent(c, i, compOpts));
    }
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
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`A2UI updateComponents has unknown property "${k}".`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim() || body.surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) {
      throw new Error("updateComponents.surfaceId must be a non-empty string.");
    }
    if (!Array.isArray(body.components) || !body.components.length) {
      throw new Error("updateComponents.components must be a non-empty array.");
    }
    if (body.components.length > A2UI_LIMITS.maxComponents) {
      throw new Error(`updateComponents.components exceeds maximum of ${A2UI_LIMITS.maxComponents}.`);
    }
    const surfaceCatalogId = options.surfaceCatalogById?.get(body.surfaceId.trim()) || options.surfaceCatalogId || A2UI_BASIC_CATALOG_ID;
    const components = body.components.map((c, i) => validateA2uiComponent(c, i, { ...options, surfaceCatalogId, registry }));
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
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error(`A2UI updateDataModel has unknown property "${k}".`);
    }
    if (typeof body.surfaceId !== "string" || !body.surfaceId.trim() || body.surfaceId.length > A2UI_LIMITS.maxSurfaceIdLength) {
      throw new Error("updateDataModel.surfaceId must be a non-empty string.");
    }
    if (body.path !== undefined && typeof body.path !== "string") {
      throw new Error("updateDataModel.path must be a string.");
    }
    if (!Object.hasOwn(body, "value")) {
      throw new Error('updateDataModel requires "value" (set null to delete).');
    }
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
  const out = [];
  for (const m of messages) {
    if (isPlainObject(m?.createSurface) && typeof m.createSurface.surfaceId === "string" && m.createSurface.surfaceId.trim()) {
      surfaceCatalogById.set(m.createSurface.surfaceId.trim(), m.createSurface.catalogId || A2UI_BASIC_CATALOG_ID);
    }
    out.push(validateA2uiMessage(m, { ...options, registry, surfaceCatalogById }));
  }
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

function parseDailyBriefDurationMinutes(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  let total = 0;
  let matched = false;
  const hrMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
  if (hrMatch) {
    total += Math.round(Number(hrMatch[1]) * 60);
    matched = true;
  }
  const minMatch = s.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
  if (minMatch) {
    total += Number(minMatch[1]);
    matched = true;
  }
  return matched && total > 0 && Number.isFinite(total) ? total : null;
}

function formatDailyBriefMinutes(mins) {
  const clamped = ((Math.round(mins) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function formatDailyBriefAxisTick(mins) {
  const clamped = Math.max(0, Math.min(1440, Math.round(mins)));
  const h24 = Math.floor(clamped / 60) % 24;
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 || 12;
  return `${h12} ${suffix}`;
}

function formatDailyBriefDuration(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return "";
  const rounded = Math.round(mins);
  if (rounded < 60) return `${rounded}m`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function parseDailyBriefTime(raw, timezone) {
  if (typeof raw !== "string") return { minutes: null, displayTime: "" };
  const trimmed = raw.trim();
  if (!trimmed) return { minutes: null, displayTime: "" };

  const isoMatch = trimmed.match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (isoMatch) {
    const hasOffset = Boolean(isoMatch[3]);
    if (hasOffset && timezone) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        try {
          const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: timezone,
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }).formatToParts(parsed);
          const hh = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
          const mm = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
          if (Number.isInteger(hh) && Number.isInteger(mm)) {
            const minutes = (hh % 24) * 60 + mm;
            return { minutes, displayTime: formatDailyBriefMinutes(minutes) };
          }
        } catch {
          // Fall through to wall-clock extraction when timezone is invalid.
        }
      }
    }
    const hh = Number(isoMatch[1]);
    const mm = Number(isoMatch[2]);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      const minutes = hh * 60 + mm;
      return { minutes, displayTime: formatDailyBriefMinutes(minutes) };
    }
  }

  const m24 = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m24) {
    const hh = Number(m24[1]);
    const mm = Number(m24[2]);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      const minutes = hh * 60 + mm;
      return { minutes, displayTime: formatDailyBriefMinutes(minutes) };
    }
  }

  const m12 = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m12) {
    let hh = Number(m12[1]);
    const mm = m12[2] !== undefined ? Number(m12[2]) : 0;
    const ap = m12[3].toLowerCase();
    if (hh >= 1 && hh <= 12 && mm >= 0 && mm <= 59) {
      if (ap === "am" && hh === 12) hh = 0;
      else if (ap === "pm" && hh !== 12) hh += 12;
      const minutes = hh * 60 + mm;
      return { minutes, displayTime: formatDailyBriefMinutes(minutes) };
    }
  }

  return { minutes: null, displayTime: trimmed };
}

/**
 * Returns current minutes since midnight in `timezone` if `dateStr` (`YYYY-MM-DD`) matches today,
 * otherwise `null`. Safe to call on both Desktop and Mobile clients.
 */
export function getDailyBriefNowMinutes(dateStr, timezone, now = new Date()) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) return null;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  const target = dateStr.trim();
  try {
    const opts = {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(typeof timezone === "string" && timezone.trim() ? { timeZone: timezone.trim() } : {}),
    };
    const parts = new Intl.DateTimeFormat("en-CA", opts).formatToParts(now);
    const yyyy = parts.find((p) => p.type === "year")?.value;
    const mo = parts.find((p) => p.type === "month")?.value;
    const dd = parts.find((p) => p.type === "day")?.value;
    const hh = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
    const mm = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
    if (!yyyy || !mo || !dd || !Number.isInteger(hh) || !Number.isInteger(mm)) return null;
    if (`${yyyy}-${mo}-${dd}` !== target) return null;
    return (hh % 24) * 60 + mm;
  } catch {
    const y = now.getFullYear();
    const mo = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    if (`${y}-${mo}-${dd}` !== target) return null;
    return now.getHours() * 60 + now.getMinutes();
  }
}

/**
 * Pure resolver for the Botkins `DailyBrief` primitive: normalizes fields, clusters overlapping
 * non-quiet events, computes live clash counts, builds Day Horizon density segments and axis ticks,
 * folds quiet blocks, and prepares checkable footer notes and actions.
 */
export function resolveDailyBrief(comp, dataModel, ctx = {}, options = {}) {
  const eyebrow =
    comp.eyebrow !== undefined ? resolveDynamicString(comp.eyebrow, dataModel, ctx).trim() || "Daily Brief" : "Daily Brief";
  const locationWeather =
    comp.locationWeather !== undefined ? resolveDynamicString(comp.locationWeather, dataModel, ctx).trim() : "";
  const title = resolveDynamicString(comp.title, dataModel, ctx).trim();
  const lead = comp.lead !== undefined ? resolveDynamicString(comp.lead, dataModel, ctx).trim() : "";
  const date = comp.date !== undefined ? resolveDynamicString(comp.date, dataModel, ctx).trim() : "";
  const timezone = comp.timezone !== undefined ? resolveDynamicString(comp.timezone, dataModel, ctx).trim() : "";
  const hideQuietByDefault =
    comp.hideQuietByDefault !== undefined ? resolveDynamicBoolean(comp.hideQuietByDefault, dataModel, ctx) : true;

  const nowMinutes =
    options.nowMinutes !== undefined
      ? options.nowMinutes
      : getDailyBriefNowMinutes(date, timezone, options.now instanceof Date ? options.now : new Date());
  const nowLabel = nowMinutes !== null ? formatDailyBriefMinutes(nowMinutes) : "";

  const rawWeather = comp.weather !== undefined ? resolveDynamicValue(comp.weather, dataModel, ctx) : undefined;
  let weather = null;
  if (isPlainObject(rawWeather)) {
    const temp = rawWeather.temp !== undefined ? resolveDynamicString(rawWeather.temp, dataModel, ctx).trim() : "";
    const condition = rawWeather.condition !== undefined ? resolveDynamicString(rawWeather.condition, dataModel, ctx).trim() : "";
    const detail = rawWeather.detail !== undefined ? resolveDynamicString(rawWeather.detail, dataModel, ctx).trim() : "";
    const rawTone = rawWeather.tone !== undefined ? resolveDynamicString(rawWeather.tone, dataModel, ctx).trim() : "";
    const tone = A2UI_DAILY_BRIEF_WEATHER_TONES.has(rawTone) ? rawTone : "day";
    if (temp || condition) {
      weather = { temp, condition, detail, tone };
    }
  }

  const rawAllDay = comp.allDay !== undefined ? resolveDynamicValue(comp.allDay, dataModel, ctx) : [];
  const allDay = Array.isArray(rawAllDay)
    ? rawAllDay
        .filter(isPlainObject)
        .slice(0, 12)
        .map((item, idx) => ({
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `allday-${idx}`,
          title: resolveDynamicString(item.title, dataModel, ctx).trim(),
          tone:
            typeof item.tone === "string" && TONE_VALUES.has(item.tone)
              ? item.tone
              : "neutral",
        }))
        .filter((item) => item.title)
    : [];

  const selectedConflictsPath =
    typeof comp.selectedConflictsPath === "string" && comp.selectedConflictsPath.startsWith("/")
      ? comp.selectedConflictsPath
      : "";
  const rawSelectedMap = selectedConflictsPath
    ? getDataAtPointer(dataModel, selectedConflictsPath, ctx.scopePath || "")
    : null;
  const selectedMap = isPlainObject(rawSelectedMap) ? rawSelectedMap : {};

  const rawEvents = resolveDynamicValue(comp.events, dataModel, ctx);
  const normalizedEvents = Array.isArray(rawEvents)
    ? rawEvents
        .filter(isPlainObject)
        .slice(0, 80)
        .map((ev, idx) => {
          const id = typeof ev.id === "string" && ev.id.trim() ? ev.id.trim() : `event-${idx}`;
          const startRaw = resolveDynamicString(ev.start, dataModel, ctx).trim();
          const endRaw = ev.end !== undefined ? resolveDynamicString(ev.end, dataModel, ctx).trim() : "";
          const durationRaw = ev.duration !== undefined ? resolveDynamicString(ev.duration, dataModel, ctx).trim() : "";
          const startParsed = parseDailyBriefTime(startRaw, timezone);
          const endParsed = endRaw ? parseDailyBriefTime(endRaw, timezone) : { minutes: null, displayTime: "" };
          let endMin = endParsed.minutes;
          if (endMin !== null && startParsed.minutes !== null && endMin <= startParsed.minutes) {
            endMin = null;
          }
          if (endMin === null && startParsed.minutes !== null) {
            const durMin = parseDailyBriefDurationMinutes(durationRaw);
            if (durMin !== null) endMin = Math.min(1440, startParsed.minutes + durMin);
          }
          const displayDuration =
            durationRaw ||
            (startParsed.minutes !== null && endMin !== null && endMin > startParsed.minutes
              ? formatDailyBriefDuration(endMin - startParsed.minutes)
              : "");
          const rawKind = ev.kind !== undefined ? resolveDynamicString(ev.kind, dataModel, ctx).trim() : "";
          const kind = A2UI_DAILY_BRIEF_EVENT_KINDS.has(rawKind) ? rawKind : "event";
          const isQuiet = kind === "focus" || kind === "break" || kind === "free";
          const anchorLabel = ev.anchorLabel !== undefined ? resolveDynamicString(ev.anchorLabel, dataModel, ctx).trim() : "";
          const explicitGroup = ev.conflictGroup !== undefined ? resolveDynamicString(ev.conflictGroup, dataModel, ctx).trim() : "";
          const location = ev.location !== undefined ? resolveDynamicString(ev.location, dataModel, ctx).trim() : "";
          const phone = ev.phone !== undefined ? resolveDynamicString(ev.phone, dataModel, ctx).trim() : "";
          const url = ev.url !== undefined ? resolveDynamicString(ev.url, dataModel, ctx).trim() : "";
          const safeUrl = url && isSafeA2uiUrl(url) ? url : "";
          const notes = ev.notes !== undefined ? resolveDynamicString(ev.notes, dataModel, ctx).trim() : "";
          const meta = ev.meta !== undefined ? resolveDynamicString(ev.meta, dataModel, ctx).trim() : "";
          const calendar = ev.calendar !== undefined ? resolveDynamicString(ev.calendar, dataModel, ctx).trim() : "";
          const evTitle = resolveDynamicString(ev.title, dataModel, ctx).trim();
          const isPast =
            nowMinutes !== null
              ? endMin !== null
                ? endMin <= nowMinutes
                : startParsed.minutes !== null
                  ? startParsed.minutes < nowMinutes
                  : false
              : false;
          const isCurrent =
            nowMinutes !== null &&
            startParsed.minutes !== null &&
            endMin !== null &&
            startParsed.minutes <= nowMinutes &&
            nowMinutes < endMin;

          return {
            id,
            index: idx,
            start: startRaw,
            end: endRaw,
            startMin: startParsed.minutes,
            endMin,
            displayTime: startParsed.displayTime || startRaw,
            displayDuration,
            title: evTitle,
            meta,
            calendar,
            kind,
            isQuiet,
            anchorLabel,
            conflictGroup: explicitGroup,
            location,
            phone,
            url,
            safeUrl,
            notes,
            hasDetails: Boolean(location || phone || safeUrl || notes),
            isPast,
            isCurrent,
            isSelected: false,
            isSkipped: false,
          };
        })
        .filter((ev) => ev.title)
    : [];

  const sortedEvents = [...normalizedEvents].sort((a, b) => {
    if (a.startMin !== null && b.startMin !== null && a.startMin !== b.startMin) {
      return a.startMin - b.startMin;
    }
    return a.index - b.index;
  });

  const autoGroupByEventId = new Map();
  const ungroupedNonQuiet = sortedEvents.filter((ev) => !ev.isQuiet && !ev.conflictGroup && ev.startMin !== null);
  let run = [];
  let runMaxEnd = null;
  const flushRun = () => {
    if (run.length >= 2) {
      const groupId = `clash:${run[0].id}`;
      for (const item of run) autoGroupByEventId.set(item.id, groupId);
    }
    run = [];
    runMaxEnd = null;
  };
  for (const ev of ungroupedNonQuiet) {
    if (run.length === 0) {
      run = [ev];
      runMaxEnd = ev.endMin;
      continue;
    }
    const overlapsRun =
      (runMaxEnd !== null && ev.startMin < runMaxEnd) ||
      ev.startMin === run[0].startMin;
    if (overlapsRun) {
      run.push(ev);
      if (ev.endMin !== null) {
        runMaxEnd = runMaxEnd === null ? ev.endMin : Math.max(runMaxEnd, ev.endMin);
      }
    } else {
      flushRun();
      run = [ev];
      runMaxEnd = ev.endMin;
    }
  }
  flushRun();

  const explicitGroupBuckets = new Map();
  for (const ev of sortedEvents) {
    const groupKey = ev.conflictGroup || autoGroupByEventId.get(ev.id) || "";
    if (groupKey && !ev.isQuiet) {
      ev.conflictGroup = groupKey;
      if (!explicitGroupBuckets.has(groupKey)) explicitGroupBuckets.set(groupKey, []);
      explicitGroupBuckets.get(groupKey).push(ev);
    }
  }

  const emittedGroups = new Set();
  const groups = [];
  let totalClashes = 0;
  let openClashes = 0;
  let settledClashes = 0;

  for (const ev of sortedEvents) {
    if (ev.conflictGroup && !ev.isQuiet) {
      const bucket = explicitGroupBuckets.get(ev.conflictGroup) || [ev];
      if (emittedGroups.has(ev.conflictGroup)) continue;
      emittedGroups.add(ev.conflictGroup);
      if (bucket.length >= 2) {
        totalClashes += 1;
        const chosenRaw = selectedMap[ev.conflictGroup];
        const chosenId =
          typeof chosenRaw === "string" && bucket.some((item) => item.id === chosenRaw)
            ? chosenRaw
            : null;
        const settled = Boolean(chosenId);
        if (settled) settledClashes += 1;
        else openClashes += 1;

        for (const item of bucket) {
          item.isSelected = Boolean(chosenId && item.id === chosenId);
          item.isSkipped = Boolean(chosenId && item.id !== chosenId);
        }

        const first = bucket[0];
        const startMins = bucket.map((b) => b.startMin).filter((n) => n !== null);
        const endMins = bucket.map((b) => b.endMin).filter((n) => n !== null);
        groups.push({
          key: ev.conflictGroup,
          anchorTime: first.anchorLabel || first.displayTime,
          anchorDuration: "",
          startMin: startMins.length ? Math.min(...startMins) : null,
          endMin: endMins.length ? Math.max(...endMins) : null,
          conflictGroup: ev.conflictGroup,
          isClash: true,
          isQuietOnly: false,
          selectedEventId: chosenId,
          settled,
          clashCaption: settled
            ? "Settled"
            : `${bucket.length} overlapping events · Choose one`,
          events: bucket,
        });
        continue;
      }
    }

    groups.push({
      key: ev.id,
      anchorTime: ev.anchorLabel || ev.displayTime,
      anchorDuration: ev.displayDuration,
      startMin: ev.startMin,
      endMin: ev.endMin,
      conflictGroup: null,
      isClash: false,
      isQuietOnly: ev.isQuiet,
      selectedEventId: null,
      settled: false,
      clashCaption: "",
      events: [ev],
    });
  }

  const quietEvents = sortedEvents.filter((ev) => ev.isQuiet);
  const quietCount = quietEvents.length;
  const nonQuietCount = sortedEvents.length - quietCount;
  const quietToggleLabel =
    quietCount > 0
      ? `+ ${quietCount} focus, study & break ${quietCount === 1 ? "block" : "blocks"}`
      : "";

  const rawStats = comp.stats !== undefined ? resolveDynamicValue(comp.stats, dataModel, ctx) : undefined;
  const hasExplicitStats = Array.isArray(rawStats) && rawStats.length > 0;
  let stats = [];
  if (hasExplicitStats) {
    stats = rawStats
      .filter(isPlainObject)
      .slice(0, 3)
      .map((st) => {
        const value = resolveDynamicString(st.value, dataModel, ctx).trim();
        const label = resolveDynamicString(st.label, dataModel, ctx).trim();
        const isClashStat = /\b(?:clash|clashes|conflict|conflicts)\b/i.test(label);
        if (isClashStat && totalClashes > 0) {
          const nextLabel = /^clash(?:es)?$/i.test(label)
            ? openClashes === 1
              ? "Clash"
              : "Clashes"
            : label;
          return {
            value: String(openClashes),
            label: nextLabel,
            isClash: true,
            tone: openClashes > 0 ? "warning" : "positive",
          };
        }
        return { value, label, isClash: isClashStat, tone: "neutral" };
      })
      .filter((st) => st.value || st.label);
  } else if (sortedEvents.length > 0 || totalClashes > 0) {
    stats.push({
      value: String(nonQuietCount || sortedEvents.length),
      label: "Scheduled",
      isClash: false,
      tone: "neutral",
    });
    if (totalClashes > 0) {
      stats.push({
        value: String(openClashes),
        label: openClashes === 1 ? "Clash" : "Clashes",
        isClash: true,
        tone: openClashes > 0 ? "warning" : "positive",
      });
    }
  }

  const showHorizon = Boolean(weather || hasExplicitStats || totalClashes > 0 || comp.showHorizonBar === true);
  const showHorizonBarFlag =
    comp.showHorizonBar !== undefined ? resolveDynamicBoolean(comp.showHorizonBar, dataModel, ctx) : sortedEvents.length > 0;
  const showHorizonBar = showHorizon && showHorizonBarFlag && sortedEvents.length > 0;

  let horizon = null;
  if (showHorizon) {
    let spanStart = 420;
    let spanEnd = 1020;
    const timedStarts = sortedEvents.map((e) => e.startMin).filter((n) => n !== null);
    const timedEnds = sortedEvents
      .map((e) => (e.endMin !== null ? e.endMin : e.startMin !== null ? Math.min(1440, e.startMin + 30) : null))
      .filter((n) => n !== null);
    if (timedStarts.length > 0) {
      const minH = Math.floor(Math.min(...timedStarts) / 60) * 60;
      if (minH < spanStart) spanStart = Math.max(0, minH);
    }
    if (timedEnds.length > 0) {
      const maxH = Math.ceil(Math.max(...timedEnds) / 60) * 60;
      if (maxH > spanEnd) spanEnd = Math.min(1440, maxH);
    }
    if (spanEnd <= spanStart) spanEnd = Math.min(1440, spanStart + 600);
    const totalSpan = spanEnd - spanStart;

    const unsettledConflictGroups = new Set(
      groups.filter((g) => g.isClash && !g.settled).map((g) => g.conflictGroup),
    );
    const segments = [];
    for (const ev of sortedEvents) {
      if (ev.startMin === null || ev.isSkipped) continue;
      const rawEnd = ev.endMin !== null && ev.endMin > ev.startMin ? ev.endMin : Math.min(1440, ev.startMin + 30);
      const s = Math.max(spanStart, Math.min(spanEnd, ev.startMin));
      const e = Math.max(s, Math.min(spanEnd, rawEnd));
      if (e <= spanStart || s >= spanEnd) continue;
      const leftPct = ((s - spanStart) / totalSpan) * 100;
      const rawWidth = ((e - s) / totalSpan) * 100;
      const widthPct = Math.min(100 - leftPct, Math.max(1.8, rawWidth));
      let segKind = "work";
      if (ev.conflictGroup && unsettledConflictGroups.has(ev.conflictGroup)) segKind = "clash";
      else if (ev.isQuiet) segKind = "quiet";
      else if (ev.kind === "in_person") segKind = "in_person";
      segments.push({
        id: ev.id,
        title: ev.title,
        leftPct: Number(leftPct.toFixed(2)),
        widthPct: Number(widthPct.toFixed(2)),
        kind: segKind,
      });
    }

    let tickMinutes;
    if (spanStart === 420 && spanEnd === 1020) {
      tickMinutes = [420, 600, 720, 840, 1020];
    } else {
      tickMinutes = [0, 0.25, 0.5, 0.75, 1].map((f) => {
        if (f === 0) return spanStart;
        if (f === 1) return spanEnd;
        return Math.round((spanStart + totalSpan * f) / 60) * 60;
      });
    }
    const ticks = tickMinutes.map((m) => ({
      minutes: m,
      label: formatDailyBriefAxisTick(m),
      pct: Number((((m - spanStart) / totalSpan) * 100).toFixed(2)),
    }));
    const nowPct =
      nowMinutes !== null && nowMinutes >= spanStart && nowMinutes <= spanEnd
        ? Number((((nowMinutes - spanStart) / totalSpan) * 100).toFixed(2))
        : null;

    horizon = {
      tone: weather?.tone || "day",
      showBar: showHorizonBar,
      spanStart,
      spanEnd,
      segments,
      ticks,
      nowPct,
    };
  }

  const notesStatePath =
    typeof comp.notesStatePath === "string" && comp.notesStatePath.startsWith("/") ? comp.notesStatePath : "";
  const rawNotesState = notesStatePath ? getDataAtPointer(dataModel, notesStatePath, ctx.scopePath || "") : null;
  const notesStateMap = isPlainObject(rawNotesState) ? rawNotesState : {};
  const rawNotes = comp.notes !== undefined ? resolveDynamicValue(comp.notes, dataModel, ctx) : [];
  const notes = Array.isArray(rawNotes)
    ? rawNotes
        .filter(isPlainObject)
        .slice(0, 20)
        .map((n, idx) => {
          const id = typeof n.id === "string" && n.id.trim() ? n.id.trim() : `note-${idx}`;
          const label = resolveDynamicString(n.label, dataModel, ctx).trim();
          const meta = n.meta !== undefined ? resolveDynamicString(n.meta, dataModel, ctx).trim() : "";
          const baseDone = n.done !== undefined ? resolveDynamicBoolean(n.done, dataModel, ctx) : false;
          const done = id in notesStateMap ? Boolean(notesStateMap[id]) : baseDone;
          return { id, label, meta, done };
        })
        .filter((n) => n.label)
    : [];

  const actions = Array.isArray(comp.actions)
    ? comp.actions
        .filter(isPlainObject)
        .slice(0, 8)
        .map((act, idx) => {
          const id = typeof act.id === "string" && act.id.trim() ? act.id.trim() : `action-${idx}`;
          const label =
            act.labelTemplate !== undefined
              ? interpolateA2uiTemplate(resolveDynamicString(act.labelTemplate, dataModel, ctx), dataModel, ctx).trim()
              : resolveDynamicString(act.label, dataModel, ctx).trim();
          const variant = act.variant === "primary" ? "primary" : "secondary";
          return {
            id,
            label: label || act.action?.event?.name || "Action",
            variant,
            confirm: act.confirm,
            action: act.action,
          };
        })
    : [];

  return {
    eyebrow,
    locationWeather,
    title,
    lead,
    date,
    timezone,
    weather,
    stats,
    horizon,
    allDay,
    groups,
    events: sortedEvents,
    quietCount,
    nonQuietCount,
    hideQuietByDefault,
    quietToggleLabel,
    selectedConflictsPath,
    totalClashes,
    openClashes,
    settledClashes,
    nowMinutes,
    nowLabel,
    notes,
    notesStatePath,
    actions,
  };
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
    const url = typeof resolvedArgs.url === "string" ? resolvedArgs.url.trim() : "";
    if (!isSafeA2uiUrl(url, { allowDeepLink: true })) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "UNSAFE_URL", message: "Refused unsafe URL." },
      });
    }
    if (typeof handlers.confirmSideEffect === "function") {
      const ok = await handlers.confirmSideEffect({ name: fnName, catalogId, args: resolvedArgs });
      if (!ok) {
        return buildRendererFunctionResponseEnvelope({
          functionCallId,
          error: { code: "USER_DECLINED", message: "User declined opening URL." },
        });
      }
    } else if (!userActivated && !handlers.openUrl) {
      return buildRendererFunctionResponseEnvelope({
        functionCallId,
        error: { code: "USER_ACTIVATION_REQUIRED", message: "openUrl requires explicit user confirmation." },
      });
    }
    if (typeof handlers.openUrl === "function") {
      await handlers.openUrl(url);
    }
    return buildRendererFunctionResponseEnvelope({ functionCallId, value: null });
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

// ── Surface State Application & Integrity Checks ───────────────────────────

function childRefsOfComponent(c, registry, surfaceCatalogId) {
  const refs = [];
  if (typeof c.child === "string") refs.push({ field: "child", id: c.child });
  if (Array.isArray(c.children)) {
    for (const cid of c.children) refs.push({ field: "children", id: cid });
  } else if (isPlainObject(c.children) && typeof c.children.componentId === "string") {
    refs.push({ field: "children.componentId", id: c.children.componentId });
  }
  if (Array.isArray(c.tabs)) {
    for (const tab of c.tabs) {
      if (typeof tab.child === "string") refs.push({ field: "tabs.child", id: tab.child });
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

  // Custom catalog ComponentId / ChildList slots
  const cat = registry?.get(c["@catalogId"] || surfaceCatalogId);
  const compDef = cat && !cat.builtin ? cat.components?.[c.component] : null;
  if (compDef?.childSlots) {
    for (const [propName, kind] of Object.entries(compDef.childSlots)) {
      if (["child", "children", "trigger", "content"].includes(propName)) continue;
      const val = c[propName];
      if (kind === "single" && typeof val === "string") refs.push({ field: propName, id: val });
      else if (kind === "list" && Array.isArray(val)) {
        for (const cid of val) if (typeof cid === "string") refs.push({ field: propName, id: cid });
      } else if (kind === "list" && isPlainObject(val) && typeof val.componentId === "string") {
        refs.push({ field: `${propName}.componentId`, id: val.componentId });
      }
    }
  }
  return refs;
}

/**
 * Verifies component tree integrity: unique IDs, root exists, all referenced child IDs exist,
 * no cycles, and catalog composition constraints (`allowedParents` / `allowedChildren`).
 * Returns `{ valid, errors }`.
 */
export function validateSurfaceTree(surface, registry = null) {
  const errors = [];
  const components = Array.isArray(surface?.components) ? surface.components : [];
  const surfaceCatalogId = surface?.catalogId || A2UI_BASIC_CATALOG_ID;
  const reg = registry || buildCatalogRegistry(surface?.inlineCatalogs || []);
  const byId = new Map();
  for (const c of components) {
    if (byId.has(c.id)) errors.push(`Duplicate component id "${c.id}".`);
    byId.set(c.id, c);
  }
  if (!byId.has("root")) {
    errors.push('Surface must contain a component with id "root".');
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
        errors.push(`Component "${c.id}" references missing ${field} "${targetId}".`);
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
  for (const s of existingSurfaces ?? []) {
    map.set(s.surfaceId, structuredClone(s));
    surfaceCatalogById.set(s.surfaceId, s.catalogId || A2UI_BASIC_CATALOG_ID);
    if (Array.isArray(s.inlineCatalogs)) allCatalogs.push(...s.inlineCatalogs);
  }
  const registry = buildCatalogRegistry(allCatalogs);
  const messages = validateA2uiMessages(rawMessages, { ...options, registry, surfaceCatalogById });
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

  // Validate tree integrity for every non-deleted touched surface that was created or had component updates.
  for (const id of touchedIds) {
    const surface = map.get(id);
    if (!surface || surface.deleted) continue;
    if (!surface.components.length) {
      throw new Error(`Surface "${id}" has no components. Include components with a "root" component.`);
    }
    const treeCheck = validateSurfaceTree(surface, registry);
    if (!treeCheck.valid) {
      throw new Error(`Surface "${id}" tree error: ${treeCheck.errors[0]}`);
    }
    if (byteSize(surface) > A2UI_LIMITS.maxPayloadBytes) {
      throw new Error(`Surface "${id}" exceeds maximum stored size of ${A2UI_LIMITS.maxPayloadBytes} bytes.`);
    }
  }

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
export function summarizeA2uiSurface(surface) {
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
    const c = byId.get(id);
    if (!c) return;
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
        const u = resolveDynamicString(c.url, data, ctx).trim();
        if (u) lines.push(`[Video: ${u}]`);
        break;
      }
      case "AudioPlayer": {
        const desc = c.description ? resolveDynamicString(c.description, data, ctx).trim() : resolveDynamicString(c.url, data, ctx).trim();
        if (desc) lines.push(`[Audio: ${desc}]`);
        break;
      }
      case "Button": {
        const templated = c.labelTemplate !== undefined
          ? interpolateA2uiTemplate(resolveDynamicString(c.labelTemplate, data, ctx), data, ctx).trim()
          : "";
        const label = templated || labelOf(c.child, ctx) || c.action?.event?.name || c.action?.functionCall?.["@call"] || "Action";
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
        const val = resolveDynamicValue(c.value, data, ctx);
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
        if (c.approveAction) {
          actions.push({
            componentId: `${c.id}:approve`,
            label: c.approveLabel ? resolveDynamicString(c.approveLabel, data, ctx).trim() : "Approve",
            variant: "primary",
            action: c.approveAction,
            scopePath: ctx.scopePath || "",
            itemIndex: ctx.itemIndex,
          });
        }
        if (c.rejectAction) {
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
        const status = c.status !== undefined ? resolveDynamicString(c.status, data, ctx).trim() : "pending";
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
        const selected = c.selected !== undefined ? resolveDynamicString(c.selected, data, ctx).trim() : "";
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
        const selected = c.selected !== undefined ? resolveDynamicString(c.selected, data, ctx).trim() : "";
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
        const selected = c.selected !== undefined ? resolveDynamicString(c.selected, data, ctx).trim() : "";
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
      case "DailyBrief": {
        const brief = resolveDailyBrief(c, data, ctx, { nowMinutes: null });
        const headerParts = [brief.title || brief.eyebrow];
        if (brief.locationWeather) {
          headerParts.push(brief.locationWeather);
        } else if (brief.weather) {
          headerParts.push(
            [brief.weather.temp, brief.weather.condition, brief.weather.detail].filter(Boolean).join(" "),
          );
        }
        lines.push(headerParts.filter(Boolean).join(" · "));
        if (brief.lead) lines.push(brief.lead);
        if (brief.weather && brief.locationWeather) {
          const wLine = [brief.weather.temp, brief.weather.condition, brief.weather.detail].filter(Boolean).join(" · ");
          if (wLine) lines.push(`Weather: ${wLine}`);
        }
        if (brief.allDay.length > 0) {
          lines.push(`All day: ${brief.allDay.map((a) => a.title).join(", ")}`);
        }
        for (const group of brief.groups) {
          if (group.isClash) {
            const status = group.settled ? "Settled" : "Conflict";
            lines.push(`${group.anchorTime} [${status}] ${group.clashCaption}:`);
            for (const ev of group.events) {
              const marker = ev.isSelected ? "[Attending]" : ev.isSkipped ? "[Skipped]" : "[Option]";
              const dur = ev.displayDuration ? ` (${ev.displayDuration})` : "";
              const meta = ev.meta ? ` · ${ev.meta}` : "";
              lines.push(`  - ${marker} ${ev.title}${dur}${meta}`);
            }
          } else {
            const ev = group.events[0];
            if (!ev) continue;
            const tag = ev.isQuiet ? `[${ev.kind}] ` : "";
            const dur = ev.displayDuration ? ` (${ev.displayDuration})` : "";
            const meta = ev.meta ? ` · ${ev.meta}` : "";
            lines.push(`${group.anchorTime} ${tag}${ev.title}${dur}${meta}`.trim());
          }
        }
        if (brief.notes.length > 0) {
          lines.push("Notes:");
          for (const note of brief.notes) {
            const meta = note.meta ? ` (${note.meta})` : "";
            lines.push(`- [${note.done ? "x" : " "}] ${note.label}${meta}`);
          }
        }
        for (const act of brief.actions) {
          actions.push({
            componentId: `${c.id}:${act.id}`,
            label: act.label,
            title: brief.title || act.label,
            variant: act.variant,
            ...(act.confirm !== undefined ? { confirm: act.confirm } : {}),
            action: act.action,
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
  if (payload.dataModel !== undefined) {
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

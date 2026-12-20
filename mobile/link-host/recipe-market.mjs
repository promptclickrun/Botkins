// Shared signed Marketplace recipe discovery, canonical recipe validation, and preview expansion.
// Mirrored byte-identically between desktop/desktop/link/ and mobile/link-host/ (no Node imports).
import * as a2ui from "./a2ui.mjs";
import { resolveRecipeStudio, validateRecipe } from "./a2ui-recipe.mjs";

export const RECIPE_MARKET = "https://recipes.botkins.app";
export const RECIPE_MARKET_CAP = "a2ui-recipes-market-v1";
export const RECIPE_MARKET_CATALOG_PATH = "/v1/recipes/catalog.json";
export const RECIPE_MARKET_KEY_ID = "botkins-recipes-ed25519-v1";
// Pinned SPKI DER (base64) Ed25519 release signing public key for /v1/recipes/catalog.json.
export const RECIPE_MARKET_PUBLIC_KEY = "MCowBQYDK2VwAyEAKCc26OZQAl2XSkLKngh8b1S0VjjezeGGd/1fpU4Aj/w=";
export const RECIPE_MARKET_METHODS = Object.freeze([
  "market.recipeList",
  "market.recipePreview",
  "market.recipeInstall",
  "market.recipeUninstall",
]);

export const A2UI_RECIPE_FORMAT = "botkins.a2ui-recipe";
export const A2UI_RECIPE_SCHEMA_VERSION = 1;
export const A2UI_RECIPE_PROTOCOL_VERSION = "1.0";
export const CURRENT_A2UI_CATALOG_VERSION =
  typeof a2ui.A2UI_BOTKINS_CATALOG_VERSION === "number" && Number.isInteger(a2ui.A2UI_BOTKINS_CATALOG_VERSION)
    ? a2ui.A2UI_BOTKINS_CATALOG_VERSION
    : 1;

export const A2UI_RECIPE_LIMITS = Object.freeze({
  maxRecipeBytes: 96 * 1024,
  maxExpandedSurfaceBytes: 96 * 1024,
  maxDataModelBytes: 48 * 1024,
  maxComponents: 150,
  maxDataDepth: 12,
  maxTags: 12,
  maxTitleLength: 120,
  maxDescriptionLength: 500,
  maxCatalogBytes: 2 * 1024 * 1024,
});

const RECIPE_ID_RE = /^([a-z0-9][a-z0-9-]{0,31})\/([a-z0-9][a-z0-9-]{0,63})$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AUTHOR_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const LICENSE_RE = /^[A-Za-z0-9.+-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DANGEROUS_MARKUP_RE = /<\s*(?:script|iframe|object|embed|svg|style|link|meta)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

const RECIPE_TOP_KEYS = new Set([
  "format",
  "schemaVersion",
  "protocolVersion",
  "id",
  "version",
  "author",
  "title",
  "description",
  "tags",
  "minCatalogVersion",
  "dataSchema",
  "sampleData",
  "components",
  "studio",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PERMISSION_FLAG_KEYS = new Set(["allowMembers", "sendDataModel", "allowedCallers", "inlineCatalogs"]);
const DATA_ACTION_KEYS = new Set(["action", "actions", "onAction", "functionCall", "@call", "event"]);
const FORBIDDEN_COMPONENTS = new Set(["Image", "Video", "AudioPlayer"]);
const FORBIDDEN_EVENT_NAMES = new Set(["dispatch", "exec", "shell", "eval", "system"]);
const SAFE_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);
const SAFE_SCHEMA_FORMATS = new Set(["uri", "date", "date-time"]);
const SAFE_SCHEMA_KEYS = new Set([
  "type",
  "title",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "format",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function joinPointer(base, key) {
  const escaped = String(key).replace(/~/g, "~0").replace(/\//g, "~1");
  return `${base}/${escaped}`;
}

function utf8ByteLength(str) {
  return new TextEncoder().encode(String(str)).length;
}

function jsonByteLength(val) {
  return utf8ByteLength(JSON.stringify(val));
}

function maxContainerDepth(val, depth = 0) {
  if (val === null || typeof val !== "object") return depth;
  if (depth > A2UI_RECIPE_LIMITS.maxDataDepth + 2) return depth;
  let max = depth + 1;
  const children = Array.isArray(val) ? val : Object.values(val);
  for (const child of children) {
    const d = maxContainerDepth(child, depth + 1);
    if (d > max) max = d;
  }
  return max;
}

function canonicalSort(value) {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalSort(value[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic canonical JSON string with lexicographically sorted keys. */
export function canonicalRecipeJson(value) {
  return JSON.stringify(canonicalSort(value));
}

/** Deterministic canonical JSON string of a catalog minus its signature field. */
export function canonicalCatalogPayload(catalog) {
  if (!isPlainObject(catalog)) throw new Error("Invalid recipe catalog.");
  const { signature: _sig, ...unsigned } = catalog;
  return canonicalRecipeJson(unsigned);
}

/** Parses a publisher/slug recipe ID or returns null. */
export function parseRecipeId(id) {
  if (typeof id !== "string") return null;
  const match = RECIPE_ID_RE.exec(id);
  if (!match) return null;
  return { publisher: match[1], slug: match[2] };
}

/** Checks that a URI is public HTTPS without credentials or private/local hosts. */
export function isSafePublicHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    if (host === "::1" || host === "[::1]" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return false;
    return true;
  } catch {
    return false;
  }
}

/** Strict JSON parser that rejects duplicate object keys and forbidden prototype keys. */
export function parseRecipeJsonStrict(rawText) {
  if (typeof rawText !== "string") {
    return { ok: false, errors: [{ path: "/", message: "Recipe input must be a JSON string." }] };
  }
  if (utf8ByteLength(rawText) > A2UI_RECIPE_LIMITS.maxRecipeBytes) {
    return {
      ok: false,
      errors: [{ path: "/", message: `Recipe exceeds ${A2UI_RECIPE_LIMITS.maxRecipeBytes} byte limit.` }],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, errors: [{ path: "/", message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` }] };
  }
  const dupErrors = findDuplicateKeysInJson(rawText);
  if (dupErrors.length) return { ok: false, errors: dupErrors };
  return { ok: true, value: parsed, errors: [] };
}

function findDuplicateKeysInJson(src) {
  const errors = [];
  let i = 0;
  const n = src.length;
  const skipWs = () => {
    while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r")) i++;
  };
  const readString = () => {
    if (src[i] !== '"') return null;
    const start = i;
    i++;
    while (i < n) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === '"') {
        i++;
        return JSON.parse(src.slice(start, i));
      }
      i++;
    }
    return null;
  };
  const readValue = (path, depth = 0) => {
    if (depth > 40) {
      errors.push({ path, message: "JSON exceeds depth limit." });
      i = n;
      return;
    }
    skipWs();
    if (i >= n) return;
    const ch = src[i];
    if (ch === "{") {
      i++;
      const seen = new Set();
      skipWs();
      if (src[i] === "}") {
        i++;
        return;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (key === null) return;
        const nextPath = joinPointer(path, key);
        if (FORBIDDEN_KEYS.has(key)) errors.push({ path: nextPath, message: `Forbidden key "${key}".` });
        if (seen.has(key)) errors.push({ path: nextPath, message: `Duplicate JSON key "${key}".` });
        seen.add(key);
        skipWs();
        if (src[i] !== ":") return;
        i++;
        readValue(nextPath, depth + 1);
        skipWs();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "}") {
          i++;
          return;
        }
        return;
      }
      return;
    }
    if (ch === "[") {
      i++;
      let idx = 0;
      skipWs();
      if (src[i] === "]") {
        i++;
        return;
      }
      while (i < n) {
        readValue(joinPointer(path, idx++), depth + 1);
        skipWs();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "]") {
          i++;
          return;
        }
        return;
      }
      return;
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (i < n && !",}] \t\n\r".includes(src[i])) i++;
  };
  readValue("");
  return errors;
}

export function validateRecipeDataSchema(schema, basePath = "/dataSchema") {
  const errors = [];
  function walk(node, path, depth, isRoot) {
    if (depth > A2UI_RECIPE_LIMITS.maxDataDepth) {
      errors.push({ path, message: `dataSchema nesting depth exceeds ${A2UI_RECIPE_LIMITS.maxDataDepth}.` });
      return;
    }
    if (!isPlainObject(node)) {
      errors.push({ path, message: "Schema node must be an object." });
      return;
    }
    for (const k of Object.keys(node)) {
      if (FORBIDDEN_KEYS.has(k) || !SAFE_SCHEMA_KEYS.has(k)) {
        errors.push({ path: joinPointer(path, k), message: `Unsupported dataSchema keyword "${k}".` });
      }
    }
    if (typeof node.type !== "string" || !SAFE_SCHEMA_TYPES.has(node.type)) {
      errors.push({ path: joinPointer(path, "type"), message: `dataSchema.type must be one of: ${[...SAFE_SCHEMA_TYPES].join(", ")}.` });
      return;
    }
    if (isRoot && node.type !== "object") {
      errors.push({ path: joinPointer(path, "type"), message: 'Root dataSchema.type must be "object".' });
    }
    if (node.format !== undefined && (node.type !== "string" || !SAFE_SCHEMA_FORMATS.has(node.format))) {
      errors.push({ path: joinPointer(path, "format"), message: `Unsupported format "${String(node.format)}".` });
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 64) {
        errors.push({ path: joinPointer(path, "enum"), message: "enum must be a non-empty array (max 64)." });
      }
    }
    if (node.type === "object" && node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        errors.push({ path: joinPointer(path, "properties"), message: "properties must be an object." });
      } else {
        for (const [propName, propSchema] of Object.entries(node.properties)) {
          if (FORBIDDEN_KEYS.has(propName)) {
            errors.push({ path: joinPointer(joinPointer(path, "properties"), propName), message: `Forbidden property "${propName}".` });
          } else {
            walk(propSchema, joinPointer(joinPointer(path, "properties"), propName), depth + 1, false);
          }
        }
      }
    }
    if (node.type === "array") {
      if (node.items === undefined) {
        errors.push({ path: joinPointer(path, "items"), message: 'Array schema requires "items".' });
      } else {
        walk(node.items, joinPointer(path, "items"), depth + 1, false);
      }
    }
  }
  walk(schema, basePath, 0, true);
  return { valid: errors.length === 0, errors };
}

export function validateRecipeData(dataSchema, data, opts = {}) {
  const basePath = typeof opts.basePath === "string" ? opts.basePath : "";
  const errors = [];
  if (!isPlainObject(data)) {
    return { valid: false, errors: [{ path: basePath || "/", message: "Data must be a JSON object." }] };
  }
  const bytes = jsonByteLength(data);
  if (bytes > A2UI_RECIPE_LIMITS.maxDataModelBytes) {
    errors.push({ path: basePath || "/", message: `Data exceeds ${A2UI_RECIPE_LIMITS.maxDataModelBytes} bytes.` });
  }
  if (maxContainerDepth(data) > A2UI_RECIPE_LIMITS.maxDataDepth) {
    errors.push({ path: basePath || "/", message: `Data nesting depth exceeds ${A2UI_RECIPE_LIMITS.maxDataDepth}.` });
  }

  function scanUntyped(val, path) {
    if (typeof val === "string") {
      if (DANGEROUS_MARKUP_RE.test(val)) errors.push({ path, message: "HTML, script, or unsafe URI markup is not allowed." });
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) scanUntyped(val[i], joinPointer(path, i));
      return;
    }
    if (isPlainObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        const p = joinPointer(path, k);
        if (FORBIDDEN_KEYS.has(k) || PERMISSION_FLAG_KEYS.has(k)) errors.push({ path: p, message: `Forbidden property "${k}".` });
        else if (DATA_ACTION_KEYS.has(k) && (isPlainObject(v) || Array.isArray(v))) errors.push({ path: p, message: `Data-supplied action "${k}" is forbidden.` });
        else scanUntyped(v, p);
      }
    }
  }

  function walk(schema, val, path) {
    if (!isPlainObject(schema)) return;
    if (schema.type === "object") {
      if (!isPlainObject(val)) {
        errors.push({ path: path || "/", message: "Expected object." });
        return;
      }
      const props = isPlainObject(schema.properties) ? schema.properties : {};
      for (const req of Array.isArray(schema.required) ? schema.required : []) {
        if (!Object.hasOwn(val, req) || val[req] === undefined) {
          errors.push({ path: joinPointer(path, req), message: `Missing required property "${req}".` });
        }
      }
      for (const [k, childVal] of Object.entries(val)) {
        const cp = joinPointer(path, k);
        if (FORBIDDEN_KEYS.has(k) || PERMISSION_FLAG_KEYS.has(k)) {
          errors.push({ path: cp, message: `Forbidden property "${k}".` });
          continue;
        }
        if (DATA_ACTION_KEYS.has(k) && (isPlainObject(childVal) || Array.isArray(childVal))) {
          errors.push({ path: cp, message: `Data-supplied action "${k}" is forbidden.` });
          continue;
        }
        if (Object.hasOwn(props, k)) walk(props[k], childVal, cp);
        else if (schema.additionalProperties === false) errors.push({ path: cp, message: `Unexpected property "${k}".` });
        else scanUntyped(childVal, cp);
      }
      return;
    }
    if (schema.type === "array") {
      if (!Array.isArray(val)) {
        errors.push({ path: path || "/", message: "Expected array." });
        return;
      }
      if (schema.minItems !== undefined && val.length < schema.minItems) errors.push({ path, message: `Array requires at least ${schema.minItems} item(s).` });
      if (schema.maxItems !== undefined && val.length > schema.maxItems) errors.push({ path, message: `Array exceeds maxItems (${schema.maxItems}).` });
      for (let i = 0; i < val.length; i++) walk(schema.items, val[i], joinPointer(path, i));
      return;
    }
    if (schema.type === "string") {
      if (typeof val !== "string") {
        errors.push({ path, message: "Expected string." });
        return;
      }
      if (schema.minLength !== undefined && val.length < schema.minLength) errors.push({ path, message: `String shorter than minLength (${schema.minLength}).` });
      if (schema.maxLength !== undefined && val.length > schema.maxLength) errors.push({ path, message: `String longer than maxLength (${schema.maxLength}).` });
      if (schema.enum !== undefined && !schema.enum.includes(val)) errors.push({ path, message: `Value "${val}" is not in enum.` });
      if (DANGEROUS_MARKUP_RE.test(val)) errors.push({ path, message: "HTML, script, or unsafe URI markup is not allowed." });
      if (schema.format === "uri" && !isSafePublicHttpsUrl(val)) errors.push({ path, message: "URI must be a safe public HTTPS URL." });
      if (schema.format === "date" && !DATE_RE.test(val)) errors.push({ path, message: "Invalid YYYY-MM-DD date." });
      if (schema.format === "date-time" && !DATETIME_RE.test(val)) errors.push({ path, message: "Invalid ISO 8601 date-time." });
      return;
    }
    if (schema.type === "number" || schema.type === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        errors.push({ path, message: `Expected ${schema.type}.` });
        return;
      }
      if (schema.type === "integer" && !Number.isInteger(val)) errors.push({ path, message: "Expected integer." });
      if (schema.minimum !== undefined && val < schema.minimum) errors.push({ path, message: `Value below minimum (${schema.minimum}).` });
      if (schema.maximum !== undefined && val > schema.maximum) errors.push({ path, message: `Value above maximum (${schema.maximum}).` });
      return;
    }
    if (schema.type === "boolean" && typeof val !== "boolean") {
      errors.push({ path, message: "Expected boolean." });
    }
  }
  walk(dataSchema, data, basePath);
  return { valid: errors.length === 0, errors };
}

/**
 * Checks recipe `minCatalogVersion` against both the host catalog version and the viewing client catalog version.
 */
export function checkRecipeCompatibility(minCatalogVersion, opts = {}) {
  const requiredVersion = Number.isInteger(minCatalogVersion) && minCatalogVersion >= 1 ? minCatalogVersion : 1;
  const hostCatalogVersion =
    typeof opts.hostCatalogVersion === "number" && Number.isInteger(opts.hostCatalogVersion) && opts.hostCatalogVersion >= 1
      ? opts.hostCatalogVersion
      : CURRENT_A2UI_CATALOG_VERSION;
  const clientCatalogVersion =
    typeof opts.clientCatalogVersion === "number" && Number.isInteger(opts.clientCatalogVersion) && opts.clientCatalogVersion >= 1
      ? opts.clientCatalogVersion
      : CURRENT_A2UI_CATALOG_VERSION;
  const hostSupported = hostCatalogVersion >= requiredVersion;
  const clientSupported = clientCatalogVersion >= requiredVersion;
  const compatible = hostSupported && clientSupported;
  let reason = "";
  if (!hostSupported && !clientSupported) {
    reason = `Update required: this recipe requires A2UI catalog v${requiredVersion} (host is v${hostCatalogVersion}, app is v${clientCatalogVersion}).`;
  } else if (!hostSupported) {
    reason = `Update required: this host supports A2UI catalog v${hostCatalogVersion}, but this recipe requires v${requiredVersion}.`;
  } else if (!clientSupported) {
    reason = `Update required: this app supports A2UI catalog v${clientCatalogVersion}, but this recipe requires v${requiredVersion}.`;
  }
  return {
    compatible,
    requiredVersion,
    hostCatalogVersion,
    clientCatalogVersion,
    hostSupported,
    clientSupported,
    reason,
  };
}

function scanComponentTreeSafety(value, path, errors) {
  if (typeof value === "string") {
    if (DANGEROUS_MARKUP_RE.test(value)) {
      errors.push({ path, message: "HTML, script, or unsafe URI markup is not allowed in recipe components." });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) scanComponentTreeSafety(value[i], joinPointer(path, i), errors);
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const cp = joinPointer(path, k);
      if (FORBIDDEN_KEYS.has(k) || PERMISSION_FLAG_KEYS.has(k)) {
        errors.push({ path: cp, message: `Forbidden property "${k}" in recipe components.` });
        continue;
      }
      if (k === "event" && isPlainObject(v) && typeof v.name === "string" && FORBIDDEN_EVENT_NAMES.has(v.name.toLowerCase())) {
        errors.push({ path: joinPointer(cp, "name"), message: `Forbidden event name "${v.name}".` });
      }
      scanComponentTreeSafety(v, cp, errors);
    }
  }
}

/**
 * Validates a canonical Botkins `.recipe.json` document (string or object) against PR 2's contract.
 * When `minCatalogVersion` exceeds `currentCatalogVersion`, structural + security checks still run
 * and `compatible: false` is returned instead of rejecting unknown future components.
 */
export function validateMarketplaceRecipe(rawInput, opts = {}) {
  let doc = rawInput;
  if (typeof rawInput === "string") {
    const parsed = parseRecipeJsonStrict(rawInput);
    if (!parsed.ok) return { valid: false, errors: parsed.errors };
    doc = parsed.value;
  } else if (!isPlainObject(rawInput)) {
    return { valid: false, errors: [{ path: "/", message: "Recipe must be a JSON object or JSON string." }] };
  }

  const errors = [];
  if (!isPlainObject(doc)) {
    return { valid: false, errors: [{ path: "/", message: "Recipe root must be a JSON object." }] };
  }
  // Even an update-required Studio recipe must have verifiable action targets and patches.
  // Keep the original envelope for review and hashing, never a resolved preview.
  if (Object.hasOwn(doc, "studio")) {
    const checked = validateRecipe(doc, { stored: opts.stored });
    if (!checked.valid) return { valid: false, errors: checked.errors };
  } else if (typeof rawInput !== "string" && jsonByteLength(doc) > A2UI_RECIPE_LIMITS.maxRecipeBytes) {
    return { valid: false, errors: [{ path: "/", message: `Recipe exceeds ${A2UI_RECIPE_LIMITS.maxRecipeBytes} byte limit.` }] };
  }
  for (const key of Object.keys(doc)) {
    if (!RECIPE_TOP_KEYS.has(key)) {
      errors.push({ path: joinPointer("", key), message: `Unknown top-level recipe field "${key}".` });
    }
  }
  if (doc.format !== A2UI_RECIPE_FORMAT) {
    errors.push({ path: "/format", message: `format must be "${A2UI_RECIPE_FORMAT}".` });
  }
  if (doc.schemaVersion !== A2UI_RECIPE_SCHEMA_VERSION) {
    errors.push({ path: "/schemaVersion", message: `schemaVersion must be ${A2UI_RECIPE_SCHEMA_VERSION}.` });
  }
  if (doc.protocolVersion !== A2UI_RECIPE_PROTOCOL_VERSION) {
    errors.push({ path: "/protocolVersion", message: `protocolVersion must be "${A2UI_RECIPE_PROTOCOL_VERSION}".` });
  }
  if (!parseRecipeId(doc.id)) {
    errors.push({ path: "/id", message: 'id must be "publisher/slug" in lowercase kebab-case.' });
  }
  if (typeof doc.version !== "string" || !SEMVER_RE.test(doc.version)) {
    errors.push({ path: "/version", message: "version must be valid SemVer (e.g. 1.0.0)." });
  }
  if (!isPlainObject(doc.author) || typeof doc.author.id !== "string" || !AUTHOR_ID_RE.test(doc.author.id) || typeof doc.author.name !== "string" || !doc.author.name.trim() || doc.author.name.length > 80) {
    errors.push({ path: "/author", message: "author must have valid id and non-empty name." });
  }
  if (typeof doc.title !== "string" || !doc.title.trim() || doc.title.length > A2UI_RECIPE_LIMITS.maxTitleLength) {
    errors.push({ path: "/title", message: `title must be 1-${A2UI_RECIPE_LIMITS.maxTitleLength} characters.` });
  }
  if (typeof doc.description !== "string" || !doc.description.trim() || doc.description.length > A2UI_RECIPE_LIMITS.maxDescriptionLength) {
    errors.push({ path: "/description", message: `description must be 1-${A2UI_RECIPE_LIMITS.maxDescriptionLength} characters.` });
  }
  if (!Array.isArray(doc.tags) || doc.tags.length > A2UI_RECIPE_LIMITS.maxTags || !doc.tags.every((t) => typeof t === "string" && TAG_RE.test(t))) {
    errors.push({ path: "/tags", message: `tags must be an array of up to ${A2UI_RECIPE_LIMITS.maxTags} lowercase kebab tags.` });
  }
  if (!Number.isInteger(doc.minCatalogVersion) || doc.minCatalogVersion < 1) {
    errors.push({ path: "/minCatalogVersion", message: "minCatalogVersion must be a positive integer." });
  }

  const schemaRes = validateRecipeDataSchema(doc.dataSchema, "/dataSchema");
  errors.push(...schemaRes.errors);
  if (schemaRes.valid) {
    const sampleRes = validateRecipeData(doc.dataSchema, doc.sampleData, { basePath: "/sampleData" });
    errors.push(...sampleRes.errors);
  }

  const currentCatalogVersion =
    typeof opts.currentCatalogVersion === "number" ? opts.currentCatalogVersion : CURRENT_A2UI_CATALOG_VERSION;
  const catalogSupported = Number.isInteger(doc.minCatalogVersion) && doc.minCatalogVersion <= currentCatalogVersion;

  if (!Array.isArray(doc.components) || doc.components.length === 0 || doc.components.length > A2UI_RECIPE_LIMITS.maxComponents) {
    errors.push({ path: "/components", message: `components must contain 1-${A2UI_RECIPE_LIMITS.maxComponents} entries.` });
  } else {
    const ids = new Set();
    let hasRoot = false;
    for (let idx = 0; idx < doc.components.length; idx++) {
      const comp = doc.components[idx];
      const cp = joinPointer("/components", idx);
      if (!isPlainObject(comp) || typeof comp.id !== "string" || !comp.id.trim() || typeof comp.component !== "string" || !comp.component.trim()) {
        errors.push({ path: cp, message: "Each component must have non-empty string id and component." });
        continue;
      }
      if (ids.has(comp.id)) errors.push({ path: joinPointer(cp, "id"), message: `Duplicate component id "${comp.id}".` });
      if (!catalogSupported && opts.stored !== true) {
        try { a2ui.validateComponentIds(comp, idx); }
        catch (err) { errors.push({ path: cp, message: err.message }); }
      }
      ids.add(comp.id);
      if (comp.id === "root") hasRoot = true;
      if (FORBIDDEN_COMPONENTS.has(comp.component)) {
        errors.push({ path: joinPointer(cp, "component"), message: `Component "${comp.component}" is not allowed in recipes.` });
      }
      if (catalogSupported && !a2ui.A2UI_BASIC_COMPONENTS.has(comp.component) && !a2ui.A2UI_BOTKINS_COMPONENTS.has(comp.component)) {
        errors.push({ path: joinPointer(cp, "component"), message: `Unknown component "${comp.component}" for catalog v${currentCatalogVersion}.` });
      }
      scanComponentTreeSafety(comp, cp, errors);
    }
    if (!hasRoot) errors.push({ path: "/components", message: 'Recipe components must include a "root" component.' });
  }

  if (errors.length > 0) return { valid: false, errors };

  // When compatible with this runtime's catalog, also verify A2UI message expansion succeeds within byte bounds.
  if (catalogSupported) {
    try {
      const messages = [
        { version: "1.0", createSurface: { surfaceId: `recipe:${doc.id}`, catalogId: a2ui.A2UI_BOTKINS_CATALOG_ID } },
        { version: "1.0", updateComponents: { surfaceId: `recipe:${doc.id}`, components: doc.components } },
        { version: "1.0", updateDataModel: { surfaceId: `recipe:${doc.id}`, value: structuredClone(doc.sampleData) } },
      ];
      if (jsonByteLength(messages) > A2UI_RECIPE_LIMITS.maxExpandedSurfaceBytes) {
        return {
          valid: false,
          errors: [{ path: "/", message: `Expanded surface exceeds ${A2UI_RECIPE_LIMITS.maxExpandedSurfaceBytes} byte limit.` }],
        };
      }
      const applied = a2ui.applyA2uiMessages([], messages, {}, storedIds(doc, opts));
      if (!applied.surfaces.get(`recipe:${doc.id}`)) {
        return { valid: false, errors: [{ path: "/components", message: "Recipe failed to expand into an A2UI surface." }] };
      }
    } catch (err) {
      return {
        valid: false,
        errors: [{ path: "/components", message: `Recipe surface validation failed: ${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  }

  return {
    valid: true,
    errors: [],
    recipe: doc,
    compatible: catalogSupported,
  };
}

function storedIds(recipe, opts) {
  return opts.stored === true ? { legacyComponentIds: new Set(recipe.components.map(c => c.id)) } : {};
}

/**
 * Expands a validated recipe and fresh copy of its `sampleData` into an isolated preview surface.
 * If `minCatalogVersion` exceeds host or viewing client catalog version, returns a safe text fallback
 * and `updateRequired: true` instead of attempting unsupported components.
 */
export function expandRecipeToPreviewSurface(recipe, opts = {}) {
  const compatibility = checkRecipeCompatibility(recipe.minCatalogVersion, opts);
  const surfaceId = typeof opts.surfaceId === "string" && opts.surfaceId ? opts.surfaceId : `preview:${recipe.id}:${recipe.version}`;
  const freshSampleData = structuredClone(recipe.sampleData ?? {});
  if (!compatibility.compatible) {
    const fallbackLines = [
      `${recipe.title} (${recipe.id} v${recipe.version})`,
      recipe.description,
      compatibility.reason,
    ].filter(Boolean);
    return {
      surface: null,
      updateRequired: true,
      compatibility,
      fallbackText: fallbackLines.join("\n"),
    };
  }
  const components = recipe.studio === undefined
    ? structuredClone(recipe.components)
    : resolveRecipeStudio(recipe, freshSampleData, undefined, { stored: opts.stored });
  const messages = [
    { version: "1.0", createSurface: { surfaceId, catalogId: a2ui.A2UI_BOTKINS_CATALOG_ID } },
    { version: "1.0", updateComponents: { surfaceId, components } },
    { version: "1.0", updateDataModel: { surfaceId, value: freshSampleData } },
  ];
  const applied = a2ui.applyA2uiMessages([], messages, {}, storedIds(recipe, opts));
  const surface = applied.surfaces.get(surfaceId) ?? null;
  const summary = surface ? a2ui.summarizeA2uiSurface(surface) : { lines: [recipe.title, recipe.description], actions: [] };
  return {
    surface,
    updateRequired: false,
    compatibility,
    fallbackText: summary.lines.join("\n"),
  };
}

function checkMarket(ok, message = "This recipe catalog or download could not be verified.") {
  if (!ok) throw new Error(message);
}

function normalizeOrigin(origin) {
  const target = typeof origin === "string" && origin ? origin : RECIPE_MARKET;
  const parsed = new URL(target);
  checkMarket(parsed.protocol === "https:" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost", "Invalid recipe marketplace origin.");
  return parsed.origin;
}

/** Validates an immutable `/assets/<sha256>/<slug>.recipe.json` descriptor. */
export function validateRecipeAssetDescriptor(asset, slug) {
  checkMarket(isPlainObject(asset), "Recipe asset descriptor is missing.");
  checkMarket(typeof asset.sha256 === "string" && SHA256_RE.test(asset.sha256), "Recipe asset digest is invalid.");
  checkMarket(
    Number.isSafeInteger(asset.bytes) && asset.bytes > 0 && asset.bytes <= A2UI_RECIPE_LIMITS.maxRecipeBytes,
    "Recipe asset size is out of bounds.",
  );
  const expectedUrl = `/assets/${asset.sha256}/${slug}.recipe.json`;
  checkMarket(asset.url === expectedUrl, "Recipe asset path does not match its content digest.");
  return {
    url: expectedUrl,
    sha256: asset.sha256,
    bytes: asset.bytes,
    contentType: typeof asset.contentType === "string" ? asset.contentType : "application/json",
  };
}

/** Validates a single catalog recipe entry. */
export function validateCatalogRecipeEntry(raw) {
  checkMarket(isPlainObject(raw), "Invalid recipe catalog entry.");
  const parsedId = parseRecipeId(raw.id);
  checkMarket(parsedId !== null, "Recipe catalog entry has an invalid id.");
  checkMarket(typeof raw.version === "string" && SEMVER_RE.test(raw.version), "Recipe catalog entry has an invalid version.");
  checkMarket(typeof raw.title === "string" && raw.title.trim().length > 0 && raw.title.length <= A2UI_RECIPE_LIMITS.maxTitleLength, "Recipe catalog entry has an invalid title.");
  checkMarket(typeof raw.description === "string" && raw.description.trim().length > 0 && raw.description.length <= A2UI_RECIPE_LIMITS.maxDescriptionLength, "Recipe catalog entry has an invalid description.");
  checkMarket(
    isPlainObject(raw.author) &&
      typeof raw.author.id === "string" &&
      AUTHOR_ID_RE.test(raw.author.id) &&
      typeof raw.author.name === "string" &&
      raw.author.name.trim().length > 0 &&
      raw.author.name.length <= 80,
    "Recipe catalog entry has an invalid author.",
  );
  checkMarket(
    Array.isArray(raw.tags) && raw.tags.length <= A2UI_RECIPE_LIMITS.maxTags && raw.tags.every((t) => typeof t === "string" && TAG_RE.test(t)),
    "Recipe catalog entry has invalid tags.",
  );
  checkMarket(Number.isInteger(raw.minCatalogVersion) && raw.minCatalogVersion >= 1, "Recipe catalog entry has an invalid minCatalogVersion.");
  const license = typeof raw.license === "string" && LICENSE_RE.test(raw.license) ? raw.license : "MIT";
  const asset = validateRecipeAssetDescriptor(raw.asset, parsedId.slug);
  return {
    id: raw.id,
    publisher: parsedId.publisher,
    slug: parsedId.slug,
    version: raw.version,
    title: raw.title.trim(),
    description: raw.description.trim(),
    author: { id: raw.author.id, name: raw.author.name.trim() },
    license,
    tags: [...raw.tags],
    minCatalogVersion: raw.minCatalogVersion,
    publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : "",
    revoked: raw.revoked === true,
    asset,
  };
}

async function fetchFixedOriginBytes(origin, path, limit, fetchImpl = fetch) {
  const expectedUrl = origin + path;
  let response;
  try {
    response = await fetchImpl(expectedUrl, { redirect: "error" });
  } catch {
    throw new Error("Couldn't reach the recipe marketplace. Check your connection and try again.");
  }
  if (!response.ok) throw new Error(`The recipe marketplace is unavailable (${response.status}).`);
  checkMarket(!response.url || response.url === expectedUrl, "Unexpected redirect from recipe marketplace.");
  const contentLength = Number(response.headers?.get?.("content-length") || 0);
  checkMarket(Number.isFinite(contentLength) && contentLength <= limit, "Recipe marketplace response exceeds size limit.");
  const data = new Uint8Array(await response.arrayBuffer());
  checkMarket(data.length <= limit, "Recipe marketplace payload exceeds size limit.");
  return data;
}

/**
 * Fetches `/v1/recipes/catalog.json` from the fixed Marketplace origin with redirect rejection,
 * verifies the Ed25519 release signature against the pinned public key, and validates all entries.
 */
export async function fetchSignedRecipeCatalog({
  fetchImpl = fetch,
  verifySignature,
  origin = RECIPE_MARKET,
  publicKey = RECIPE_MARKET_PUBLIC_KEY,
  maxCatalogBytes = A2UI_RECIPE_LIMITS.maxCatalogBytes,
} = {}) {
  checkMarket(typeof verifySignature === "function", "A signature verifier is required.");
  const baseOrigin = normalizeOrigin(origin);
  const rawBytes = await fetchFixedOriginBytes(baseOrigin, RECIPE_MARKET_CATALOG_PATH, maxCatalogBytes, fetchImpl);
  let catalog;
  try {
    catalog = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    throw new Error("The recipe catalog JSON could not be parsed.");
  }
  checkMarket(isPlainObject(catalog) && catalog.schemaVersion === 1 && Array.isArray(catalog.recipes), "Invalid recipe catalog structure.");
  checkMarket(typeof catalog.signature === "string" && catalog.signature.length > 0, "The recipe catalog is missing a release signature.");

  const canonicalPayload = canonicalCatalogPayload(catalog);
  const payloadBytes = new TextEncoder().encode(canonicalPayload);
  const sigValid = await verifySignature(payloadBytes, catalog.signature, publicKey);
  checkMarket(sigValid === true, "The recipe catalog signature could not be verified.");

  const seen = new Set();
  const recipes = [];
  for (const item of catalog.recipes) {
    const entry = validateCatalogRecipeEntry(item);
    const key = `${entry.id}@${entry.version}`;
    checkMarket(!seen.has(key), `Duplicate catalog recipe entry "${key}".`);
    seen.add(key);
    recipes.push(entry);
  }

  return {
    schemaVersion: 1,
    origin: baseOrigin,
    keyId: typeof catalog.keyId === "string" ? catalog.keyId : RECIPE_MARKET_KEY_ID,
    revision: typeof catalog.revision === "string" ? catalog.revision : "",
    publishedAt: typeof catalog.publishedAt === "string" ? catalog.publishedAt : "",
    recipes,
  };
}

/**
 * Fetches an immutable `/assets/<sha256>/<slug>.recipe.json` artifact with no-redirect enforcement,
 * verifies exact byte length and SHA-256 digest, and runs full canonical recipe validation.
 */
export async function fetchVerifiedRecipeAsset(
  entry,
  {
    fetchImpl = fetch,
    sha256,
    origin = RECIPE_MARKET,
    validateRecipeFn = validateMarketplaceRecipe,
    currentCatalogVersion = CURRENT_A2UI_CATALOG_VERSION,
  } = {},
) {
  checkMarket(typeof sha256 === "function", "A SHA-256 function is required.");
  const validEntry = validateCatalogRecipeEntry(entry);
  checkMarket(!validEntry.revoked, "This recipe version has been revoked in the Marketplace.");
  const baseOrigin = normalizeOrigin(origin);
  const rawBytes = await fetchFixedOriginBytes(baseOrigin, validEntry.asset.url, validEntry.asset.bytes, fetchImpl);
  checkMarket(rawBytes.length === validEntry.asset.bytes, "Downloaded recipe length does not match catalog metadata.");
  const digest = await sha256(rawBytes);
  checkMarket(digest === validEntry.asset.sha256, "Downloaded recipe digest does not match catalog metadata.");

  const rawText = new TextDecoder().decode(rawBytes);
  const checked = validateRecipeFn(rawText, { currentCatalogVersion });
  if (!checked?.valid || !checked.recipe) {
    const first = checked?.errors?.[0];
    throw new Error(`Downloaded recipe failed validation${first ? ` (${first.path}: ${first.message})` : "."}`);
  }
  const recipe = checked.recipe;
  checkMarket(recipe.id === validEntry.id, "Downloaded recipe id does not match catalog entry.");
  checkMarket(recipe.version === validEntry.version, "Downloaded recipe version does not match catalog entry.");
  checkMarket(recipe.minCatalogVersion === validEntry.minCatalogVersion, "Downloaded recipe minCatalogVersion does not match catalog entry.");

  return {
    entry: validEntry,
    recipe,
    rawBytes,
    rawText,
    sha256: digest,
    bytes: rawBytes.length,
    compatible: checked.compatible !== false,
  };
}

function collectComponentText(components) {
  const texts = [];
  const walk = (node) => {
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed) texts.push(trimmed);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (isPlainObject(node)) {
      for (const [k, v] of Object.entries(node)) {
        if (k === "path" || k === "id" || k === "component" || k === "variant" || k === "tone" || k === "icon") continue;
        walk(v);
      }
    }
  };
  walk(components);
  return [...new Set(texts)].slice(0, 80);
}

/**
 * Prepares a review bundle containing the exact canonical public bytes for a community recipe submission.
 * Never uploads or claims publication; the host requires explicit owner confirmation in trusted UI first.
 */
export async function buildRecipePublishReviewBundle(
  recipeInput,
  {
    sha256,
    license = "MIT",
    destination = "botkins-marketplace",
    currentCatalogVersion = CURRENT_A2UI_CATALOG_VERSION,
  } = {},
) {
  checkMarket(typeof sha256 === "function", "A SHA-256 function is required.");
  if (!LICENSE_RE.test(license)) throw new Error("Choose a valid SPDX license identifier (for example MIT or Apache-2.0).");
  const checked = validateMarketplaceRecipe(recipeInput, { currentCatalogVersion });
  if (!checked.valid || !checked.recipe) {
    const details = checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new Error(`Recipe cannot be published because validation failed: ${details}`);
  }
  const recipe = checked.recipe;
  const publicJson = canonicalRecipeJson(recipe);
  const bytes = new TextEncoder().encode(publicJson);
  const digest = await sha256(bytes);
  const parsedId = parseRecipeId(recipe.id);
  const targetPath = `recipes/${parsedId.publisher}/${parsedId.slug}/${recipe.version}.recipe.json`;
  return {
    id: recipe.id,
    version: recipe.version,
    title: recipe.title,
    description: recipe.description,
    author: recipe.author,
    tags: [...recipe.tags],
    minCatalogVersion: recipe.minCatalogVersion,
    license,
    destination,
    targetPath,
    sha256: digest,
    bytes: bytes.length,
    publicJson,
    componentText: collectComponentText([recipe.components, recipe.studio?.states]),
    sampleData: structuredClone(recipe.sampleData),
  };
}

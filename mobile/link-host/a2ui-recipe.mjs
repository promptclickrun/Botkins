// Canonical Botkins A2UI .recipe.json validator and deterministic expander.
// Shared byte-identically between mobile/link-host/a2ui-recipe.mjs and desktop/desktop/link/a2ui-recipe.mjs.
// Zero Node built-in dependencies so both host runtimes and client bundles can import it directly.

import {
  A2UI_BANNER_SEGMENT_TONES,
  A2UI_BASIC_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_VERSION,
  A2UI_VERSION,
  getDataAtPointer,
  resolveDynamicString,
  resolveDynamicValue,
  validateA2uiComponent,
  validateA2uiMessages,
  validateSurfaceTree,
} from "./a2ui.mjs";

export const A2UI_RECIPE_FORMAT = "botkins.a2ui-recipe";
export const A2UI_RECIPE_SCHEMA_VERSION = 1;
export const A2UI_RECIPE_PROTOCOL_VERSION = "1.0";

export const A2UI_RECIPE_LIMITS = Object.freeze({
  maxRecipeBytes: 96 * 1024,
  maxExpandedSurfaceBytes: 96 * 1024,
  maxDataModelBytes: 48 * 1024,
  maxComponents: 150,
  maxDataDepth: 12,
  maxTags: 12,
  maxTitleLength: 120,
  maxDescriptionLength: 500,
  maxAuthorIdLength: 64,
  maxAuthorNameLength: 120,
});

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

const AUTHOR_KEYS = new Set(["id", "name"]);

const SAFE_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "format",
  "title",
  "description",
]);

const SAFE_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);
const SAFE_SCHEMA_FORMATS = new Set(["uri", "date", "date-time"]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const PERMISSION_FLAG_KEYS = new Set([
  "allowMembers",
  "workflow",
  "dispatch",
  "sendDataModel",
  "permissions",
  "skipPermission",
  "inlineCatalogs",
]);

const DATA_ACTION_KEYS = new Set([
  "action",
  "actions",
  "approveAction",
  "rejectAction",
  "completeAction",
  "submitAction",
  "dismissAction",
  "pillAction",
  "replyAction",
  "sendAction",
  "functionCall",
]);

const ACTION_FIELDS = ["action", "approveAction", "rejectAction", "completeAction", "submitAction", "dismissAction"];

// Components that automatically fetch external media on render are rejected in v1 recipes.
const FORBIDDEN_MEDIA_COMPONENTS = new Set(["Image", "Video", "AudioPlayer"]);

// Pure display / formatting / validation @call functions allowed inside recipe expressions.
const ALLOWED_PURE_CALLS = new Set([
  "formatString",
  "formatNumber",
  "formatCurrency",
  "formatDate",
  "pluralize",
  "and",
  "or",
  "not",
  "required",
  "length",
  "numeric",
  "email",
  "@index",
]);

// Explicit user-activated action function calls allowed in v1 recipes (must resolve to public HTTPS URL).
const ALLOWED_ACTION_CALLS = new Set(["openUrl"]);

const FORBIDDEN_EVENT_NAME_RE = /^(?:dispatch|dismiss|resume|trigger)(?:[:_.-].*)?$|workflow/i;
const DANGEROUS_MARKUP_RE = /<\s*\/?\s*(?:script|style|iframe|object|embed|svg|link|meta|base)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]{2,20}\s*=/i;

const RECIPE_ID_RE = /^([a-z0-9][a-z0-9-]{0,31})\/([a-z0-9][a-z0-9-]{0,63})$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function escapePointer(token) {
  return String(token).replace(/~/g, "~0").replace(/\//g, "~1");
}

function joinPointer(base, segment) {
  const seg = escapePointer(segment);
  return base ? `${base}/${seg}` : `/${seg}`;
}

// Object callers bypass the strict text parser. Check descriptors before serialization
// so getters, custom toJSON methods and inherited fields cannot change what was reviewed.
function checkJsonObject(input, basePath) {
  let remaining = A2UI_RECIPE_LIMITS.maxRecipeBytes;
  function walk(value, path, depth) {
    if (--remaining < 0 || depth > 40) return { path, message: "JSON exceeds size or depth limits." };
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
    if (typeof value === "string") {
      remaining -= value.length;
      if (remaining < 0) return { path, message: "JSON exceeds recipe bytes limit." };
      return;
    }
    if (typeof value !== "object") return { path, message: "Expected a JSON value." };
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) {
      return { path, message: "Expected a plain JSON object or array." };
    }
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) return { path, message: "Expected a dense JSON array." };
    for (const key of keys) {
      if (array && key === "length") continue;
      const child = joinPointer(path, key);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || FORBIDDEN_KEYS.has(key) || !desc.enumerable || !("value" in desc)
        || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
        return { path: child, message: "Forbidden or non-JSON property." };
      }
      remaining -= key.length;
      const error = walk(desc.value, child, depth + 1);
      if (error) return error;
    }
  }
  return walk(input, basePath, 0);
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function jsonByteLength(val) {
  return utf8ByteLength(JSON.stringify(val));
}

function maxContainerDepth(value, current = 0) {
  if (value === null || typeof value !== "object") return current;
  if (current > A2UI_RECIPE_LIMITS.maxDataDepth + 2) return current;
  if (Array.isArray(value)) {
    let max = current + 1;
    for (const item of value) {
      const d = maxContainerDepth(item, current + 1);
      if (d > max) max = d;
    }
    return max;
  }
  let max = current + 1;
  for (const key of Object.keys(value)) {
    const d = maxContainerDepth(value[key], current + 1);
    if (d > max) max = d;
  }
  return max;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (value[key] !== undefined) out[key] = canonicalizeValue(value[key]);
  }
  return out;
}

/** Returns deterministic canonical JSON (lexicographically sorted keys) for hashing and storage. */
export function canonicalRecipeJson(envelope) {
  return JSON.stringify(canonicalizeValue(envelope));
}

/** Parses `publisher/slug` or returns null when invalid. */
export function parseRecipeId(id) {
  if (typeof id !== "string") return null;
  const m = RECIPE_ID_RE.exec(id);
  if (!m) return null;
  return { publisher: m[1], slug: m[2], id };
}

export function isBuiltinRecipeId(id) {
  const parsed = parseRecipeId(id);
  return Boolean(parsed && parsed.publisher === "botkins");
}

export function isLocalRecipeId(id) {
  const parsed = parseRecipeId(id);
  return Boolean(parsed && parsed.publisher === "local");
}

/**
 * Strict RFC 8259 JSON parser that rejects duplicate object keys and prototype-pollution keys,
 * reporting JSON Pointer errors.
 */
export function parseRecipeJsonStrict(text) {
  if (typeof text !== "string") {
    return { ok: false, value: null, errors: [{ path: "", message: "Recipe JSON input must be a string." }] };
  }
  if (utf8ByteLength(text) > A2UI_RECIPE_LIMITS.maxRecipeBytes) {
    return {
      ok: false,
      value: null,
      errors: [{ path: "", message: `Recipe JSON exceeds ${A2UI_RECIPE_LIMITS.maxRecipeBytes} bytes.` }],
    };
  }
  const len = text.length;
  let i = 0;
  const errors = [];

  function skipWs() {
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i++;
      else break;
    }
  }

  function parseString(path) {
    if (text[i] !== '"') {
      errors.push({ path, message: `Expected string at offset ${i}.` });
      return null;
    }
    const start = i;
    i++;
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        if (i > len) {
          errors.push({ path, message: "Unterminated escape sequence in string." });
          return null;
        }
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i));
        } catch (err) {
          errors.push({ path, message: `Invalid string literal: ${err?.message || err}` });
          return null;
        }
      }
      if (text.charCodeAt(i) < 0x20) {
        errors.push({ path, message: `Unescaped control character in string at offset ${i}.` });
        return null;
      }
      i++;
    }
    errors.push({ path, message: "Unterminated string literal." });
    return null;
  }

  function parseValue(path, depth) {
    skipWs();
    if (errors.length) return null;
    if (depth > 40) {
      errors.push({ path, message: "JSON nesting depth exceeds safe parser limit." });
      return null;
    }
    if (i >= len) {
      errors.push({ path, message: "Unexpected end of JSON input." });
      return null;
    }
    const ch = text[i];
    if (ch === "{") return parseObject(path, depth + 1);
    if (ch === "[") return parseArray(path, depth + 1);
    if (ch === '"') return parseString(path);
    if (ch === "t" && text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (ch === "f" && text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (ch === "n" && text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (!m) {
        errors.push({ path, message: `Invalid number at offset ${i}.` });
        return null;
      }
      i += m[0].length;
      const num = Number(m[0]);
      if (!Number.isFinite(num)) {
        errors.push({ path, message: `Non-finite number "${m[0]}".` });
        return null;
      }
      return num;
    }
    errors.push({ path, message: `Unexpected token "${ch}" at offset ${i}.` });
    return null;
  }

  function parseObject(path, depth) {
    i++; // '{'
    skipWs();
    const obj = Object.create(null);
    const seen = new Set();
    if (text[i] === "}") {
      i++;
      return Object.assign({}, obj);
    }
    while (i < len) {
      skipWs();
      if (text[i] !== '"') {
        errors.push({ path, message: `Expected object key at offset ${i}.` });
        return null;
      }
      const key = parseString(path);
      if (errors.length) return null;
      const childPath = joinPointer(path, key);
      if (FORBIDDEN_KEYS.has(key)) {
        errors.push({ path: childPath, message: `Forbidden property key "${key}".` });
        return null;
      }
      if (seen.has(key)) {
        errors.push({ path: childPath, message: `Duplicate object key "${key}".` });
        return null;
      }
      seen.add(key);
      skipWs();
      if (text[i] !== ":") {
        errors.push({ path: childPath, message: `Expected ":" after key "${key}".` });
        return null;
      }
      i++;
      const val = parseValue(childPath, depth);
      if (errors.length) return null;
      obj[key] = val;
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return Object.assign({}, obj);
      }
      errors.push({ path, message: `Expected "," or "}" at offset ${i}.` });
      return null;
    }
    errors.push({ path, message: "Unterminated JSON object." });
    return null;
  }

  function parseArray(path, depth) {
    i++; // '['
    skipWs();
    const arr = [];
    if (text[i] === "]") {
      i++;
      return arr;
    }
    let idx = 0;
    while (i < len) {
      const val = parseValue(joinPointer(path, idx), depth);
      if (errors.length) return null;
      arr.push(val);
      idx++;
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        return arr;
      }
      errors.push({ path, message: `Expected "," or "]" at offset ${i}.` });
      return null;
    }
    errors.push({ path, message: "Unterminated JSON array." });
    return null;
  }

  const value = parseValue("", 0);
  if (!errors.length) {
    skipWs();
    if (i < len) {
      errors.push({ path: "", message: `Unexpected trailing characters at offset ${i}.` });
    }
  }
  return errors.length ? { ok: false, value: null, errors } : { ok: true, value, errors: [] };
}

function isPrivateOrLocalIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLocalHost(hostname) {
  if (!hostname || typeof hostname !== "string") return true;
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (!lower) return true;

  // Reject IPv6 literals for private/loopback/link-local/ULA/mapped ranges (and raw IPv6 in general when private).
  if (lower.startsWith("[") || lower.includes(":")) {
    const inner = lower.replace(/^\[|\]$/g, "");
    if (
      inner === "::" ||
      inner === "::1" ||
      inner.startsWith("fc") ||
      inner.startsWith("fd") ||
      inner.startsWith("fe8") ||
      inner.startsWith("fe9") ||
      inner.startsWith("fea") ||
      inner.startsWith("feb") ||
      inner.startsWith("::ffff:") ||
      inner.startsWith("0:0:0:0:0:ffff:")
    ) {
      return true;
    }
    // Check embedded IPv4 suffix if present.
    const lastColon = inner.lastIndexOf(":");
    const tail = lastColon >= 0 ? inner.slice(lastColon + 1) : inner;
    if (tail.includes(".") && isPrivateOrLocalIpv4(tail)) return true;
    // Reject all raw IPv6 addresses in v1 public links for safety unless public routable 2000::/3
    if (!/^[23][0-9a-f]{3}:/i.test(inner)) return true;
    return false;
  }

  // Reject localhost and private/internal TLDs.
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".localdomain") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".lan") ||
    lower.endsWith(".home") ||
    lower.endsWith(".home.arpa") ||
    lower.endsWith(".corp") ||
    lower.endsWith(".intranet")
  ) {
    return true;
  }

  // Reject integer/hex/octal single-token IP obfuscations and single-label internal hostnames.
  if (!lower.includes(".")) return true;
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) return true;

  // Reject dotted octal/hex IP forms (e.g. 0177.0.0.1 or 0x7f.0.0.1).
  if (lower.split(".").every((seg) => /^(0x[0-9a-f]+|\d+)$/i.test(seg))) {
    if (lower.split(".").some((seg) => seg.startsWith("0x") || (seg.length > 1 && seg.startsWith("0")))) {
      return true;
    }
    return isPrivateOrLocalIpv4(lower);
  }

  return false;
}

/**
 * Validates that a URL is an explicit public HTTPS link with no credentials and no private/local host.
 */
export function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (!/^https:\/\/[^/?#]/i.test(trimmed) || /[\\\u0000-\u001f\u007f]/.test(trimmed)) return false;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  // Also reject raw `@` in the authority portion even if empty userinfo (e.g. https://@example.com).
  const afterScheme = trimmed.slice("https://".length);
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return false;
  if (url.hostname.includes("..") || url.hostname.startsWith(".") || isPrivateOrLocalHost(url.hostname)) return false;
  return true;
}

/**
 * Validates a recipe `dataSchema` definition against the safe JSON Schema subset.
 * Rejects `$ref`, arbitrary regex (`pattern`/`patternProperties`), combinators (`oneOf`/`anyOf`/`allOf`/`not`),
 * unknown keywords, and nesting deeper than 12 levels.
 */
export function validateRecipeDataSchema(schema, basePath = "/dataSchema") {
  const errors = [];

  function walk(node, path, depth, isRoot) {
    if (depth > A2UI_RECIPE_LIMITS.maxDataDepth) {
      errors.push({ path, message: `dataSchema nesting depth exceeds limit (${A2UI_RECIPE_LIMITS.maxDataDepth}).` });
      return;
    }
    if (!isPlainObject(node)) {
      errors.push({ path, message: "Schema node must be a JSON object." });
      return;
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_KEYS.has(key)) {
        errors.push({ path: joinPointer(path, key), message: `Forbidden property "${key}".` });
        continue;
      }
      if (!SAFE_SCHEMA_KEYS.has(key)) {
        errors.push({ path: joinPointer(path, key), message: `Unsupported or unsafe dataSchema keyword "${key}".` });
      }
    }
    if (typeof node.type !== "string" || !SAFE_SCHEMA_TYPES.has(node.type)) {
      errors.push({
        path: joinPointer(path, "type"),
        message: `dataSchema.type must be one of: ${[...SAFE_SCHEMA_TYPES].join(", ")}.`,
      });
      return;
    }
    if (isRoot && node.type !== "object") {
      errors.push({ path: joinPointer(path, "type"), message: 'Root dataSchema.type must be "object".' });
    }
    if (node.title !== undefined && typeof node.title !== "string") {
      errors.push({ path: joinPointer(path, "title"), message: "title must be a string." });
    }
    if (node.description !== undefined && typeof node.description !== "string") {
      errors.push({ path: joinPointer(path, "description"), message: "description must be a string." });
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 64) {
        errors.push({ path: joinPointer(path, "enum"), message: "enum must be a non-empty array (max 64 items)." });
      } else {
        for (let idx = 0; idx < node.enum.length; idx++) {
          const v = node.enum[idx];
          if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
            errors.push({ path: joinPointer(joinPointer(path, "enum"), idx), message: "enum values must be scalar primitives." });
          }
        }
      }
    }
    if (node.format !== undefined) {
      if (node.type !== "string" || typeof node.format !== "string" || !SAFE_SCHEMA_FORMATS.has(node.format)) {
        errors.push({
          path: joinPointer(path, "format"),
          message: `format is only supported on string schemas with values: ${[...SAFE_SCHEMA_FORMATS].join(", ")}.`,
        });
      }
    }
    for (const k of ["minLength", "maxLength", "minItems", "maxItems"]) {
      if (node[k] !== undefined && (!Number.isInteger(node[k]) || node[k] < 0)) {
        errors.push({ path: joinPointer(path, k), message: `${k} must be a non-negative integer.` });
      }
    }
    if (node.minLength !== undefined && node.maxLength !== undefined && node.minLength > node.maxLength) {
      errors.push({ path: joinPointer(path, "minLength"), message: "minLength cannot exceed maxLength." });
    }
    if (node.minItems !== undefined && node.maxItems !== undefined && node.minItems > node.maxItems) {
      errors.push({ path: joinPointer(path, "minItems"), message: "minItems cannot exceed maxItems." });
    }
    for (const k of ["minimum", "maximum"]) {
      if (node[k] !== undefined && (typeof node[k] !== "number" || !Number.isFinite(node[k]))) {
        errors.push({ path: joinPointer(path, k), message: `${k} must be a finite number.` });
      }
    }
    if (node.minimum !== undefined && node.maximum !== undefined && node.minimum > node.maximum) {
      errors.push({ path: joinPointer(path, "minimum"), message: "minimum cannot exceed maximum." });
    }

    if (node.type === "object") {
      if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
        errors.push({ path: joinPointer(path, "additionalProperties"), message: "additionalProperties must be a boolean." });
      }
      if (node.properties !== undefined) {
        if (!isPlainObject(node.properties)) {
          errors.push({ path: joinPointer(path, "properties"), message: "properties must be an object." });
        } else {
          for (const [propName, propSchema] of Object.entries(node.properties)) {
            if (FORBIDDEN_KEYS.has(propName)) {
              errors.push({ path: joinPointer(joinPointer(path, "properties"), propName), message: `Forbidden property name "${propName}".` });
              continue;
            }
            walk(propSchema, joinPointer(joinPointer(path, "properties"), propName), depth + 1, false);
          }
        }
      }
      if (node.required !== undefined) {
        if (!Array.isArray(node.required) || !node.required.every((r) => typeof r === "string" && r.length > 0)) {
          errors.push({ path: joinPointer(path, "required"), message: "required must be an array of non-empty strings." });
        }
      }
    } else if (node.type === "array") {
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

/**
 * Validates a data object (`sampleData` or live `dataModel`) against a recipe's safe `dataSchema`,
 * enforcing size/depth limits, forbidden data-supplied action descriptors, and JSON Pointer error paths.
 * Never substitutes `sampleData` for missing fields.
 */
export function validateRecipeData(dataSchema, data, opts = {}) {
  const basePath = typeof opts.basePath === "string" ? opts.basePath : "";
  const errors = [];
  const objectError = checkJsonObject(data, basePath);
  if (objectError) return { valid: false, errors: [objectError] };

  if (!isPlainObject(data)) {
    return { valid: false, errors: [{ path: basePath || "/", message: "Data model must be a JSON object." }] };
  }
  const bytes = jsonByteLength(data);
  if (bytes > A2UI_RECIPE_LIMITS.maxDataModelBytes) {
    errors.push({
      path: basePath || "/",
      message: `Data model exceeds ${A2UI_RECIPE_LIMITS.maxDataModelBytes} bytes (${bytes} bytes).`,
    });
  }
  const depth = maxContainerDepth(data);
  if (depth > A2UI_RECIPE_LIMITS.maxDataDepth) {
    errors.push({
      path: basePath || "/",
      message: `Data model nesting depth (${depth}) exceeds limit (${A2UI_RECIPE_LIMITS.maxDataDepth}).`,
    });
  }

  function walkData(schema, val, path) {
    if (!isPlainObject(schema)) return;
    const expected = schema.type;

    if (expected === "object") {
      if (!isPlainObject(val)) {
        errors.push({ path: path || "/", message: "Expected object." });
        return;
      }
      const props = isPlainObject(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const reqKey of required) {
        if (!Object.hasOwn(val, reqKey) || val[reqKey] === undefined) {
          errors.push({ path: joinPointer(path, reqKey), message: `Missing required property "${reqKey}".` });
        }
      }
      for (const [k, childVal] of Object.entries(val)) {
        const childPath = joinPointer(path, k);
        if (FORBIDDEN_KEYS.has(k)) {
          errors.push({ path: childPath, message: `Forbidden property "${k}".` });
          continue;
        }
        if (PERMISSION_FLAG_KEYS.has(k)) {
          errors.push({ path: childPath, message: `Forbidden permission flag "${k}" in data.` });
          continue;
        }
        if (DATA_ACTION_KEYS.has(k) && (isPlainObject(childVal) || Array.isArray(childVal))) {
          errors.push({ path: childPath, message: `Data-supplied action descriptor "${k}" is forbidden.` });
          continue;
        }
        if (Object.hasOwn(props, k)) {
          walkData(props[k], childVal, childPath);
        } else if (schema.additionalProperties === false) {
          errors.push({ path: childPath, message: `Unexpected property "${k}".` });
        } else {
          scanUntypedDataSafety(childVal, childPath);
        }
      }
      return;
    }

    if (expected === "array") {
      if (!Array.isArray(val)) {
        errors.push({ path: path || "/", message: "Expected array." });
        return;
      }
      if (schema.minItems !== undefined && val.length < schema.minItems) {
        errors.push({ path: path || "/", message: `Array must have at least ${schema.minItems} item(s).` });
      }
      if (schema.maxItems !== undefined && val.length > schema.maxItems) {
        errors.push({ path: path || "/", message: `Array exceeds maxItems (${schema.maxItems}).` });
      }
      for (let idx = 0; idx < val.length; idx++) {
        walkData(schema.items, val[idx], joinPointer(path, idx));
      }
      return;
    }

    if (expected === "string") {
      if (typeof val !== "string") {
        errors.push({ path: path || "/", message: "Expected string." });
        return;
      }
      if (schema.minLength !== undefined && val.length < schema.minLength) {
        errors.push({ path: path || "/", message: `String length must be at least ${schema.minLength}.` });
      }
      if (schema.maxLength !== undefined && val.length > schema.maxLength) {
        errors.push({ path: path || "/", message: `String length exceeds maxLength (${schema.maxLength}).` });
      }
      if (schema.enum !== undefined && !schema.enum.includes(val)) {
        errors.push({ path: path || "/", message: `Value "${val}" must be one of: ${schema.enum.join(", ")}.` });
      }
      if (DANGEROUS_MARKUP_RE.test(val)) {
        errors.push({ path: path || "/", message: "HTML, script, or unsafe URI markup is not allowed." });
      }
      if (schema.format === "uri") {
        if (!isSafePublicHttpsUrl(val)) {
          errors.push({ path: path || "/", message: "URI must be a public HTTPS URL without credentials or private/local hosts." });
        }
      } else if (schema.format === "date" && !DATE_RE.test(val)) {
        errors.push({ path: path || "/", message: 'String must match YYYY-MM-DD date format.' });
      } else if (schema.format === "date-time" && !DATETIME_RE.test(val)) {
        errors.push({ path: path || "/", message: "String must match ISO 8601 date-time format." });
      }
      return;
    }

    if (expected === "number" || expected === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        errors.push({ path: path || "/", message: `Expected ${expected}.` });
        return;
      }
      if (expected === "integer" && !Number.isInteger(val)) {
        errors.push({ path: path || "/", message: "Expected integer." });
      }
      if (schema.minimum !== undefined && val < schema.minimum) {
        errors.push({ path: path || "/", message: `Number must be >= ${schema.minimum}.` });
      }
      if (schema.maximum !== undefined && val > schema.maximum) {
        errors.push({ path: path || "/", message: `Number must be <= ${schema.maximum}.` });
      }
      if (schema.enum !== undefined && !schema.enum.includes(val)) {
        errors.push({ path: path || "/", message: `Value ${val} must be one of: ${schema.enum.join(", ")}.` });
      }
      return;
    }

    if (expected === "boolean") {
      if (typeof val !== "boolean") {
        errors.push({ path: path || "/", message: "Expected boolean." });
        return;
      }
      if (schema.enum !== undefined && !schema.enum.includes(val)) {
        errors.push({ path: path || "/", message: `Value ${val} is not in enum.` });
      }
    }
  }

  function scanUntypedDataSafety(val, path) {
    if (typeof val === "string") {
      if (DANGEROUS_MARKUP_RE.test(val)) {
        errors.push({ path, message: "HTML, script, or unsafe URI markup is not allowed." });
      }
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => scanUntypedDataSafety(item, joinPointer(path, idx)));
      return;
    }
    if (isPlainObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        const cp = joinPointer(path, k);
        if (FORBIDDEN_KEYS.has(k)) {
          errors.push({ path: cp, message: `Forbidden property "${k}".` });
          continue;
        }
        if (PERMISSION_FLAG_KEYS.has(k)) {
          errors.push({ path: cp, message: `Forbidden permission flag "${k}" in data.` });
          continue;
        }
        if (DATA_ACTION_KEYS.has(k) && (isPlainObject(v) || Array.isArray(v))) {
          errors.push({ path: cp, message: `Data-supplied action descriptor "${k}" is forbidden.` });
          continue;
        }
        scanUntypedDataSafety(v, cp);
      }
    }
  }

  walkData(dataSchema, data, basePath);
  return { valid: errors.length === 0, errors };
}

function collectRecipeChildRefs(c) {
  const refs = [];
  if (typeof c.child === "string") refs.push(c.child);
  if (Array.isArray(c.children)) {
    for (const cid of c.children) if (typeof cid === "string") refs.push(cid);
  } else if (isPlainObject(c.children) && typeof c.children.componentId === "string") {
    refs.push(c.children.componentId);
  }
  if (Array.isArray(c.tabs)) {
    for (const tab of c.tabs) {
      if (isPlainObject(tab) && typeof tab.child === "string") refs.push(tab.child);
    }
  }
  if (c.component === "CardDeck" && Array.isArray(c.steps)) {
    for (const step of c.steps) {
      if (isPlainObject(step) && typeof step.child === "string") refs.push(step.child);
    }
  }
  if (typeof c.trigger === "string") refs.push(c.trigger);
  if (typeof c.content === "string") refs.push(c.content);
  return refs;
}

// Keep validation, URL resolution and transition lookup on the same static action slots.
function eachRecipeAction(comp, visit) {
  function slot(owner, field, prefix = "") {
    if (owner?.[field] !== undefined) visit(owner[field], prefix + field);
  }
  function rows(list, fn) {
    if (Array.isArray(list)) list.forEach(fn);
  }
  for (const key of ACTION_FIELDS) slot(comp, key);
  rows(comp.actions, (entry, i) => slot(entry, "action", `actions/${i}/`));
  if (comp.component === "Checklist") rows(comp.items, (item, i) => {
    slot(item, "action", `items/${i}/`);
    slot(item, "pillAction", `items/${i}/`);
  });
  if (comp.component === "TriageList") rows(comp.items, (item, i) => {
    slot(item, "replyAction", `items/${i}/`);
    slot(item?.reply, "sendAction", `items/${i}/reply/`);
    rows(item?.actions, (entry, j) => slot(entry, "action", `items/${i}/actions/${j}/`));
  });
  if (comp.component === "ControlGrid") {
    for (const key of ["tiles", "scenes"]) rows(comp[key], (item, i) => slot(item, "action", `${key}/${i}/`));
  }
}

function validateComponentSafety(comp, compPath, errors) {
  // Catalog restriction: Basic + Botkins catalogs only.
  if (
    comp["@catalogId"] !== undefined &&
    comp["@catalogId"] !== A2UI_BASIC_CATALOG_ID &&
    comp["@catalogId"] !== A2UI_BOTKINS_CATALOG_ID
  ) {
    errors.push({
      path: joinPointer(compPath, "@catalogId"),
      message: `Recipes may only reference Basic or Botkins catalogs (got "${comp["@catalogId"]}").`,
    });
  }

  // Reject automatic third-party media fetch components in v1 recipes.
  if (FORBIDDEN_MEDIA_COMPONENTS.has(comp.component)) {
    errors.push({
      path: joinPointer(compPath, "component"),
      message: `Component "${comp.component}" is forbidden in v1 recipes (no automatic third-party image, poster, or audio fetches).`,
    });
  }

  // Reject dynamic/data-supplied action descriptors on components.
  const actionPaths = new Set();
  eachRecipeAction(comp, (action, field) => {
    const path = `${compPath}/${field}`;
    actionPaths.add(path);
    validateRecipeAction(action, path, errors);
  });

  // Walk all expression trees for forbidden @call functions, RPC payloads, HTML/JS/CSS markup, and permission keys.
  function scanExpressions(val, path, inActionFunctionCall = false) {
    if (typeof val === "string") {
      if (DANGEROUS_MARKUP_RE.test(val)) {
        errors.push({ path, message: "HTML, script, CSS, or unsafe URI markup is forbidden in recipes." });
      }
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => scanExpressions(item, joinPointer(path, idx), false));
      return;
    }
    if (!isPlainObject(val)) return;

    if ("@call" in val) {
      const fn = val["@call"];
      if (typeof fn !== "string") {
        errors.push({ path: joinPointer(path, "@call"), message: "@call function name must be a static string." });
        return;
      }
      const allowed = inActionFunctionCall
        ? ALLOWED_ACTION_CALLS.has(fn)
        : ALLOWED_PURE_CALLS.has(fn);
      if (!allowed) {
        errors.push({
          path: joinPointer(path, "@call"),
          message: `Function "${fn}" is not permitted in v1 recipes.`,
        });
      }
      if (val.args !== undefined && !isPlainObject(val.args)) {
        errors.push({ path: joinPointer(path, "args"), message: "@call args must be an object." });
      }
    }

    for (const [k, v] of Object.entries(val)) {
      const cp = joinPointer(path, k);
      if (FORBIDDEN_KEYS.has(k)) {
        errors.push({ path: cp, message: `Forbidden property "${k}".` });
        continue;
      }
      if (PERMISSION_FLAG_KEYS.has(k)) {
        errors.push({ path: cp, message: `Permission flag "${k}" is forbidden in recipes.` });
        continue;
      }
      if (k === "callRendererFunction" || k === "callAgentFunction" || k === "rendererFunctionResponse" || k === "agentFunctionResponse") {
        errors.push({ path: cp, message: `RPC payload "${k}" is forbidden in recipes.` });
        continue;
      }
      if (k === "actions" && !Array.isArray(v)) {
        errors.push({ path: cp, message: "Declare static action entries instead of binding an actions array." });
      }
      if (DATA_ACTION_KEYS.has(k) && k !== "actions" && k !== "functionCall" && !actionPaths.has(cp) && isPlainObject(v)) {
        errors.push({ path: cp, message: "Unexpected nested action descriptor." });
      }
      scanExpressions(v, cp, k === "functionCall" && actionPaths.has(path));
    }
  }

  scanExpressions(comp, compPath);
}

function validateRecipeAction(action, path, errors) {
  if (!isPlainObject(action)) {
    errors.push({ path, message: "Action must be a static object." });
    return;
  }
  if ("@path" in action || "@call" in action) {
    errors.push({ path, message: "Data-supplied action descriptors are forbidden in recipes." });
    return;
  }
  for (const key of Object.keys(action)) {
    if (key !== "event" && key !== "functionCall") {
      errors.push({ path: joinPointer(path, key), message: `Unknown action property "${key}".` });
    }
  }
  if (action.functionCall !== undefined && action.event !== undefined) {
    errors.push({ path, message: "Action must declare either event or functionCall, not both." });
    return;
  }
  if (action.functionCall !== undefined) {
    if (!isPlainObject(action.functionCall)) {
      errors.push({ path: joinPointer(path, "functionCall"), message: "action.functionCall must be an object." });
      return;
    }
    const fn = action.functionCall["@call"];
    if (typeof fn !== "string" || !ALLOWED_ACTION_CALLS.has(fn)) {
      errors.push({
        path: joinPointer(joinPointer(path, "functionCall"), "@call"),
        message: `Only explicit user-activated "openUrl" function calls are allowed in v1 recipes (got "${String(fn)}").`,
      });
    }
    if (fn === "openUrl") {
      const urlVal = action.functionCall.args?.url;
      if (Object.keys(action.functionCall).some(k => !["@call", "catalogId", "args"].includes(k))
        || !isPlainObject(action.functionCall.args) || Object.keys(action.functionCall.args).length !== 1
        || !(typeof urlVal === "string" || (isPlainObject(urlVal) && ("@path" in urlVal || "@call" in urlVal)))) {
        errors.push({ path, message: "openUrl requires a single URL argument." });
      }
      if (typeof urlVal === "string" && !isSafePublicHttpsUrl(urlVal)) {
        errors.push({
          path: joinPointer(joinPointer(joinPointer(path, "functionCall"), "args"), "url"),
          message: "openUrl target must be a public HTTPS URL without credentials or private/local hosts.",
        });
      }
    }
    return;
  }
  if (action.event !== undefined) {
    if (!isPlainObject(action.event)) {
      errors.push({ path: joinPointer(path, "event"), message: "action.event must be an object." });
      return;
    }
    if (Object.keys(action.event).some(key => !["name", "context", "userMessage"].includes(key))) {
      errors.push({ path: joinPointer(path, "event"), message: "Unknown event property." });
    }
    const name = action.event.name;
    if (typeof name !== "string" || !name.trim()) {
      errors.push({
        path: joinPointer(joinPointer(path, "event"), "name"),
        message: "action.event.name must be a static non-empty string.",
      });
      return;
    }
    if (FORBIDDEN_EVENT_NAME_RE.test(name.trim())) {
      errors.push({
        path: joinPointer(joinPointer(path, "event"), "name"),
        message: `Workflow or dispatch action "${name}" is forbidden in recipes.`,
      });
    }
    if (action.event.userMessage !== undefined && typeof action.event.userMessage !== "string") {
      errors.push({
        path: joinPointer(joinPointer(path, "event"), "userMessage"),
        message: "action.event.userMessage must be a static string.",
      });
    }
    if (action.event.context !== undefined) {
      if (!isPlainObject(action.event.context)) {
        errors.push({
          path: joinPointer(joinPointer(path, "event"), "context"),
          message: "action.event.context must be an object.",
        });
      } else {
        for (const [ck, cv] of Object.entries(action.event.context)) {
          if (DATA_ACTION_KEYS.has(ck) && (isPlainObject(cv) || Array.isArray(cv))) {
            errors.push({
              path: joinPointer(joinPointer(joinPointer(path, "event"), "context"), ck),
              message: `Nested action descriptor "${ck}" is forbidden in action.event.context.`,
            });
          }
        }
      }
    }
    return;
  }
  errors.push({ path, message: "Action must declare a static event or openUrl functionCall." });
}

function resolvePointerWithScope(pointer, scopePath) {
  if (typeof pointer !== "string") return "";
  if (pointer.startsWith("/")) return pointer;
  const cleanScope = (scopePath || "").replace(/\/$/, "");
  return `${cleanScope}/${pointer}`;
}

/**
 * Walks the recipe's component tree against a concrete `dataModel`, checking resolved values
 * (including nested list template items, Banner stats/segments, and resolved `openUrl` targets).
 */
export function validateRecipePostResolution(components, dataModel, opts = {}) {
  const baseDataPath = typeof opts.baseDataPath === "string" ? opts.baseDataPath : "";
  const errors = [];
  const byId = new Map();
  for (const c of components) byId.set(c.id, c);

  function checkActionResolved(action, compPath, ctx) {
    if (!isPlainObject(action)) return;
    if (isPlainObject(action.functionCall) && action.functionCall["@call"] === "openUrl") {
      const urlExpr = action.functionCall.args?.url;
      const resolvedUrl = resolveDynamicString(urlExpr, dataModel, ctx);
      const dataPtr = isPlainObject(urlExpr) && typeof urlExpr["@path"] === "string"
        ? resolvePointerWithScope(urlExpr["@path"], ctx.scopePath)
        : "";
      const errPath = dataPtr ? `${baseDataPath}${dataPtr}` : `${compPath}/functionCall/args/url`;
      if (!isSafePublicHttpsUrl(resolvedUrl)) {
        errors.push({
          path: errPath,
          message: `Resolved openUrl value "${resolvedUrl}" must be a public HTTPS URL without credentials or private/local hosts.`,
        });
      }
    }
  }

  function checkResolvedString(expr, fallbackPath, ctx) {
    if (expr === undefined) return;
    const resolved = resolveDynamicString(expr, dataModel, ctx);
    if (DANGEROUS_MARKUP_RE.test(resolved)) {
      const dataPtr = isPlainObject(expr) && typeof expr["@path"] === "string"
        ? resolvePointerWithScope(expr["@path"], ctx.scopePath)
        : "";
      errors.push({
        path: dataPtr ? `${baseDataPath}${dataPtr}` : fallbackPath,
        message: "Resolved string contains disallowed HTML, script, or unsafe URI markup.",
      });
    }
  }

  // Bound repeated references and nested list templates. Never silently skip an unchecked URL.
  let visits = 0;
  function visit(id, ctx = { scopePath: "", itemIndex: undefined }, depth = 0) {
    if (++visits > 15000) {
      if (visits === 15001) errors.push({ path: "/components", message: "Too many expanded component references." });
      return;
    }
    if (depth > 24) {
      errors.push({ path: "/components", message: "Component nesting depth exceeds 24." });
      return;
    }
    const comp = byId.get(id);
    if (!comp) return;
    const compPath = `/components/${comp.id}`;

    // Check resolved strings on common text-bearing props.
    for (const k of ["text", "title", "subtitle", "label", "expandedLabel", "eyebrow", "meta", "value", "delta", "note", "heroValue", "heroSubtitle", "summary", "badge"]) {
      if (comp[k] !== undefined) checkResolvedString(comp[k], joinPointer(compPath, k), ctx);
    }

    // Check resolved openUrl actions.
    eachRecipeAction(comp, (action, path) => checkActionResolved(action, `${compPath}/${path}`, ctx));

    // Validate resolved Banner stats & segments.
    if (comp.component === "Banner") {
      if (comp.stats !== undefined) {
        const statsPtr = isPlainObject(comp.stats) && typeof comp.stats["@path"] === "string"
          ? resolvePointerWithScope(comp.stats["@path"], ctx.scopePath)
          : "";
        const statsPath = statsPtr ? `${baseDataPath}${statsPtr}` : joinPointer(compPath, "stats");
        const resolvedStats = resolveDynamicValue(comp.stats, dataModel, ctx);
        if (!Array.isArray(resolvedStats)) {
          errors.push({ path: statsPath, message: "Resolved Banner.stats must be an array." });
        } else {
          if (resolvedStats.length > 3) {
            errors.push({ path: statsPath, message: `Resolved Banner.stats exceeds maximum of 3 items (${resolvedStats.length}).` });
          }
          resolvedStats.forEach((st, idx) => {
            const sp = joinPointer(statsPath, idx);
            if (!isPlainObject(st)) {
              errors.push({ path: sp, message: "Banner stat item must be an object." });
              return;
            }
            checkResolvedString(st.value, joinPointer(sp, "value"), ctx);
            checkResolvedString(st.label, joinPointer(sp, "label"), ctx);
          });
        }
      }
      if (comp.segments !== undefined) {
        const segPtr = isPlainObject(comp.segments) && typeof comp.segments["@path"] === "string"
          ? resolvePointerWithScope(comp.segments["@path"], ctx.scopePath)
          : "";
        const segPath = segPtr ? `${baseDataPath}${segPtr}` : joinPointer(compPath, "segments");
        const resolvedSegs = resolveDynamicValue(comp.segments, dataModel, ctx);
        if (!Array.isArray(resolvedSegs)) {
          errors.push({ path: segPath, message: "Resolved Banner.segments must be an array." });
        } else {
          if (resolvedSegs.length > 32) {
            errors.push({ path: segPath, message: "Resolved Banner.segments exceeds maximum of 32 items." });
          }
          resolvedSegs.forEach((seg, idx) => {
            const sp = joinPointer(segPath, idx);
            if (!isPlainObject(seg)) {
              errors.push({ path: sp, message: "Banner segment must be an object." });
              return;
            }
            if (typeof seg.startPct !== "number" || !Number.isFinite(seg.startPct) || seg.startPct < 0 || seg.startPct > 100) {
              errors.push({ path: joinPointer(sp, "startPct"), message: "Banner segment startPct must be between 0 and 100." });
            }
            if (typeof seg.widthPct !== "number" || !Number.isFinite(seg.widthPct) || seg.widthPct < 0 || seg.widthPct > 100) {
              errors.push({ path: joinPointer(sp, "widthPct"), message: "Banner segment widthPct must be between 0 and 100." });
            }
            if (typeof seg.tone !== "string" || !A2UI_BANNER_SEGMENT_TONES.has(seg.tone)) {
              errors.push({ path: joinPointer(sp, "tone"), message: `Invalid Banner segment tone "${String(seg.tone)}".` });
            }
            if (seg.label !== undefined) checkResolvedString(seg.label, joinPointer(sp, "label"), ctx);
          });
        }
      }
    }

    // Validate resolved QuestionCard questions & options.
    if (comp.component === "QuestionCard" && comp.questions !== undefined) {
      const qPtr = isPlainObject(comp.questions) && typeof comp.questions["@path"] === "string"
        ? resolvePointerWithScope(comp.questions["@path"], ctx.scopePath)
        : "";
      const qPath = qPtr ? `${baseDataPath}${qPtr}` : joinPointer(compPath, "questions");
      const resolvedQuestions = resolveDynamicValue(comp.questions, dataModel, ctx);
      if (!Array.isArray(resolvedQuestions) || resolvedQuestions.length < 1) {
        errors.push({ path: qPath, message: "Resolved QuestionCard.questions must be a non-empty array." });
      } else {
        if (resolvedQuestions.length > 12) {
          errors.push({ path: qPath, message: `Resolved QuestionCard.questions exceeds maximum of 12 items (${resolvedQuestions.length}).` });
        }
        resolvedQuestions.forEach((q, qIdx) => {
          const qp = joinPointer(qPath, qIdx);
          if (!isPlainObject(q)) {
            errors.push({ path: qp, message: "QuestionCard question must be an object." });
            return;
          }
          if (typeof q.id !== "string" || !q.id.trim()) {
            errors.push({ path: joinPointer(qp, "id"), message: "QuestionCard question requires a non-empty id." });
          }
          checkResolvedString(q.prompt, joinPointer(qp, "prompt"), ctx);
          if (q.description !== undefined) checkResolvedString(q.description, joinPointer(qp, "description"), ctx);
          if (q.customPlaceholder !== undefined) checkResolvedString(q.customPlaceholder, joinPointer(qp, "customPlaceholder"), ctx);
          if (!Array.isArray(q.options) || q.options.length < 1 || q.options.length > 9) {
            errors.push({ path: joinPointer(qp, "options"), message: "QuestionCard question options must contain 1 to 9 items." });
          } else {
            q.options.forEach((opt, oIdx) => {
              const op = joinPointer(joinPointer(qp, "options"), oIdx);
              if (!isPlainObject(opt)) {
                errors.push({ path: op, message: "QuestionCard option must be an object." });
                return;
              }
              if (typeof opt.id !== "string" || !opt.id.trim()) {
                errors.push({ path: joinPointer(op, "id"), message: "QuestionCard option requires a non-empty id." });
              }
              checkResolvedString(opt.label, joinPointer(op, "label"), ctx);
              if (opt.description !== undefined) checkResolvedString(opt.description, joinPointer(op, "description"), ctx);
              if (opt.badge !== undefined) checkResolvedString(opt.badge, joinPointer(op, "badge"), ctx);
            });
          }
        });
      }
    }

    // Validate resolved nested collection items (ScheduleStrip, Checklist, OptionList, CompareCards, SlotGrid, TriageList, QuestionCard).
    for (const listProp of ["items", "options", "days", "steps", "tiles", "rows", "questions"]) {
      if (comp[listProp] === undefined) continue;
      if (!isPlainObject(comp[listProp]) || !("@path" in comp[listProp] || "@call" in comp[listProp])) continue;
      const listPtr = typeof comp[listProp]["@path"] === "string"
        ? resolvePointerWithScope(comp[listProp]["@path"], ctx.scopePath)
        : "";
      const listPath = listPtr ? `${baseDataPath}${listPtr}` : joinPointer(compPath, listProp);
      const resolvedList = resolveDynamicValue(comp[listProp], dataModel, ctx);
      if (Array.isArray(resolvedList)) {
        resolvedList.forEach((item, idx) => {
          const itemPath = joinPointer(listPath, idx);
          if (isPlainObject(item)) {
            for (const [k, v] of Object.entries(item)) {
              if (DATA_ACTION_KEYS.has(k) && (isPlainObject(v) || Array.isArray(v))) {
                errors.push({
                  path: joinPointer(itemPath, k),
                  message: `Data-supplied action descriptor "${k}" in nested list item is forbidden.`,
                });
              }
              if (typeof v === "string" && DANGEROUS_MARKUP_RE.test(v)) {
                errors.push({
                  path: joinPointer(itemPath, k),
                  message: "Nested list item string contains disallowed HTML, script, or unsafe URI markup.",
                });
              }
              if ((k === "url" || k === "href" || k === "link") && typeof v === "string" && v.trim() !== "") {
                if (!isSafePublicHttpsUrl(v)) {
                  errors.push({
                    path: joinPointer(itemPath, k),
                    message: `Nested list item URL "${v}" must be a public HTTPS URL without credentials or private/local hosts.`,
                  });
                }
              }
            }
          }
        });
      }
    }

    // Traverse children, including List/Row/Column/Collapsible template bindings.
    if (typeof comp.child === "string") visit(comp.child, ctx, depth + 1);
    if (Array.isArray(comp.children)) {
      for (const cid of comp.children) visit(cid, ctx, depth + 1);
    } else if (isPlainObject(comp.children) && typeof comp.children.path === "string" && typeof comp.children.componentId === "string") {
      const arr = getDataAtPointer(dataModel, comp.children.path, ctx.scopePath || "");
      if (Array.isArray(arr)) {
        const base = resolvePointerWithScope(comp.children.path, ctx.scopePath).replace(/\/$/, "");
        arr.forEach((_, idx) => {
          visit(comp.children.componentId, { scopePath: `${base}/${idx}`, itemIndex: idx }, depth + 1);
        });
      }
    }
    if (Array.isArray(comp.tabs)) {
      for (const tab of comp.tabs) {
        if (isPlainObject(tab) && typeof tab.child === "string") visit(tab.child, ctx, depth + 1);
      }
    }
    if (comp.component === "CardDeck" && Array.isArray(comp.steps)) {
      for (const step of comp.steps) {
        if (isPlainObject(step) && typeof step.child === "string") visit(step.child, ctx, depth + 1);
      }
    }
    if (typeof comp.trigger === "string") visit(comp.trigger, ctx, depth + 1);
    if (typeof comp.content === "string") visit(comp.content, ctx, depth + 1);
  }

  visit("root");
  return { valid: errors.length === 0, errors };
}

// These are literal display values only. The catalog checks the type and variant
// for the particular component. In particular, never patch a form's value binding.
const STUDIO_DISPLAY = new Set([
  "text", "title", "subtitle", "label", "note", "summary", "delta", "valueLabel", "badge",
  "badgeTone", "tone", "eyebrow", "meta", "heroValue", "heroSubtitle", "expandedLabel", "emptyText",
]);
const STUDIO_EVENT = /^[a-z][a-z0-9_.:-]{0,127}$/;

function validateStudio(studio, components, errors, legacyComponentIds) {
  const fail = (path, message) => errors.push({ path, message });
  function record(value, path, allowed) {
    if (!isPlainObject(value)) {
      fail(path, "Expected an object.");
      return false;
    }
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) fail(joinPointer(path, key), "Unknown Studio property.");
    }
    return true;
  }
  if (!record(studio, "/studio", ["states", "transitions", "conditions"])) return;
  function entries(key, max) {
    const list = studio[key];
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > max) {
      fail(`/studio/${key}`, `Expected an array of at most ${max} entries.`);
      return [];
    }
    return list;
  }
  const byId = new Map(components.map((c) => [c.id, c]));
  const events = new Map();
  components.forEach((c, index) => {
    if (FORBIDDEN_KEYS.has(c.id)) fail(`/components/${index}/id`, "Reserved component ID.");
    const names = new Set();
    function add(action, field) {
      if (!action?.event) return;
      const name = action.event.name;
      if (!STUDIO_EVENT.test(name) || FORBIDDEN_KEYS.has(name)) {
        fail(`/components/${index}/${field}/event/name`, "Expected a lowercase event identifier.");
      }
      names.add(name);
    }
    eachRecipeAction(c, add);
    events.set(c.id, names);
  });

  const ids = new Set();
  entries("states", 32).forEach((state, index) => {
    const path = `/studio/states/${index}`;
    if (!record(state, path, ["id", "label", "patch"])) return;
    if (typeof state.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(state.id) || FORBIDDEN_KEYS.has(state.id) || ids.has(state.id)) {
      fail(`${path}/id`, "Expected a unique state identifier (1-64 letters, digits, underscores or hyphens).");
    } else ids.add(state.id);
    if (typeof state.label !== "string" || !state.label.trim() || state.label.length > 120 || DANGEROUS_MARKUP_RE.test(state.label)) {
      fail(`${path}/label`, "Expected a plain state label (1-120 characters).");
    }
    if (!isPlainObject(state.patch)) return fail(`${path}/patch`, "Expected a component patch map.");
    for (const [id, patch] of Object.entries(state.patch)) {
      const target = byId.get(id);
      const pp = joinPointer(`${path}/patch`, id);
      if (!target || !isPlainObject(patch)) {
        fail(pp, "Expected an object patch for an existing component.");
        continue;
      }
      for (const [key, value] of Object.entries(patch)) {
        const display = STUDIO_DISPLAY.has(key)
          || (key === "value" && ["Metric", "Progress", "HeroArtifact"].includes(target.component))
          || (key === "variant" && ["Text", "Button", "HeroArtifact"].includes(target.component));
        if (!display || !(typeof value === "string" || Number.isFinite(value))) {
          fail(joinPointer(pp, key), "Only literal display properties may change in a state.");
        } else if (typeof value === "string" && DANGEROUS_MARKUP_RE.test(value)) {
          fail(joinPointer(pp, key), "Unsafe markup in state value.");
        }
      }
      try {
        validateA2uiComponent({ ...target, ...patch }, index, { surfaceCatalogId: A2UI_BOTKINS_CATALOG_ID, legacyComponentIds });
      } catch (err) {
        fail(pp, err.message);
      }
    }
  });

  const pairs = new Set();
  entries("transitions", 150).forEach((t, index) => {
    const path = `/studio/transitions/${index}`;
    if (!record(t, path, ["source", "event", "to"])) return;
    if (!byId.has(t.source)) fail(`${path}/source`, "Unknown source component.");
    else if (!events.get(t.source).has(t.event)) fail(`${path}/event`, "Source does not declare this event.");
    if (!ids.has(t.to)) fail(`${path}/to`, "Unknown target state.");
    const pair = JSON.stringify([t.source, t.event]);
    if (pairs.has(pair)) fail(path, "Duplicate source and event transition.");
    pairs.add(pair);
  });
  entries("conditions", 150).forEach((c, index) => {
    const path = `/studio/conditions/${index}`;
    if (!record(c, path, ["component", "path", "op", "value"])) return;
    if (c.component === "root" || !byId.has(c.component)) fail(`${path}/component`, "Expected an existing non-root component.");
    if (typeof c.path !== "string" || !c.path.startsWith("/") || c.path.length > 512 || /~(?![01])|[\u0000-\u001f]/.test(c.path)
      || c.path.slice(1).split("/").some((s) => !s || FORBIDDEN_KEYS.has(s))) {
      fail(`${path}/path`, "Expected a safe absolute JSON pointer.");
    }
    if (!["equals", "present", "truthy"].includes(c.op)) fail(`${path}/op`, "Unknown condition operator.");
    if (c.op === "equals" && c.value === undefined) fail(`${path}/value`, "Equality requires a scalar value.");
    if (c.value !== undefined && c.value !== null && typeof c.value !== "boolean" && !Number.isFinite(c.value)
      && (typeof c.value !== "string" || DANGEROUS_MARKUP_RE.test(c.value))) fail(`${path}/value`, "Expected a safe scalar value.");
  });
}

/** For an already validated recipe, after the host accepts an event from a visible source. */
export function recipeStudioTransition(recipe, source, event) {
  return recipe.studio?.transitions?.find((t) => t.source === source && t.event === event)?.to ?? null;
}

function resolveValidatedStudio(recipe, data, stateId) {
  const state = stateId == null || stateId === "" ? null : recipe.studio?.states?.find((s) => s.id === stateId);
  if (state === undefined) throw new Error("Unknown Studio state.");
  if (!state && !recipe.studio?.conditions?.length) return recipe.components;
  const hidden = new Set();
  for (const c of recipe.studio?.conditions ?? []) {
    const value = getDataAtPointer(data, c.path);
    const visible = c.op === "equals" ? value === c.value : c.op === "present" ? value != null : Boolean(value);
    if (!visible) hidden.add(c.component);
  }
  // Work on the validator's private copy. Resolve required edges bottom up, then
  // walk from root again: a hidden parent can orphan nodes shared by visible parents.
  const byId = new Map(recipe.components.map((c) => [c.id, c]));
  const done = new Set();
  function visible(id) {
    if (hidden.has(id)) return false;
    if (done.has(id)) return true;
    done.add(id);
    const c = byId.get(id);
    if (state && Object.hasOwn(state.patch, id)) Object.assign(c, state.patch[id]);
    if (c.child && !visible(c.child)) {
      if (["TaskCard", "ApprovalCard"].includes(c.component) || c.children) delete c.child;
      else hidden.add(id);
    }
    if ((c.trigger && !visible(c.trigger)) || (c.content && !visible(c.content))) hidden.add(id);
    if (Array.isArray(c.children)) c.children = c.children.filter(visible);
    else if (c.children && !visible(c.children.componentId)) c.children = [];
    if (c.tabs) {
      c.tabs = c.tabs.filter((tab) => visible(tab.child));
      if (!c.tabs.length) hidden.add(id);
    }
    if (c.component === "CardDeck" && Array.isArray(c.steps)) {
      c.steps = c.steps.filter((step) => visible(step.child));
      if (!c.steps.length) hidden.add(id);
      else if (typeof c.activeIndex === "number") c.activeIndex = Math.min(c.activeIndex, c.steps.length - 1);
    }
    return !hidden.has(id);
  }
  if (!visible("root")) return [{ id: "root", component: "Column", children: [] }];
  const reachable = new Set(["root"]);
  for (const id of reachable) for (const ref of collectRecipeChildRefs(byId.get(id))) reachable.add(ref);
  return recipe.components.filter((c) => reachable.has(c.id));
}

/** Resolve one view from the original envelope. Omit stateId for the base view. */
export function resolveRecipeStudio(recipe, data, stateId, options = {}) {
  const checked = validateRecipe(recipe, options);
  if (!checked.valid) throw new Error(`Invalid recipe: ${formatRecipeErrors(checked.errors)}`);
  const live = validateRecipeLiveData(checked.recipe, data);
  if (!live.valid) throw new Error(`Invalid data: ${formatRecipeErrors(live.errors)}`);
  return resolveValidatedStudio(checked.recipe, data, stateId);
}

/**
 * Validates a canonical `.recipe.json` envelope (from raw JSON string or object).
 * Returns `{ valid, errors, recipe }` where every error has `{ path, message }`.
 */
export function validateRecipe(input, opts = {}) {
  const errors = [];
  let raw = input;

  if (typeof input === "string") {
    const parsed = parseRecipeJsonStrict(input);
    if (!parsed.ok) {
      return { valid: false, errors: parsed.errors, recipe: null };
    }
    raw = parsed.value;
  } else {
    const objectError = checkJsonObject(raw, "");
    if (objectError) return { valid: false, errors: [objectError], recipe: null };
  }

  if (!isPlainObject(raw)) {
    return { valid: false, errors: [{ path: "", message: "Recipe envelope must be a JSON object." }], recipe: null };
  }

  const recipeBytes = jsonByteLength(raw);
  if (recipeBytes > A2UI_RECIPE_LIMITS.maxRecipeBytes) {
    return { valid: false, recipe: null, errors: [{
      path: "", message: `Recipe exceeds ${A2UI_RECIPE_LIMITS.maxRecipeBytes} bytes (${recipeBytes} bytes).`,
    }] };
  }

  // Reject unknown top-level keys and prototype-pollution keys.
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push({ path: joinPointer("", key), message: `Forbidden property "${key}".` });
      continue;
    }
    if (!RECIPE_TOP_KEYS.has(key)) {
      errors.push({ path: joinPointer("", key), message: `Unknown top-level recipe property "${key}".` });
    }
  }

  // Required envelope metadata.
  if (raw.format !== A2UI_RECIPE_FORMAT) {
    errors.push({ path: "/format", message: `format must be "${A2UI_RECIPE_FORMAT}".` });
  }
  if (raw.schemaVersion !== A2UI_RECIPE_SCHEMA_VERSION) {
    errors.push({ path: "/schemaVersion", message: `schemaVersion must be ${A2UI_RECIPE_SCHEMA_VERSION}.` });
  }
  if (raw.protocolVersion !== A2UI_RECIPE_PROTOCOL_VERSION) {
    errors.push({ path: "/protocolVersion", message: `protocolVersion must be "${A2UI_RECIPE_PROTOCOL_VERSION}".` });
  }

  const parsedId = parseRecipeId(raw.id);
  if (!parsedId) {
    errors.push({ path: "/id", message: 'id must be "publisher/slug" using lowercase ASCII letters, digits, and hyphens.' });
  } else if (Array.isArray(opts.allowedPublishers) && !opts.allowedPublishers.includes(parsedId.publisher)) {
    errors.push({
      path: "/id",
      message: `Publisher "${parsedId.publisher}" is not allowed here (expected one of: ${opts.allowedPublishers.join(", ")}).`,
    });
  }

  if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version)) {
    errors.push({ path: "/version", message: "version must be a valid SemVer string (e.g. 1.0.0)." });
  }

  if (!isPlainObject(raw.author)) {
    errors.push({ path: "/author", message: "author must be an object with id and name." });
  } else {
    for (const k of Object.keys(raw.author)) {
      if (!AUTHOR_KEYS.has(k)) {
        errors.push({ path: joinPointer("/author", k), message: `Unknown author property "${k}".` });
      }
    }
    if (typeof raw.author.id !== "string" || !raw.author.id.trim() || raw.author.id.length > A2UI_RECIPE_LIMITS.maxAuthorIdLength) {
      errors.push({ path: "/author/id", message: `author.id must be a non-empty string (max ${A2UI_RECIPE_LIMITS.maxAuthorIdLength} chars).` });
    }
    if (typeof raw.author.name !== "string" || !raw.author.name.trim() || raw.author.name.length > A2UI_RECIPE_LIMITS.maxAuthorNameLength) {
      errors.push({ path: "/author/name", message: `author.name must be a non-empty string (max ${A2UI_RECIPE_LIMITS.maxAuthorNameLength} chars).` });
    }
  }

  if (typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > A2UI_RECIPE_LIMITS.maxTitleLength) {
    errors.push({ path: "/title", message: `title must be a non-empty string (max ${A2UI_RECIPE_LIMITS.maxTitleLength} chars).` });
  } else if (DANGEROUS_MARKUP_RE.test(raw.title)) {
    errors.push({ path: "/title", message: "title cannot contain HTML or script markup." });
  }

  if (typeof raw.description !== "string" || !raw.description.trim() || raw.description.length > A2UI_RECIPE_LIMITS.maxDescriptionLength) {
    errors.push({ path: "/description", message: `description must be a non-empty string (max ${A2UI_RECIPE_LIMITS.maxDescriptionLength} chars).` });
  } else if (DANGEROUS_MARKUP_RE.test(raw.description)) {
    errors.push({ path: "/description", message: "description cannot contain HTML or script markup." });
  }

  if (!Array.isArray(raw.tags)) {
    errors.push({ path: "/tags", message: "tags must be an array of strings." });
  } else {
    if (raw.tags.length > A2UI_RECIPE_LIMITS.maxTags) {
      errors.push({ path: "/tags", message: `tags allows at most ${A2UI_RECIPE_LIMITS.maxTags} items.` });
    }
    const seenTags = new Set();
    raw.tags.forEach((t, idx) => {
      const tp = joinPointer("/tags", idx);
      if (typeof t !== "string" || !TAG_RE.test(t)) {
        errors.push({ path: tp, message: "Each tag must be lowercase alphanumeric/hyphen (1-32 chars)." });
      } else if (seenTags.has(t)) {
        errors.push({ path: tp, message: `Duplicate tag "${t}".` });
      } else {
        seenTags.add(t);
      }
    });
  }

  if (!Number.isInteger(raw.minCatalogVersion) || raw.minCatalogVersion < 1 || raw.minCatalogVersion > 100) {
    errors.push({ path: "/minCatalogVersion", message: "minCatalogVersion must be an integer between 1 and 100." });
  }

  // dataSchema validation.
  const schemaCheck = validateRecipeDataSchema(raw.dataSchema, "/dataSchema");
  if (!schemaCheck.valid) {
    errors.push(...schemaCheck.errors);
  }

  // sampleData validation against dataSchema (only if dataSchema is valid).
  if (schemaCheck.valid) {
    const sampleCheck = validateRecipeData(raw.dataSchema, raw.sampleData, { basePath: "/sampleData" });
    if (!sampleCheck.valid) {
      errors.push(...sampleCheck.errors);
    }
  } else if (!isPlainObject(raw.sampleData)) {
    errors.push({ path: "/sampleData", message: "sampleData must be a JSON object." });
  }

  // Components validation: A2UI v1.0 schema, Basic+Botkins only, unique IDs, reachable root, no cycles/orphans, safety gates.
  // Installed bytes pin Studio patches, receipts and workflow grants to the original keys.
  // Only the storage reader opts in. Never take this option from the recipe envelope.
  const legacyComponentIds = opts.stored === true && Array.isArray(raw.components)
    ? new Set(raw.components.map(c => c?.id)) : undefined;
  const validatedComponents = [];
  if (!Array.isArray(raw.components) || raw.components.length === 0) {
    errors.push({ path: "/components", message: "components must be a non-empty array." });
  } else {
    if (raw.components.length > A2UI_RECIPE_LIMITS.maxComponents) {
      errors.push({
        path: "/components",
        message: `components exceeds limit of ${A2UI_RECIPE_LIMITS.maxComponents} (${raw.components.length}).`,
      });
    }
    const seenIds = new Set();
    raw.components.forEach((comp, idx) => {
      const cp = joinPointer("/components", idx);
      if (!isPlainObject(comp)) {
        errors.push({ path: cp, message: "Component must be an object." });
        return;
      }
      if (typeof comp.id === "string") {
        if (seenIds.has(comp.id)) {
          errors.push({ path: joinPointer(cp, "id"), message: `Duplicate component id "${comp.id}".` });
        } else {
          seenIds.add(comp.id);
        }
      }
      validateComponentSafety(comp, cp, errors);
      try {
        const clean = validateA2uiComponent(comp, idx, {
          allowUnknownComponents: false,
          legacyComponentIds,
          surfaceCatalogId: A2UI_BOTKINS_CATALOG_ID,
        });
        validatedComponents.push(clean);
      } catch (err) {
        errors.push({ path: cp, message: err?.message || String(err) });
      }
    });

    if (validatedComponents.length === raw.components.length) {
      const treeCheck = validateSurfaceTree({
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        components: validatedComponents,
      }, null, legacyComponentIds);
      if (!treeCheck.valid) {
        for (const msg of treeCheck.errors) {
          errors.push({ path: "/components", message: msg });
        }
      } else {
        // Check reachability from root to reject orphan components.
        const byId = new Map(validatedComponents.map((c) => [c.id, c]));
        const reachable = new Set();
        const queue = ["root"];
        while (queue.length) {
          const cid = queue.shift();
          if (reachable.has(cid)) continue;
          reachable.add(cid);
          const comp = byId.get(cid);
          if (!comp) continue;
          for (const ref of collectRecipeChildRefs(comp)) {
            if (!reachable.has(ref) && byId.has(ref)) queue.push(ref);
          }
        }
        validatedComponents.forEach((comp, idx) => {
          if (!reachable.has(comp.id)) {
            errors.push({
              path: joinPointer("/components", idx),
              message: `Orphan component "${comp.id}" is not reachable from "root".`,
            });
          }
        });

        // Validate post-resolution against sampleData.
        if (isPlainObject(raw.sampleData)) {
          const postRes = validateRecipePostResolution(validatedComponents, raw.sampleData, { baseDataPath: "/sampleData" });
          if (!postRes.valid) {
            errors.push(...postRes.errors);
          }
        }
      }
    }
  }

  if (!errors.length && raw.studio !== undefined) validateStudio(raw.studio, validatedComponents, errors, legacyComponentIds);
  if (errors.length > 0) {
    return { valid: false, errors, recipe: null };
  }

  const cleanRecipe = cloneJson({
    format: raw.format,
    schemaVersion: raw.schemaVersion,
    protocolVersion: raw.protocolVersion,
    id: raw.id,
    version: raw.version,
    author: { id: raw.author.id.trim(), name: raw.author.name.trim() },
    title: raw.title.trim(),
    description: raw.description.trim(),
    tags: [...raw.tags],
    minCatalogVersion: raw.minCatalogVersion,
    dataSchema: raw.dataSchema,
    sampleData: raw.sampleData,
    components: validatedComponents,
    ...(raw.studio === undefined ? {} : { studio: raw.studio }),
  });

  return { valid: true, errors: [], recipe: cleanRecipe };
}

/** Formats JSON Pointer validation errors concisely. */
export function formatRecipeErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return "Invalid recipe.";
  return errors
    .slice(0, 10)
    .map((e) => `${e.path || "/"}: ${e.message}`)
    .join("; ");
}

/**
 * Validates live `dataModel` against an already-validated recipe's `dataSchema` AND post-resolution
 * constraints (including nested list items and URLs). Never substitutes `sampleData`.
 */
export function validateRecipeLiveData(recipe, dataModel) {
  const dataCheck = validateRecipeData(recipe.dataSchema, dataModel, { basePath: "" });
  if (!dataCheck.valid) return dataCheck;
  return validateRecipePostResolution(recipe.components, dataModel, { baseDataPath: "" });
}

/**
 * Deterministically expands a validated recipe and live `dataModel` into standard A2UI v1.0 messages
 * (`createSurface`, `updateComponents`, `updateDataModel`). Never substitutes `sampleData` for missing fields.
 */
export function expandRecipeToA2uiMessages(recipeInput, dataModel, opts = {}) {
  const surfaceId = typeof opts.surfaceId === "string" ? opts.surfaceId.trim() : "";
  if (!surfaceId || surfaceId.length > 128) {
    throw new Error("expandRecipeToA2uiMessages requires a non-empty surfaceId (max 128 chars).");
  }
  const supportedCatalogVersion = Number.isInteger(opts.catalogVersion)
    ? opts.catalogVersion
    : A2UI_BOTKINS_CATALOG_VERSION;

  const validated = validateRecipe(recipeInput, { stored: opts.stored });
  if (!validated.valid || !validated.recipe) {
    throw new Error(`Invalid recipe: ${formatRecipeErrors(validated.errors)}`);
  }
  const recipe = validated.recipe;

  if (recipe.minCatalogVersion > supportedCatalogVersion) {
    throw new Error(
      `Recipe "${recipe.id}" requires catalogVersion >= ${recipe.minCatalogVersion}, but renderer supports ${supportedCatalogVersion}.`,
    );
  }

  const liveCheck = validateRecipeLiveData(recipe, dataModel);
  if (!liveCheck.valid) {
    throw new Error(`Recipe "${recipe.id}" dataModel validation failed: ${formatRecipeErrors(liveCheck.errors)}`);
  }

  const messages = [
    {
      version: A2UI_VERSION,
      createSurface: {
        surfaceId,
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        ...(opts.sendDataModel === true ? { sendDataModel: true } : {}),
      },
    },
    {
      version: A2UI_VERSION,
      updateComponents: {
        surfaceId,
        components: resolveValidatedStudio(recipe, dataModel, opts.stateId),
      },
    },
    {
      version: A2UI_VERSION,
      updateDataModel: {
        surfaceId,
        value: cloneJson(dataModel),
      },
    },
  ];

  const expandedBytes = jsonByteLength(messages);
  if (expandedBytes > A2UI_RECIPE_LIMITS.maxExpandedSurfaceBytes) {
    throw new Error(
      `Expanded recipe surface exceeds ${A2UI_RECIPE_LIMITS.maxExpandedSurfaceBytes} bytes (${expandedBytes} bytes).`,
    );
  }

  // Final strict A2UI v1.0 wire validation.
  const legacyComponentIds = opts.stored === true ? new Set(recipe.components.map(c => c.id)) : undefined;
  const cleanMessages = validateA2uiMessages(messages, { legacyComponentIds });

  return {
    surfaceId,
    recipeId: recipe.id,
    version: recipe.version,
    messages: cleanMessages,
  };
}

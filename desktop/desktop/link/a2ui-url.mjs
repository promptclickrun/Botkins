// A2UI v1 F-CORE-47. Check the original spelling before the platform URL
// parser can discard controls, credentials, empty ports or numeric host forms.
const unsafe = /[\p{White_Space}\p{Cf}\p{Cc}\\]/u;
const contexts = ["media", "navigation", "embed"];
const raster = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const localMedia = /^(?:\/(?:media|artifacts|api\/media)\/|http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?\/(?:media|artifacts|api\/media|files)\/)/i;

// Return the canonical host *and* the explicitly supplied port. URL.host
// alone loses the difference between a default port and an omitted one.
function parseAuthority(authority) {
  const parts = /^(\[[0-9a-fA-F:.]+\]|[^:/?#@\[\]]+)(?::(0|[1-9][0-9]{0,4}))?$/.exec(authority);
  if (!parts || Number(parts[2]) > 65535) return;
  try {
    let host = parts[1];
    if (!host.startsWith("[")) {
      host = decodeURIComponent(host);
      if (/[^\x21-\x7e]|[#%/:<>?@\[\\\]^|]/.test(host)) return;
      host = host.replace(/\.$/, "");
      const labels = host.split(".");
      if (labels.includes("")) return;
      if (/^(?:[0-9]+|0x[\da-f]*)$/i.test(labels.at(-1)) &&
          (labels.length !== 4 || labels.some(n => !/^(?:0|[1-9][0-9]{0,2})$/.test(n) || Number(n) > 255))) return;
    }
    // The platform parser validates literal IPv6 and compresses it, including
    // IPv4-mapped addresses. Never allow it to repair an ambiguous authority.
    return { host: new URL(`https://${host}/`).hostname.toLowerCase(), port: parts[2] };
  } catch { return; }
}

function webAddress(raw) {
  const parts = /^(https?):\/\/([^/?#]+)/i.exec(raw);
  if (!parts) return;
  const parsed = parseAuthority(parts[2]);
  if (!parsed) return;
  const scheme = parts[1].toLowerCase();
  const defaultPort = scheme === "https" ? "443" : "80";
  return { scheme, host: parsed.host, port: parsed.port ?? defaultPort, defaultPort };
}

/** Never log an unknown scheme, URL credentials, pathname, query or data payload. */
export function redactA2uiUrl(raw) {
  const scheme = typeof raw === "string" && /^[a-z][a-z0-9+.-]*:/i.exec(raw)?.[0].toLowerCase();
  if (!scheme) return "relative";
  if (scheme === "http:" || scheme === "https:") {
    const addr = !unsafe.test(raw) && webAddress(raw);
    return addr ? `${scheme}//${addr.host}${addr.port === addr.defaultPort ? "" : `:${addr.port}`}` : scheme;
  }
  if (scheme === "data:") {
    const type = !unsafe.test(raw) && /^data:([!$%&'*+.^_`|~a-z0-9-]+\/[!$%&'*+.^_`|~a-z0-9-]+)(?:;[^#,]*)?,/i.exec(raw);
    return type ? `data:${type[1].toLowerCase()}` : scheme;
  }
  return ["javascript:", "vbscript:", "file:", "blob:", "ftp:", "mailto:", "tel:"].includes(scheme) ? scheme : "other:";
}

/** The only internal navigation grammar. Authorization still belongs to resolveAccessibleSpace. */
export function parseSpaceDeepLink(raw) {
  if (typeof raw !== "string" || raw.length > 2048 || unsafe.test(raw)) return null;
  const parts = /^botkins:\/\/space\/([^/?#]+)(?:\?panel=([^&#]+))?$/i.exec(raw);
  if (!parts) return null;
  try {
    const space = decodeURIComponent(parts[1]);
    const panel = parts[2] && decodeURIComponent(parts[2].replace(/\+/g, " "));
    if (!space || space !== space.trim() || space === "." || space === ".." || /[\/\\\p{Cc}\p{Cf}]/u.test(space)) return null;
    if (panel && (panel !== panel.trim() || /[\p{Cc}\p{Cf}]/u.test(panel))) return null;
    return panel ? { space, panel } : { space };
  } catch { return null; }
}

function baseline(raw, context, { allowDataImage, allowDeepLink }) {
  if (!contexts.includes(context) || typeof raw !== "string" || !raw || raw.length > 4096 || unsafe.test(raw)) return false;
  if (/^https:/i.test(raw)) return !!webAddress(raw);
  if (context === "navigation") return !!allowDeepLink && !!parseSpaceDeepLink(raw);
  if (context !== "media") return false;
  if (allowDataImage) return raster.test(raw);
  // Only inline audio/video can use Botkins' local transport. These are not
  // general relative URLs, nor may they be promoted to external navigation.
  if (/(?:\.\.|%2e|%2f|%5c|%25)/i.test(raw.split(/[?#]/, 1)[0])) return false;
  if (/^botkins-media:\/\/[a-z0-9._~-]+(?:[/?#]|$)/i.test(raw)) return true;
  return localMedia.test(raw) &&
    (raw.startsWith("/") || !!webAddress(raw));
}

function hostRule(entry) {
  const wildcard = typeof entry === "string" && entry.startsWith("*.");
  const suffix = wildcard ? entry.slice(2) : entry;
  const parsed = typeof suffix === "string" && !/[*%]|\.(?::[0-9]+)?$/.test(suffix) && !unsafe.test(suffix) && parseAuthority(suffix);
  if (!parsed || (wildcard && (!parsed.host.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(parsed.host)))) {
    throw new TypeError("Invalid A2UI URL allowlist host or port.");
  }
  return ({ host, port }) => (!parsed.port || port === parsed.port) &&
    (wildcard ? host.endsWith(`.${parsed.host}`) : host === parsed.host);
}

/** Trusted host configuration only. Omitted contexts deny all network hosts. */
export function createA2uiUrlPolicy(options = {}) {
  const checks = new Map();
  for (const context of contexts) {
    const rules = (options[context] ?? []).map(hostRule);
    const rewrite = options.rewrite?.[context];
    checks.set(context, raw => {
      const addr = webAddress(raw);
      if (addr ? !rules.some(matches => matches(addr)) : !/^(?:data:image\/|botkins:\/\/space\/|botkins-media:\/\/)/i.test(raw)) return;
      return rewrite ? rewrite(raw) : raw;
    });
  }
  return { sanitize: (raw, context) => checks.get(context)?.(raw) };
}

/** Host callbacks can narrow or rewrite, never opt out of Botkins' baseline. */
export function applyA2uiUrlPolicy(raw, context, options = {}) {
  if (!baseline(raw, context, options)) return;
  if (options.policy === undefined) return raw;
  try {
    const result = options.policy.sanitize(raw, context);
    if (result === raw || baseline(result, context, options)) return result;
  } catch { /* A host failure blocks the URL; exception text can contain it. */ }
}

export function isSafeA2uiUrl(raw, { allowDataImage = false, allowDeepLink = false } = {}) {
  return baseline(raw, allowDataImage ? "media" : "navigation", { allowDataImage, allowDeepLink });
}

export function isSafeA2uiMediaUrl(raw) {
  return baseline(raw, "media", {});
}

/** Recipe URLs have always required a public HTTPS host. parseAuthority has
 * already rejected abbreviated, octal and hex forms and normalized IPv6. */
export function isSafePublicHttpsUrl(raw) {
  if (!isSafeA2uiUrl(raw) || raw.length > 2048) return false;
  const { host } = webAddress(raw);
  if (host.startsWith("[")) return /^\[[23][0-9a-f]{3}:/.test(host);
  if (!host.includes(".") || /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|home\.arpa|corp|intranet)$/.test(host)) return false;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b] = host.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
}

// Bindings can change after recipe expansion. Neither user edits nor a host
// rewrite may turn a recipe link into an internal destination.
export function recipeUrlPolicy(policy) {
  return { sanitize(raw, context) {
    if (context === "navigation" && !isSafePublicHttpsUrl(raw)) return;
    const result = policy ? policy.sanitize(raw, context) : raw;
    if (context !== "navigation" || isSafePublicHttpsUrl(result)) return result;
  } };
}

/** Local surface diagnostics only. Never attach the original value or thrown exception. */
export function a2uiUrlIssue(raw, context, severity, surfaceId) {
  return { code: "URL_BLOCKED", context, severity, surfaceId, message: `Blocked ${context} URL: ${redactA2uiUrl(raw)}` };
}

export function reportA2uiUrlIssue(issue, callback) {
  // Diagnostics must not abort rendering or prevent a correlated RPC reply.
  try {
    if (callback) callback(issue);
    else console.warn(issue.code, issue.message);
  } catch { /* Do not log host exception text. */ }
}

/** Shared by direct gestures and renderer RPCs after activation. */
export function checkA2uiOpenUrl(raw, { urlPolicy, onUrlBlocked, surfaceId, allowDeepLink = true } = {}) {
  if (typeof raw !== "string") return { error: { code: "INVALID_ARGS", message: "openUrl requires a string URL." } };
  const url = applyA2uiUrlPolicy(raw, "navigation", { policy: urlPolicy, allowDeepLink });
  if (url) return { url };
  const issue = a2uiUrlIssue(raw, "navigation", "error", surfaceId);
  const error = { code: "EXECUTION_ERROR", message: issue.message };
  reportA2uiUrlIssue(issue, onUrlBlocked);
  return { error };
}

const mark = "x-a2ui-url-context";
const branches = ["allOf", "anyOf", "oneOf"];
const priorities = ["none", ...contexts];

function localDefinition(schema, defs) {
  if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#/$defs/")) return;
  const key = schema.$ref.slice(8).replaceAll("~1", "/").replaceAll("~0", "~");
  if (defs && Object.hasOwn(defs, key)) return defs[key];
}

// At a single property, fold all applicable annotations before sanitizing.
// A recursive definition is expanded again only after descending into data.
function schemasAt(nodes, defs) {
  const schemas = new Set(nodes);
  for (const node of schemas) {
    if (!node || typeof node !== "object") { schemas.delete(node); continue; }
    const ref = localDefinition(node, defs);
    if (ref) schemas.add(ref);
    for (const key of branches) if (Array.isArray(node[key])) for (const choice of node[key]) schemas.add(choice);
  }
  return [...schemas];
}

// Only two shapes can carry URLs. Intersect constraints at the same node;
// anyOf and oneOf need at least one possible branch.
const STRING = 1, STRING_LIST = 2, EITHER = STRING | STRING_LIST;
function urlShapes(node, defs, shapes) {
  const types = node.type === undefined ? ["string", "array"] : [node.type].flat();
  let possible = types.includes("string") ? STRING : 0;
  if (types.includes("array") && (shapes(node.items) & STRING)) possible |= STRING_LIST;
  possible &= shapes(localDefinition(node, defs));
  if (Array.isArray(node.allOf)) for (const branch of node.allOf) possible &= shapes(branch);
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(node[key])) possible &= node[key].reduce((mask, branch) => mask | shapes(branch), 0);
  }
  return possible;
}

// A recursive reference starts unconstrained. Revisit its dependents when a
// shape is ruled out, so a cycle cannot cache an order-dependent answer.
// Each node loses at most two bits, and only marked subgraphs are visited.
function validateUrlShapes(marked, defs) {
  const pending = new Set(marked);
  const shapes = new Map();
  const parents = new Map();
  for (const node of pending) {
    pending.delete(node);
    const possible = urlShapes(node, defs, child => {
      if (child === false) return 0;
      if (!child || typeof child !== "object") return EITHER;
      if (!parents.has(child)) parents.set(child, new Set());
      parents.get(child).add(node);
      if (!shapes.has(child)) pending.add(child);
      return shapes.get(child) ?? EITHER;
    });
    if (!possible && marked.has(node)) throw new Error(`Invalid ${mark}: expected a string or list of strings.`);
    const previous = shapes.get(node) ?? EITHER;
    shapes.set(node, possible);
    if (possible !== previous) for (const parent of parents.get(node) ?? []) pending.add(parent);
  }
}

// Follow only schema edges that the resolver can actually traverse. In
// particular, an unrelated binding must not read the model or run a call.
function containsUrl(schemas, defs) {
  const pending = new Set(schemas);
  for (const node of pending) {
    if (contexts.includes(node[mark])) return true;
    const children = [node.items, node.additionalProperties, ...Object.values(node.properties ?? {})];
    for (const child of schemasAt(children, defs)) pending.add(child);
  }
  return false;
}

const literals = new Set(["default", "examples", "enum", "const"]);
const unsupportedMaps = new Set(["patternProperties", "dependentSchemas", "definitions", "functions"]);

/** Refuse unsupported annotations instead of silently leaving a URL unchecked. */
export function validateUrlAnnotations(catalog) {
  const seen = [new Set(), new Set()];
  const marked = new Set();
  function visit(node, supported) {
    if (!node || typeof node !== "object") return;
    const visited = seen[Number(supported)];
    if (visited.has(node)) return;
    visited.add(node);
    if (Object.hasOwn(node, mark) && node[mark] !== "none") {
      if (!supported || !contexts.includes(node[mark])) {
        throw new Error(`Invalid or unsupported ${mark} annotation.`);
      }
      marked.add(node);
    }
    visit(localDefinition(node, catalog.$defs), supported);
    for (const [key, child] of Object.entries(node)) {
      if (!child || typeof child !== "object" || literals.has(key)) continue;
      if (key === "properties" || (node === catalog && (key === "components" || key === "$defs")) || branches.includes(key)) {
        for (const sub of Object.values(child)) visit(sub, supported);
      } else if (unsupportedMaps.has(key)) {
        for (const sub of Object.values(child)) visit(sub, false);
      } else visit(child, supported && (key === "items" || key === "additionalProperties"));
    }
  }
  visit(catalog, true);
  validateUrlShapes(marked, catalog.$defs);
}

/** Resolve only data covered by the schema. Never turn data into another
 * binding, or replace the action descriptors of an unknown component. */
export function resolveCatalogUrls(comp, catalog, resolve, check) {
  const schema = catalog?.components?.[comp.component];
  if (!schema) return comp;
  function walk(input, nodes, inherited, path, bound) {
    const schemas = schemasAt(nodes, catalog.$defs);
    if (schemas.length === 0 && !inherited) return input;
    const rank = schemas.reduce((n, s) => Math.max(n, priorities.indexOf(s[mark])), inherited);
    const binding = !bound && path.length && (input?.["@path"] !== undefined || input?.["@call"] !== undefined);
    if (binding && !rank && !containsUrl(schemas, catalog.$defs)) return input;
    const value = binding ? resolve(input) : input;
    if (typeof value === "string" && rank) return check(value, priorities[rank], path);
    if (Array.isArray(value)) {
      const items = schemas.map(s => s.items);
      return value.map((item, i) => walk(item, items, rank, [...path, i], bound || binding)).filter(item => item !== undefined);
    }
    if (!value || typeof value !== "object") return value;
    const result = { ...value };
    for (const [key, item] of Object.entries(value)) {
      if (!path.length && ["id", "component", "@catalogId", "action"].includes(key)) continue;
      const props = schemas.map(s => s.properties?.[key] ?? s.additionalProperties);
      result[key] = walk(item, props, 0, [...path, key], bound || binding);
    }
    return result;
  }
  return walk(comp, [schema], 0, [], false);
}

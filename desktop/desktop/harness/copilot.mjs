// GitHub Copilot's models behind the gateway, for Botkins and Pi (gateway.mjs, /copilot).
//
// The harness writes its request in the API the model speaks (Copilot lists which: Anthropic's
// Messages API for Claude, OpenAI's Responses API for GPT, Chat Completions for the rest). The
// gateway sends it on to Copilot's model API as it is (less tool-schema formats Copilot refuses:
// copilotBody), signed with headers the Copilot runtime lent (desktop/providers/copilot/relay.mjs),
// and streams the answer back untouched.
//
// Copilot counts a request against the plan's premium requests when the person started it and not
// when the model asks again after a tool (the request's X-Initiator header, which the runtime
// sets the same way). So a request whose last turn is a tool's result is the agent's.
import { randomUUID } from "node:crypto";

/** The gateway's paths under /copilot, and the API each is. */
export const COPILOT_ENDPOINTS = { "chat/completions": "completions", responses: "responses", "v1/messages": "messages" };
/** The header each API's own client sends that the gateway passes on. */
const PASSED = { messages: ["anthropic-version", "anthropic-beta"], responses: [], completions: [] };

/** "agent" when the request goes on from a tool's result, else "user" (the person's turn). */
export function initiator(api, body) {
  if (api === "responses") {
    const input = Array.isArray(body?.input) ? body.input : [];
    return input.at(-1)?.type === "function_call_output" ? "agent" : "user";
  }
  const last = Array.isArray(body?.messages) ? body.messages.at(-1) : null;
  if (api === "completions") return last?.role === "tool" ? "agent" : "user";
  return last?.role === "user" && Array.isArray(last.content) && last.content.some((block) => block?.type === "tool_result") ? "agent" : "user";
}

/**
 * The headers of a request to Copilot's model API: the lent ones that say who asks, the harness's
 * own that its API needs, and who started the request. Nothing the harness sent to the gateway to
 * sign in (its secret) goes on.
 */
export function copilotHeaders(lent, api, body, given = {}) {
  const who = initiator(api, body);
  const headers = {
    ...lent.headers,
    "content-type": "application/json",
    accept: String(given.accept ?? "application/json"),
    "x-initiator": who,
    "x-interaction-type": who === "agent" ? "conversation-agent" : "conversation-user",
    "openai-intent": "conversation-agent",
    "x-request-id": randomUUID(),
  };
  for (const name of PASSED[api] ?? []) if (given[name]) headers[name] = String(given[name]);
  if (api === "messages") headers["anthropic-version"] ??= "2023-06-01";
  return headers;
}

// The string formats Copilot's schema compiler knows. It refuses the whole request for any other,
// even on a tool that isn't strict, and MCP servers send others: Home Assistant writes voluptuous's
// vol.Lower and vol.Strip as "format": "lower" and "strip". The server still applies those itself.
const KNOWN_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"]);
// Keywords whose values are data, not schemas: an object there is never cleaned.
const DATA_KEYWORDS = new Set(["enum", "const", "default", "examples", "example"]);

// Keywords whose value is a map of names to schemas: the map itself is never read as a schema, so a
// property named `default`, `enum` or `format` is a property like any other.
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
// Keywords whose value is a map of names to lists of names (or, in `dependencies`, to schemas too).
const NAME_MAPS = new Set(["dependentRequired", "dependencies"]);

/**
 * `schema` with `visit` applied to each schema it holds (a map's entries one by one, a list's items),
 * leaving data (enum, const, default, examples) and lists of names alone. The same object comes back
 * when no child changed.
 */
function eachChild(schema, visit) {
  let out = schema;
  const set = (key, value) => {
    if (out === schema) out = { ...schema };
    out[key] = value;
  };
  for (const [key, value] of Object.entries(schema)) {
    if (DATA_KEYWORDS.has(key) || !value || typeof value !== "object") continue;
    if ((SCHEMA_MAPS.has(key) || NAME_MAPS.has(key)) && !Array.isArray(value)) {
      let map = value;
      for (const [name, entry] of Object.entries(value)) {
        if (Array.isArray(entry)) continue;
        const next = visit(entry);
        if (next !== entry) {
          if (map === value) map = { ...value };
          map[name] = next;
        }
      }
      if (map !== value) set(key, map);
    } else {
      const next = visit(value);
      if (next !== value) set(key, next);
    }
  }
  return out;
}

/** A schema without the formats Copilot doesn't know, or the same object when it has none. */
function cleanSchema(schema) {
  if (Array.isArray(schema)) {
    let changed = false;
    const out = schema.map((item) => {
      const next = cleanSchema(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : schema;
  }
  if (!schema || typeof schema !== "object") return schema;
  const out = eachChild(schema, cleanSchema);
  if (typeof out.format !== "string" || KNOWN_FORMATS.has(out.format)) return out;
  const { format: _format, ...rest } = out;
  return rest;
}

// Keywords that only describe a schema. They may stay beside an anyOf or a oneOf; every other one
// is pushed into its branches (choiceSchema).
const NOTES = new Set(["description", "title", "default", "examples", "example", "$schema", "$id", "$comment", "deprecated", "readOnly", "writeOnly"]);

/** The type a branch without one has, from what it holds, or undefined when it says too little. */
function impliedType(schema) {
  if (schema.properties || Array.isArray(schema.required) || schema.additionalProperties !== undefined) return "object";
  if (schema.items || schema.prefixItems) return "array";
  return undefined;
}

/**
 * A schema whose anyOf and oneOf Gemini takes. Through Copilot's Chat Completions API it refuses
 * the whole request ("400 invalid request body") when an anyOf or a oneOf has a sibling such as
 * `type` or `required`, or an object branch with no `type`. WorkIQ's `ask` and `retrieve` have
 * both (an object type, `required` and an anyOf of untyped branches). The siblings go into each
 * branch, which means the same thing ({ A, anyOf: [B, C] } is anyOf: [A and B, A and C]), and a
 * branch with no type gets the one its keywords imply. The same object comes back when nothing
 * needed it.
 */
export function choiceSchema(schema) {
  if (Array.isArray(schema)) {
    let changed = false;
    const out = schema.map((item) => {
      const next = choiceSchema(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : schema;
  }
  if (!schema || typeof schema !== "object") return schema;
  const out = eachChild(schema, choiceSchema);
  const choice = Array.isArray(out.anyOf) ? "anyOf" : Array.isArray(out.oneOf) ? "oneOf" : null;
  if (!choice) return out;
  const shared = Object.entries(out).filter(([key]) => key !== choice && !NOTES.has(key));
  const untyped = out[choice].some((branch) => branch && typeof branch === "object" && branch.type === undefined && impliedType(branch));
  if (!shared.length && !untyped) return out;
  const kept = Object.fromEntries(Object.entries(out).filter(([key]) => key === choice || NOTES.has(key)));
  kept[choice] = out[choice].map((branch) => {
    if (!branch || typeof branch !== "object" || Array.isArray(branch)) return branch;
    const merged = { ...branch };
    for (const [key, value] of shared) {
      if (key === "properties" && merged.properties) merged.properties = { ...value, ...merged.properties };
      else if (key === "required" && Array.isArray(merged.required)) merged.required = [...new Set([...value, ...merged.required])];
      else if (!(key in merged)) merged[key] = value;
    }
    if (merged.type === undefined) {
      const type = impliedType(merged);
      if (type) merged.type = type;
    }
    return merged;
  });
  return kept;
}


/**
 * A schema with the parts Gemini needs that JSON Schema lets a tool leave out. Through Copilot's
 * Chat Completions API Gemini refuses the whole request ("400 invalid request body") for one array
 * with no `items` (`{ type: "array" }`, `["array", "null"]`, or `prefixItems` alone), and for one
 * schema with `properties` or `required` but no `type`, at any depth; a tool whose parameters are
 * `{ type: "object" }` with no `properties` gets a bare "400 Bad Request". An array gets `items: {}`
 * (any value, as before), a schema with properties gets the type they imply, a `true` schema becomes
 * `{}`, and the top gets `properties: {}`. The same object comes back when nothing needed it.
 */
export function filledSchema(schema, top = true) {
  if (schema === true) return {};
  if (Array.isArray(schema)) {
    let changed = false;
    const out = schema.map((item) => {
      const next = filledSchema(item, false);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : schema;
  }
  if (!schema || typeof schema !== "object") return schema;
  let out = eachChild(schema, (child) => filledSchema(child, false));
  const set = (key, value) => {
    if (out === schema) out = { ...schema };
    out[key] = value;
  };
  // A `true` schema (any value) where one schema goes, or in a map of them, is `{}` for Gemini.
  for (const key of ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"]) {
    if (out[key] === true && key !== "additionalProperties") set(key, {});
  }
  for (const key of SCHEMA_MAPS) {
    const map = out[key];
    if (!map || typeof map !== "object" || Array.isArray(map) || !Object.values(map).includes(true)) continue;
    set(key, Object.fromEntries(Object.entries(map).map(([name, entry]) => [name, entry === true ? {} : entry])));
  }
  // A choice (anyOf, oneOf) says its type in each branch (choiceSchema), and a $ref in what it points
  // at. An allOf holds parts that all apply, so the type its siblings imply is still the schema's own.
  const choice = ["anyOf", "oneOf"].some((key) => Array.isArray(out[key]));
  if (out.type === undefined && out.$ref === undefined && !choice) {
    const type = impliedType(out) ?? (top ? "object" : undefined);
    if (type) set("type", type);
  }
  const types = Array.isArray(out.type) ? out.type : [out.type];
  if (types.includes("array") && out.items === undefined) set("items", {});
  if (top && types.includes("object") && out.properties === undefined) set("properties", {});
  return out;
}

/**
 * A tool's parameters as one object, when they are a choice at the top. Gemini on Copilot's Chat
 * Completions API refuses a top-level anyOf or oneOf ("400 Bad Request"), whatever is beside it,
 * though it takes the same choice one level down. The branches become one object with every
 * property any branch has, and requires only what every branch requires. That lets through some
 * calls a branch alone wouldn't, as a model's call is checked by the tool itself anyway. The same
 * object comes back when the top is no choice.
 */
export function flatParameters(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const key = Array.isArray(schema.anyOf) ? "anyOf" : Array.isArray(schema.oneOf) ? "oneOf" : null;
  if (!key) return schema;
  const branches = schema[key].filter((branch) => branch && typeof branch === "object" && !Array.isArray(branch));
  if (!branches.length || branches.some((branch) => branch.type !== undefined && branch.type !== "object")) return schema;
  const properties = { ...(schema.properties ?? {}) };
  for (const branch of branches) for (const [name, value] of Object.entries(branch.properties ?? {})) properties[name] ??= value;
  const own = Array.isArray(schema.required) ? schema.required : [];
  const shared = branches.map((branch) => (Array.isArray(branch.required) ? branch.required : [])).reduce((all, next) => all.filter((name) => next.includes(name)));
  const required = [...new Set([...own, ...shared])];
  const { [key]: _choice, ...rest } = schema;
  return { ...rest, type: "object", properties, ...(required.length && { required }) };
}

/**
 * The request's text with its tools' schemas cleaned (cleanSchema) and unsupported Responses fields
 * stripped (Copilot Responses rejects `prompt_cache_retention` on models like `mai-code-2`), for each
 * API's tool shape, or the text as it came when no change was needed. Chat Completions, the API Copilot
 * serves Gemini on, also gets its anyOf and oneOf in the shape Gemini takes (choiceSchema, and
 * flatParameters at the top) and the parts Gemini needs that a tool may leave out (filledSchema).
 */
export function copilotBody(api, body, text) {
  if (!body || typeof body !== "object") return text;
  let changed = false;
  let out = body;
  if (api === "responses" && "prompt_cache_retention" in out) {
    const { prompt_cache_retention: _drop, ...rest } = out;
    out = rest;
    changed = true;
  }
  if (Array.isArray(out.tools)) {
    const tools = out.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool;
      if (api === "messages" && tool.input_schema) {
        const next = cleanSchema(tool.input_schema);
        return next === tool.input_schema ? tool : ((changed = true), { ...tool, input_schema: next });
      }
      if (api === "completions" && tool.function?.parameters) {
        const next = filledSchema(flatParameters(choiceSchema(cleanSchema(tool.function.parameters))));
        return next === tool.function.parameters ? tool : ((changed = true), { ...tool, function: { ...tool.function, parameters: next } });
      }
      if (api === "responses" && tool.parameters) {
        const next = cleanSchema(tool.parameters);
        return next === tool.parameters ? tool : ((changed = true), { ...tool, parameters: next });
      }
      return tool;
    });
    if (changed) out = { ...out, tools };
  }
  return changed || text == null ? JSON.stringify(out) : text;
}

/** The address of a Copilot API endpoint, on the host the lent request was for. */
export const copilotUrl = (lent, endpoint) => new URL(lent.url).origin + "/" + endpoint;

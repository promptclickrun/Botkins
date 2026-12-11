// Per-connection record type classification and capability inference for proactive verification.
// Pure helpers with no workspace or Electron dependencies so integrations, preferences, MCP apps,
// and proactive verification can all share one canonical vocabulary and classification rule set.

export const SOURCE_RECORD_TYPES = Object.freeze([
  "calendar",
  "task",
  "order",
  "billing",
  "home",
  "travel",
  "issue",
]);

export const SOURCE_RECORD_TYPE_SET = new Set(SOURCE_RECORD_TYPES);

export const COVERAGE_GAP_MESSAGES = Object.freeze({
  calendar: "No calendar source that can confirm alerts",
  task: "No task source that can confirm alerts",
  order: "No order source that can confirm alerts",
  billing: "No billing source that can confirm alerts",
  home: "No smart home source that can confirm alerts",
  travel: "No travel source that can confirm alerts",
  issue: "No issue tracker source that can confirm alerts",
});

const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Validates an owner override for a connection's record types.
 * - `undefined`, `null`, or `"auto"` clears the override (revert to automatic classification).
 * - An array of canonical record types (including `[]` for "not a primary record source")
 *   returns a deduplicated array in canonical order.
 */
export function normalizeRecordTypes(value) {
  if (value === undefined || value === null || value === "auto") return undefined;
  if (!Array.isArray(value)) {
    throw new Error("Choose record types from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
  }
  const picked = new Set();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error("Choose record types from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
    }
    const clean = item.trim().toLowerCase();
    if (!SOURCE_RECORD_TYPE_SET.has(clean)) {
      throw new Error("Unknown record type: " + item + ". Choose from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
    }
    picked.add(clean);
  }
  return SOURCE_RECORD_TYPES.filter((type) => picked.has(type));
}

export function defaultSourceRecordTypes() {
  return { composio: {} };
}

function normalizeSlug(raw) {
  if (typeof raw !== "string") return "";
  const clean = raw.trim().toLowerCase();
  if (!clean || clean.length > 80 || !/^[a-z0-9][a-z0-9_-]*$/.test(clean)) return "";
  return clean;
}

/** Validates `settings.sourceRecordTypes` (`{ composio: { [slug]: string[] } }`). */
export function sourceRecordTypesField(value, current = defaultSourceRecordTypes()) {
  if (value === undefined) {
    return current && plain(current) ? sourceRecordTypesField(current, defaultSourceRecordTypes()) : defaultSourceRecordTypes();
  }
  if (!plain(value)) throw new Error("Invalid source record types setting.");
  const unknown = Object.keys(value).find((key) => key !== "composio");
  if (unknown) throw new Error("Unknown source record types key: " + unknown);
  const next = { composio: { ...(plain(current?.composio) ? current.composio : {}) } };
  if (value.composio !== undefined) {
    if (!plain(value.composio)) throw new Error("Invalid Composio source record types setting.");
    const entries = Object.entries(value.composio);
    if (entries.length > 200) throw new Error("Too many Composio record type overrides.");
    for (const [rawSlug, rawTypes] of entries) {
      const slug = normalizeSlug(rawSlug);
      if (!slug) throw new Error("Invalid Composio toolkit slug: " + rawSlug);
      if (rawTypes === null || rawTypes === undefined || rawTypes === "auto") {
        delete next.composio[slug];
      } else {
        next.composio[slug] = normalizeRecordTypes(rawTypes);
      }
    }
  }
  for (const [slug, types] of Object.entries(next.composio)) {
    const clean = normalizeSlug(slug);
    if (!clean || !Array.isArray(types)) {
      delete next.composio[slug];
      continue;
    }
    try {
      next.composio[clean] = normalizeRecordTypes(types);
    } catch {
      delete next.composio[slug];
    }
  }
  return next;
}

/** Normalizes an operation or identifier into lowercase underscore-separated tokens. */
export function normalizeOperationName(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const READ_VERBS = new Set([
  "get", "list", "fetch", "retrieve", "check", "view", "show", "read", "track", "find",
  "upcoming", "current", "status", "inspect", "describe", "load", "sync",
]);

const WRITE_VERBS = new Set([
  "create", "add", "new", "insert", "update", "edit", "modify", "patch", "put", "set",
  "delete", "del", "remove", "rm", "destroy", "drop", "send", "post", "reply", "forward",
  "submit", "publish", "cancel", "close", "reopen", "complete", "archive", "unarchive",
  "move", "rename", "write", "append", "exec", "execute", "trigger", "invoke", "toggle",
  "book", "pay", "approve", "reject", "assign", "unassign", "merge", "comment", "ask",
  "manage", "run", "start", "stop", "pause", "resume", "charge", "refund", "transfer",
  "turn", "enable", "disable", "install", "uninstall", "connect", "disconnect", "invite",
  "revoke", "reset", "clear", "mark", "dismiss", "snooze", "upload", "import", "export",
  "generate", "render", "populate", "do",
]);

// Tokens that identify web search, web fetch, file access, code search, or non-record meta tools.
const NON_PRIMARY_TOKENS = new Set([
  "search", "query", "grep", "glob", "browse", "scrape", "crawl", "crawler",
  "web", "webpage", "website", "url", "urls", "html", "markdown", "curl",
  "file", "files", "directory", "dir", "folder", "folders", "blob", "blobs",
  "document", "documents", "doc", "docs", "page", "pages", "note", "notes",
  "wiki", "wikipedia", "code", "codebase", "repo", "repositories", "path", "paths",
  "log", "logs", "template", "schema", "schemas", "blueprint", "blueprints",
  "agent", "agents", "skill", "skills", "action", "actions", "prompt", "prompts",
  "research", "content", "contents", "snippet", "snippets", "screenshot", "image", "images",
  "media", "audio", "video", "photo", "photos", "wallet", "usage", "monitor", "monitors",
  "dataset", "datasets", "profile", "profiles", "config", "configs", "setting", "settings",
  "preferences", "apps", "integrations", "flows", "trace", "traces", "script", "scripts",
  "scene", "scenes", "automation", "automations", "statistics", "history",
  "system", "health", "version", "info", "datetime", "date", "time", "whoami", "guide",
  "feedback", "connections", "workbench", "bash", "shell", "command", "function",
]);

const NON_PRIMARY_COMPOUND_RE = /(?:^|_)(?:web_search|search_web|web_fetch|fetch_url|fetch_page|fetch_content|http_get|http_fetch|get_url|read_url|open_url|read_file|get_file|list_files|file_contents|search_code|search_files|search_paths|deep_research|get_schema|list_agents|render_template|get_logs|get_entries|system_info|core_config|do_action|call_function|fetch_blob|manage_connections|remote_bash|remote_workbench|turn_on|turn_off)(?:$|_)/;

const SECONDARY_CONNECTORS = new Set([
  "mac_mail", "mac_imessage", "gmail", "outlook_mail", "imap", "mail", "email",
  "slack", "discord", "telegram", "whatsapp", "teams", "microsoft_teams",
  "sms", "twilio", "mailgun", "sendgrid", "postmark", "intercom", "front",
  "helpscout", "twitter", "x", "reddit", "linkedin", "facebook", "instagram",
  "rss", "news",
]);

const SECONDARY_TOKENS = new Set([
  "mail", "mails", "email", "emails", "gmail", "imap", "inbox", "mailbox", "mailboxes",
  "imessage", "sms", "mms", "message", "messages", "messaging", "dm", "dms",
  "chat", "chats", "conversation", "conversations", "thread", "threads",
  "notification", "notifications", "notify", "digest", "digests",
  "newsletter", "newsletters", "mention", "mentions", "channel", "channels",
]);

const PROSE_ONLY_SCHEMA_KEYS = new Set([
  "text", "content", "contents", "markdown", "html", "body", "snippet", "snippets",
  "url", "urls", "link", "links", "href", "src", "error", "ok", "success", "message",
  "raw", "output", "stdout", "stderr", "answer", "response", "reply", "explanation",
  "thumbnail", "thumbnail_url", "favicon", "metadata", "page_metadata", "score", "rank",
]);

const RECORD_SCHEMA_SIGNAL_KEYS = new Set([
  "id", "uid", "uuid", "number", "key", "code", "status", "state",
  "start", "end", "start_time", "end_time", "starts_at", "ends_at", "dtstart", "dtend",
  "due", "due_date", "due_at", "deadline", "completed", "done", "priority", "assignee",
  "summary", "title", "subject", "location", "attendees", "organizer",
  "order_id", "order_number", "tracking_number", "carrier", "fulfillment_status", "delivery_status",
  "invoice_id", "invoice_number", "amount", "amount_due", "amount_paid", "total", "balance", "currency", "paid", "subscription_id",
  "entity_id", "device_id", "sensor", "temperature", "thermostat", "hvac_mode", "lock_state", "alarm_state", "climate",
  "flight_number", "departure", "arrival", "gate", "terminal", "boarding", "reservation_id", "booking_id", "itinerary",
  "issue_number", "issue_id", "pr_number", "pull_request", "ticket_id", "incident_id", "repository", "mergeable",
]);

const DOMAIN_SCHEMA_KEYS = {
  calendar: new Set([
    "event", "events", "calendar", "calendars", "calendar_id", "event_id", "appointment", "appointments",
    "meeting", "meetings", "attendees", "organizer", "dtstart", "dtend", "rrule", "recurrence", "ical",
    "start_time", "end_time", "starts_at", "ends_at", "all_day", "freebusy",
  ]),
  task: new Set([
    "task", "tasks", "task_id", "todo", "todos", "todo_id", "todo_items", "reminder", "reminders",
    "checklist", "due_date", "due_at", "completed", "is_completed", "done", "subtasks", "project_id",
  ]),
  order: new Set([
    "order", "orders", "order_id", "order_number", "shipment", "shipments", "shipment_id",
    "package", "packages", "delivery", "deliveries", "delivery_status", "fulfillment", "fulfillments",
    "fulfillment_status", "tracking", "tracking_number", "carrier", "parcel", "parcels", "prescription", "refill",
  ]),
  billing: new Set([
    "invoice", "invoices", "invoice_id", "invoice_number", "bill", "bills", "billing",
    "payment", "payments", "payment_id", "payment_intent", "payment_status", "charge", "charges",
    "subscription", "subscriptions", "subscription_id", "balance", "amount_due", "amount_paid",
    "amount_remaining", "subtotal", "receipt", "receipts", "payout", "payouts", "transaction", "transactions",
  ]),
  home: new Set([
    "entity_id", "entities", "device", "devices", "device_id", "sensor", "sensors",
    "thermostat", "hvac_mode", "lock_state", "alarm_state", "climate", "brightness",
    "home_state", "repairs", "repair_issues", "area_id", "floor_id",
  ]),
  travel: new Set([
    "flight", "flights", "flight_number", "flight_status", "airline", "boarding", "boarding_pass",
    "gate", "terminal", "departure", "arrival", "departure_time", "arrival_time",
    "itinerary", "itineraries", "reservation", "reservations", "reservation_id",
    "booking", "bookings", "booking_id", "pnr", "hotel", "check_in", "check_out", "train", "trains",
  ]),
  issue: new Set([
    "issue", "issues", "issue_number", "issue_id", "pull_request", "pull_requests", "pulls", "pr_number",
    "merge_request", "merge_requests", "ticket", "tickets", "ticket_id", "bug", "bugs",
    "incident", "incidents", "incident_id", "workflow_run", "workflow_runs", "check_run", "check_runs",
    "deployment", "deployments", "release", "releases", "mergeable",
  ]),
};

const DOMAIN_OP_TOKENS = {
  calendar: new Set([
    "calendar", "calendars", "event", "events", "appointment", "appointments",
    "meeting", "meetings", "schedule", "schedules", "freebusy", "availability", "caldav",
  ]),
  task: new Set([
    "task", "tasks", "todo", "todos", "reminder", "reminders", "checklist", "checklists",
    "action_item", "action_items",
  ]),
  order: new Set([
    "order", "orders", "shipment", "shipments", "package", "packages", "parcel", "parcels",
    "delivery", "deliveries", "tracking", "fulfillment", "fulfillments", "return", "returns",
    "prescription", "prescriptions", "refill", "refills",
  ]),
  billing: new Set([
    "invoice", "invoices", "bill", "bills", "billing", "payment", "payments", "charge", "charges",
    "balance", "balances", "transaction", "transactions", "subscription", "subscriptions",
    "receipt", "receipts", "refund", "refunds", "payout", "payouts",
  ]),
  home: new Set([
    "state", "states", "entity", "entities", "device", "devices", "sensor", "sensors",
    "lock", "locks", "thermostat", "thermostats", "alarm", "alarms", "climate",
    "home", "light", "lights", "switch", "switches", "appliance", "appliances", "repairs", "repair",
    "live_context",
  ]),
  travel: new Set([
    "flight", "flights", "trip", "trips", "itinerary", "itineraries", "reservation", "reservations",
    "booking", "bookings", "boarding", "hotel", "hotels", "train", "trains", "transit",
  ]),
  issue: new Set([
    "issue", "issues", "pull", "pulls", "pr", "prs", "ticket", "tickets", "bug", "bugs",
    "incident", "incidents", "release", "releases", "deployment", "deployments",
    "workflow_run", "workflow_runs", "check_run", "check_runs", "pipeline", "pipelines", "build", "builds",
  ]),
};

const SECONDARY_SCHEMA_COLLECTION_KEYS = new Set([
  "emails", "mails", "messages", "threads", "conversations", "inbox", "mailbox", "mailboxes", "dms", "notifications",
]);

function unwrapSchemaBranch(schema) {
  if (!plain(schema)) return null;
  if (schema.type || plain(schema.properties) || plain(schema.items)) return schema;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(schema[key])) {
      const candidate = schema[key].find((branch) => plain(branch) && (branch.type === "object" || branch.type === "array" || plain(branch.properties) || plain(branch.items)));
      if (candidate) return candidate;
    }
  }
  return schema;
}

function collectSchemaShape(rawSchema, depth = 0) {
  if (!plain(rawSchema) || depth > 4) return { hasSchema: false, structured: false, topKeys: new Set(), itemKeys: new Set(), allKeys: new Set() };
  const schema = unwrapSchemaBranch(rawSchema);
  if (!schema) return { hasSchema: false, structured: false, topKeys: new Set(), itemKeys: new Set(), allKeys: new Set() };

  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  if (type === "string" || type === "number" || type === "integer" || type === "boolean" || type === "null") {
    return { hasSchema: true, structured: false, topKeys: new Set(), itemKeys: new Set(), allKeys: new Set() };
  }

  const topKeys = new Set();
  const itemKeys = new Set();
  const allKeys = new Set();

  if (type === "array" || plain(schema.items)) {
    const itemSchema = unwrapSchemaBranch(schema.items);
    if (!itemSchema) return { hasSchema: true, structured: false, topKeys, itemKeys, allKeys };
    const itemType = Array.isArray(itemSchema.type) ? itemSchema.type.find((t) => t !== "null") : itemSchema.type;
    if (itemType !== "object" && !plain(itemSchema.properties)) {
      return { hasSchema: true, structured: false, topKeys, itemKeys, allKeys };
    }
    const props = plain(itemSchema.properties) ? Object.keys(itemSchema.properties) : [];
    for (const k of props) {
      const norm = normalizeOperationName(k);
      if (norm) {
        itemKeys.add(norm);
        allKeys.add(norm);
      }
    }
    return {
      hasSchema: true,
      structured: isRecordPropertySet(itemKeys),
      topKeys,
      itemKeys,
      allKeys,
    };
  }

  if (type === "object" || plain(schema.properties)) {
    const props = plain(schema.properties) ? schema.properties : null;
    if (!props || Object.keys(props).length === 0) {
      // Bare `{ type: "object" }` with no properties gives no structural evidence either way.
      return { hasSchema: false, structured: false, topKeys, itemKeys, allKeys };
    }
    let nestedStructured = false;
    let nestedFound = false;
    for (const [rawKey, propVal] of Object.entries(props)) {
      const norm = normalizeOperationName(rawKey);
      if (norm) {
        topKeys.add(norm);
        allKeys.add(norm);
      }
      const prop = unwrapSchemaBranch(propVal);
      if (!prop) continue;
      const propType = Array.isArray(prop.type) ? prop.type.find((t) => t !== "null") : prop.type;
      if (propType === "array" && plain(prop.items)) {
        const inner = collectSchemaShape(prop, depth + 1);
        if (inner.hasSchema) {
          nestedFound = true;
          if (inner.structured) nestedStructured = true;
          for (const k of inner.allKeys) {
            itemKeys.add(k);
            allKeys.add(k);
          }
        }
      } else if ((propType === "object" || plain(prop.properties)) && plain(prop.properties)) {
        for (const subKey of Object.keys(prop.properties)) {
          const subNorm = normalizeOperationName(subKey);
          if (subNorm) {
            itemKeys.add(subNorm);
            allKeys.add(subNorm);
          }
        }
      }
    }
    // Search-result wrapper detection: `{ results: [{ url, snippet|markdown, title }] }` is web/RAG search, not structured records.
    if (nestedFound && !nestedStructured && !isRecordPropertySet(topKeys)) {
      return { hasSchema: true, structured: false, topKeys, itemKeys, allKeys };
    }
    const structured = nestedStructured || isRecordPropertySet(topKeys) || isRecordPropertySet(itemKeys);
    return { hasSchema: true, structured, topKeys, itemKeys, allKeys };
  }

  return { hasSchema: false, structured: false, topKeys, itemKeys, allKeys };
}

function isRecordPropertySet(keys) {
  if (!keys || keys.size === 0) return false;
  const nonProse = [...keys].filter((k) => !PROSE_ONLY_SCHEMA_KEYS.has(k));
  if (nonProse.length === 0) return false;
  // Web search snippet shape: only title + url/snippet/markdown/score/rank.
  if (nonProse.every((k) => k === "title" || k === "results" || k === "items" || k === "count" || k === "total" || k === "next_cursor" || k === "page")) {
    return false;
  }
  if (nonProse.some((k) => RECORD_SCHEMA_SIGNAL_KEYS.has(k))) return true;
  // Any domain-specific schema key counts as a structured record schema.
  for (const domainSet of Object.values(DOMAIN_SCHEMA_KEYS)) {
    if (nonProse.some((k) => domainSet.has(k))) return true;
  }
  return nonProse.length >= 2;
}

/**
 * Inspects an MCP `outputSchema` (JSON Schema) and reports whether it describes structured domain records.
 * Returns `{ hasSchema: boolean, structured: boolean }`.
 */
export function inspectOutputSchema(outputSchema) {
  const shape = collectSchemaShape(outputSchema);
  return { hasSchema: shape.hasSchema, structured: shape.structured };
}

export function isStructuredRecordSchema(outputSchema) {
  const shape = collectSchemaShape(outputSchema);
  return shape.hasSchema && shape.structured;
}

/** Infers canonical record types from a JSON Schema `outputSchema`. */
export function inferRecordTypesFromSchema(outputSchema) {
  const shape = collectSchemaShape(outputSchema);
  if (!shape.hasSchema || !shape.structured) return [];
  const found = new Set();
  for (const [domain, keySet] of Object.entries(DOMAIN_SCHEMA_KEYS)) {
    for (const key of shape.allKeys) {
      if (keySet.has(key)) {
        found.add(domain);
        break;
      }
    }
  }
  // Composite signal: start + end (+ summary/title/location) indicates calendar events.
  if (
    (shape.allKeys.has("start") || shape.allKeys.has("start_time") || shape.allKeys.has("starts_at")) &&
    (shape.allKeys.has("end") || shape.allKeys.has("end_time") || shape.allKeys.has("ends_at")) &&
    (shape.allKeys.has("summary") || shape.allKeys.has("title") || shape.allKeys.has("location"))
  ) {
    found.add("calendar");
  }
  // Composite signal: due / due_date + completed / done / status indicates tasks.
  if (
    (shape.allKeys.has("due") || shape.allKeys.has("due_date") || shape.allKeys.has("due_at")) &&
    (shape.allKeys.has("completed") || shape.allKeys.has("done") || shape.allKeys.has("status") || shape.allKeys.has("priority"))
  ) {
    found.add("task");
  }
  return SOURCE_RECORD_TYPES.filter((type) => found.has(type));
}

function isSecondarySchema(outputSchema) {
  const shape = collectSchemaShape(outputSchema);
  if (!shape.hasSchema) return false;
  for (const key of shape.topKeys) {
    if (SECONDARY_SCHEMA_COLLECTION_KEYS.has(key)) return true;
  }
  const keys = shape.itemKeys.size > 0 ? shape.itemKeys : shape.allKeys;
  if ((keys.has("from") || keys.has("sender")) && (keys.has("subject") || keys.has("body_preview") || keys.has("thread_id") || keys.has("channel") || keys.has("channel_id"))) {
    return true;
  }
  if (keys.has("inbox") || keys.has("mailbox") || keys.has("email_id") || keys.has("message_id") && (keys.has("from") || keys.has("sender") || keys.has("recipient"))) {
    return true;
  }
  return false;
}

/**
 * Splits an operation into its normalized tokens and classifies its verb structure:
 * supports `list_events`, `calendar__get_events`, `events_list`, `getEvents`, `calendar.get_events`.
 */
function analyzeOperation(rawOperation) {
  const raw = typeof rawOperation === "string" ? rawOperation.trim() : "";
  const norm = normalizeOperationName(raw);
  const tokens = norm ? norm.split("_").filter(Boolean) : [];
  // Detect namespace segments separated by `__`, `.`, `/`, or `:` (e.g. `calendar__get_events`).
  const segments = raw
    .split(/__|[:./]/)
    .map((part) => normalizeOperationName(part))
    .filter(Boolean);
  const actionTokens = segments.length > 1 ? segments[segments.length - 1].split("_").filter(Boolean) : tokens;
  const firstToken = actionTokens[0] || tokens[0] || "";
  const lastToken = actionTokens[actionTokens.length - 1] || tokens[tokens.length - 1] || "";

  let hasReadVerb = READ_VERBS.has(firstToken) || (actionTokens.length >= 2 && READ_VERBS.has(lastToken));
  let hasWriteVerb = WRITE_VERBS.has(firstToken) || (actionTokens.length >= 2 && !READ_VERBS.has(firstToken) && WRITE_VERBS.has(lastToken));

  // Handle prefixed operations like `googlecalendar_events_list` or `calcom_create_booking`
  // where token 0 is a toolkit/service prefix and token 1 is the verb.
  if (!hasReadVerb && !hasWriteVerb && tokens.length >= 2) {
    if (READ_VERBS.has(tokens[1])) hasReadVerb = true;
    else if (WRITE_VERBS.has(tokens[1])) hasWriteVerb = true;
  }
  // Check explicit write verbs appearing as an action segment in multi-segment names (`calendar__create_event`).
  if (segments.length > 1) {
    const segFirst = actionTokens[0] || "";
    if (WRITE_VERBS.has(segFirst)) hasWriteVerb = true;
    if (READ_VERBS.has(segFirst)) hasReadVerb = true;
  }

  return { norm, tokens, segments, actionTokens, firstToken, lastToken, hasReadVerb, hasWriteVerb };
}

/** True when a tool represents mail, messaging, chat, or notifications (always secondary, never primary). */
export function isSecondaryMessagingTool(operation, { outputSchema = null, connector = "" } = {}) {
  const conn = typeof connector === "string" ? connector.trim().toLowerCase() : "";
  if (conn && SECONDARY_CONNECTORS.has(conn)) return true;
  if (outputSchema && isSecondarySchema(outputSchema)) return true;
  const { tokens } = analyzeOperation(operation);
  return tokens.some((tok) => SECONDARY_TOKENS.has(tok));
}

/** True when a tool is web search/fetch, file read, code search, meta/log/admin, or a write/mutation. */
export function isNonPrimaryTool(operation, { inputSchema = null, outputSchema = null, readOnly = undefined, destructive = false } = {}) {
  if (destructive === true || readOnly === false) return true;
  const { norm, tokens, hasReadVerb, hasWriteVerb } = analyzeOperation(operation);
  if (!norm) return true;
  if (NON_PRIMARY_COMPOUND_RE.test(norm)) return true;
  if (hasWriteVerb && !hasReadVerb) return true;
  if (tokens.some((tok) => NON_PRIMARY_TOKENS.has(tok))) return true;

  // Input-schema guard: pure web-fetch or open search query without structured record schema.
  if (plain(inputSchema?.properties)) {
    const req = Array.isArray(inputSchema.required) ? inputSchema.required.map((k) => normalizeOperationName(k)) : [];
    const propKeys = new Set(Object.keys(inputSchema.properties).map((k) => normalizeOperationName(k)));
    if ((propKeys.has("urls") || (req.length === 1 && req[0] === "url")) && /^(?:fetch|get|read|load|open)(?:_|$)/.test(norm)) {
      return true;
    }
    if (req.length === 1 && (req[0] === "query" || req[0] === "q") && !isStructuredRecordSchema(outputSchema)) {
      return true;
    }
  }

  // Output-schema guard: if a schema is declared and is explicitly prose/text/snippets, never primary.
  if (outputSchema) {
    const inspected = inspectOutputSchema(outputSchema);
    if (inspected.hasSchema && !inspected.structured) return true;
  }

  return false;
}

/** True when an operation name looks like a structured record read (fallback when outputSchema is absent). */
export function isStructuredReadOperation(operation) {
  const { norm, tokens, hasReadVerb, hasWriteVerb } = analyzeOperation(operation);
  if (!norm || hasWriteVerb || !hasReadVerb) return false;
  if (NON_PRIMARY_COMPOUND_RE.test(norm)) return false;
  if (tokens.some((tok) => NON_PRIMARY_TOKENS.has(tok))) return false;
  // Bare verb (`get`, `fetch`, `retrieve`, `list`, `read`, `check`) with no record noun is too generic as a heuristic fallback.
  if (tokens.length < 2) return false;
  return true;
}

/** Infers canonical record types from structured tool metadata (outputSchema first, then inputSchema parameter names). */
export function inferRecordTypesFromMetadata({ outputSchema = null, inputSchema = null } = {}) {
  const fromSchema = inferRecordTypesFromSchema(outputSchema);
  if (fromSchema.length > 0) return fromSchema;

  const found = new Set();
  if (plain(inputSchema?.properties)) {
    for (const rawKey of Object.keys(inputSchema.properties)) {
      const key = normalizeOperationName(rawKey);
      for (const [domain, keySet] of Object.entries(DOMAIN_SCHEMA_KEYS)) {
        if (keySet.has(key)) found.add(domain);
      }
    }
  }
  return SOURCE_RECORD_TYPES.filter((type) => found.has(type));
}

/** Fallback heuristic: infers canonical record types from a tool's normalized operation name. */
export function inferRecordTypesFromOperation(operation) {
  const { norm, tokens } = analyzeOperation(operation);
  if (!norm) return [];
  const found = new Set();
  for (const [domain, tokenSet] of Object.entries(DOMAIN_OP_TOKENS)) {
    if (tokens.some((tok) => tokenSet.has(tok))) {
      found.add(domain);
      continue;
    }
    for (const compound of tokenSet) {
      if (compound.includes("_") && norm.includes(compound)) {
        found.add(domain);
        break;
      }
    }
  }
  return SOURCE_RECORD_TYPES.filter((type) => found.has(type));
}

/** Reconciles inferred tool record types with an optional per-connection owner override. */
export function applyOwnerRecordTypes(inferredTypes, ownerRecordTypes) {
  if (ownerRecordTypes === undefined || ownerRecordTypes === null) return inferredTypes;
  if (!Array.isArray(ownerRecordTypes) || ownerRecordTypes.length === 0) return [];
  const validOwner = SOURCE_RECORD_TYPES.filter((t) => ownerRecordTypes.includes(t));
  if (validOwner.length === 0) return [];
  const intersection = inferredTypes.filter((t) => validOwner.includes(t));
  return intersection.length > 0 ? intersection : validOwner;
}

/**
 * Classifies one tool definition by capability and metadata (and optional per-connection owner override).
 * Never inspects MCP server display names.
 */
export function classifyToolCapability(toolDef, { ownerRecordTypes = undefined, connector = "", requireReadOnlyAnnotation = true } = {}) {
  const name = typeof toolDef?.name === "string" ? toolDef.name : typeof toolDef?.operation === "string" ? toolDef.operation : "";
  const annotations = plain(toolDef?.annotations) ? toolDef.annotations : null;
  const destructive = toolDef?.destructive === true || annotations?.destructiveHint === true;
  const hasExplicitReadOnly = typeof toolDef?.readOnly === "boolean" || typeof annotations?.readOnlyHint === "boolean";
  const readOnly = typeof toolDef?.readOnly === "boolean"
    ? toolDef.readOnly && !destructive
    : annotations?.readOnlyHint === true && !destructive;

  const outputSchema = plain(toolDef?.outputSchema) ? toolDef.outputSchema : null;
  const inputSchema = plain(toolDef?.inputSchema) ? toolDef.inputSchema : null;
  const title = typeof toolDef?.title === "string" ? toolDef.title : "";
  const description = typeof toolDef?.description === "string" ? toolDef.description : "";

  if (!name || destructive) {
    return { role: "unknown", recordTypes: [], reason: "destructive_or_missing" };
  }
  if (requireReadOnlyAnnotation && !readOnly) {
    return { role: "unknown", recordTypes: [], reason: "not_read_only" };
  }
  if (!requireReadOnlyAnnotation && hasExplicitReadOnly && !readOnly) {
    return { role: "unknown", recordTypes: [], reason: "not_read_only" };
  }
  // Mail and messaging always stay secondary for every user.
  if (isSecondaryMessagingTool(name, { outputSchema, connector })) {
    return { role: "secondary", recordTypes: [], reason: "secondary_messaging" };
  }
  // Web search/fetch, files, code search, meta/log tools, and write ops are never primary.
  if (isNonPrimaryTool(name, { inputSchema, outputSchema, readOnly: hasExplicitReadOnly ? readOnly : undefined, destructive })) {
    return { role: "unknown", recordTypes: [], reason: "non_primary_tool" };
  }

  const schemaInfo = inspectOutputSchema(outputSchema);
  const structuredRead = schemaInfo.hasSchema ? schemaInfo.structured : isStructuredReadOperation(name);
  if (!structuredRead) {
    return { role: "unknown", recordTypes: [], reason: "not_structured_read" };
  }

  // Metadata first (outputSchema, then inputSchema/description), operation-name heuristic second.
  const fromSchema = inferRecordTypesFromSchema(outputSchema);
  const fromOp = inferRecordTypesFromOperation(name);
  const inferred = fromSchema.length > 0
    ? fromSchema
    : fromOp.length > 0
      ? fromOp
      : inferRecordTypesFromMetadata({ outputSchema, inputSchema, title, description });

  const recordTypes = applyOwnerRecordTypes(inferred, ownerRecordTypes);
  if (recordTypes.length === 0) {
    return { role: "unknown", recordTypes: [], reason: "no_record_type" };
  }
  return { role: "primary", recordTypes, reason: schemaInfo.hasSchema ? "schema" : "heuristic" };
}

/**
 * Classifies a whole connection (an MCP server's listed tool definitions) into its inferred
 * primary-eligible record types, using tool metadata first and name heuristics second.
 */
export function inferConnectionRecordTypes(tools, { connector = "" } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const found = new Set();
  for (const tool of tools) {
    const classified = classifyToolCapability(tool, { connector, requireReadOnlyAnnotation: true });
    if (classified.role === "primary") {
      for (const rt of classified.recordTypes) found.add(rt);
    }
  }
  return SOURCE_RECORD_TYPES.filter((type) => found.has(type));
}

const COMPOSIO_BATCH_DENIED_PREFIXES = new Set([
  "composio_multi_execute_tool",
  "composio_proxy_execute",
  "composio_remote_bash_tool",
  "composio_remote_workbench",
  "composio_manage_connections",
  "composio_manage_skill",
  "composio_submit_feedback",
]);

/**
 * Fail-closed read-only check for inner action slugs dispatched through a batch executor
 * during read-only proactive or upkeep checks. Rejects nested meta-tools and any action
 * that does not clearly express a read-only operation without write/mutation verbs.
 */
export function isReadOnlyBatchActionSlug(rawSlug, liveToolList = null) {
  const slug = typeof rawSlug === "string" ? rawSlug.trim() : "";
  if (!slug) return false;
  const norm = normalizeOperationName(slug);
  if (!norm || COMPOSIO_BATCH_DENIED_PREFIXES.has(norm) || norm.startsWith("composio_")) return false;
  if (Array.isArray(liveToolList)) {
    const upper = slug.toUpperCase();
    const match = liveToolList.find((it) => it && (it.name === slug || String(it.name || "").toUpperCase() === upper));
    if (match?.annotations && typeof match.annotations === "object") {
      return match.annotations.readOnlyHint === true && match.annotations.destructiveHint !== true;
    }
  }
  const analyzed = analyzeOperation(slug);
  if (!analyzed.hasReadVerb || analyzed.hasWriteVerb) return false;
  return true;
}

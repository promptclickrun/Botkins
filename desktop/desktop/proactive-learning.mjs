// A proactive skill is a reusable way to turn particular sources into a suggestion.
// Recipes contain only known operations and source types. Feedback can change which
// ones the bot tries, without writing to its profile, installed skills or permissions.
import { createHash } from "node:crypto";

export const METHODS = {
  prepare: "Work back from a commitment to something the person can prepare ahead of time.",
  connect: "Connect two facts the person encountered separately and explain the implication.",
  discover: "Find an opportunity to pursue a stated interest or goal, including one they haven't asked about.",
  unblock: "Identify a dependency and suggest the smallest next step that would unblock it.",
  alert: "Identify a material change or deadline and what the person can do about it.",
};
// The model may compose a short procedure out of these checks. Only the step IDs
// survive a run, so fetched text can never become instructions in a learned skill.
export const SKILL_STEPS = {
  window: "Find a usable window before a commitment.",
  prerequisite: "Identify a prerequisite and verify that it is still outstanding.",
  recurrence: "Check whether a pattern recurs on separate occasions.",
  fit: "Test an opportunity against the person's stated constraints.",
  alternatives: "Compare feasible options against the person's priorities.",
  change: "Find what has changed since the person last considered this.",
};
const SOURCES = { goal: "open goals", memory: "saved memory", chat: "past conversations", signal: "Botkins activity", live: "a connected source" };
const METHOD_LABELS = { prepare: "Preparation", connect: "Connections", discover: "Discovery", unblock: "Unblocking work", alert: "Alerts" };
export const VERIFICATION_STATUSES = Object.freeze(["verified", "gentle_check", "secondary_only", "unverified", "failed"]);
export const VERIFICATION_REASON_CODES = Object.freeze([
  "secondary_only",
  "unverified",
  "failed",
  "pending_unrechecked",
  "missing_primary_evidence",
  "mismatched_primary_evidence",
  "not_gentle_question",
]);
const SECONDARY_CONNECTORS = new Set([
  "mac_mail", "mac_imessage", "gmail", "outlook_mail", "imap", "mail", "email",
  "slack", "discord", "telegram", "whatsapp", "teams", "microsoft_teams",
  "sms", "twilio", "mailgun", "sendgrid", "postmark", "intercom", "front",
  "helpscout", "twitter", "x", "reddit", "linkedin", "facebook", "instagram",
  "rss", "news",
]);
const SECONDARY_OP_RE = /(?:^|_)(?:mail|email|emails|gmail|imap|inbox|mailbox|imessage|sms|mms|message|messages|messaging|text|texts|chat|chats|channel_history|conversation|conversations|notification|notifications|notify|digest|newsletter|newsletters|mention|mentions)(?:$|_)/;
const NON_PRIMARY_OP_RE = /(?:^|_)(?:search|query|grep|browse|scrape|crawl|crawler|web|http|curl|file|files|file_contents|directory|repo|repositories|wiki|wikipedia|docs|pages|create|update|patch|edit|delete|remove|post|send|reply|close|merge|cancel|archive|comment|add|set|put|trigger|run|execute|manage_connections)(?:$|_)/;

// Positively allowlisted authoritative read operations per trusted connector, mapped to record types.
// Generic searches, code searches, file reads, web fetches, and unknown connectors default closed to "unknown".
const AUTHORITATIVE_CONNECTOR_RULES = [
  {
    connectors: new Set(["googlecalendar", "google_calendar", "gcal", "calendar", "caldav", "calendly"]),
    opRe: /^(?:get|list|find|fetch|retrieve|check)_(?:event|events|calendar|calendars|calendar_event|calendar_events|calendar_view|appointment|appointments|freebusy|availability|busy|schedule|schedules)(?:_.*)?$|^freebusy$/,
    recordTypes: ["calendar"],
  },
  {
    connectors: new Set(["outlook", "microsoft", "microsoft_calendar", "office365"]),
    opRe: /^(?:get|list|find|fetch|retrieve|check)_(?:event|events|calendar|calendars|calendar_event|calendar_events|calendar_view|schedule)(?:_.*)?$/,
    recordTypes: ["calendar"],
  },
  {
    connectors: new Set(["shopify", "woocommerce", "bigcommerce", "amazon", "shippo", "easypost", "aftership", "ups", "fedex", "usps", "dhl"]),
    opRe: /^(?:get|list|fetch|retrieve|track)_(?:order|orders|fulfillment|fulfillments|shipment|shipments|tracking|package|packages|parcel|parcels|delivery|deliveries|return|returns)(?:_.*)?$/,
    recordTypes: ["order"],
  },
  {
    connectors: new Set(["stripe", "square", "quickbooks", "xero", "plaid", "paypal", "venmo", "freshbooks", "chargebee", "recurly", "braintree"]),
    opRe: /^(?:get|list|fetch|retrieve)_(?:invoice|invoices|payment|payments|payment_intent|payment_intents|charge|charges|balance|balances|account|accounts|transaction|transactions|subscription|subscriptions|bill|bills|receipt|receipts|refund|refunds|payout|payouts)(?:_.*)?$/,
    recordTypes: ["billing"],
  },
  {
    connectors: new Set(["github", "gitlab", "bitbucket", "linear", "jira", "pagerduty", "sentry", "datadog", "zendesk"]),
    opRe: /^(?:get|list|fetch|retrieve)_(?:issue|issues|pull|pulls|pull_request|pull_requests|merge_request|merge_requests|pr|ticket|tickets|incident|incidents|workflow_run|workflow_runs|check_run|check_runs|check_suite|deployment|deployments|release|releases|latest_release|commit|commits|alert|alerts|monitor|monitors|pipeline|pipelines|job|jobs|build|builds)(?:_.*)?$/,
    recordTypes: ["issue"],
  },
  {
    connectors: new Set(["asana", "todoist", "trello", "clickup", "monday", "google_tasks", "googletasks", "microsoft_todo", "ticktick", "things"]),
    opRe: /^(?:get|list|fetch|retrieve)_(?:task|tasks|todo|todos|card|cards|item|items|project_tasks|reminder|reminders)(?:_.*)?$/,
    recordTypes: ["task"],
  },
  {
    connectors: new Set(["flightaware", "amadeus", "skyscanner", "tripit", "booking", "airbnb", "expedia", "united", "delta", "americanairlines"]),
    opRe: /^(?:get|list|fetch|retrieve|check)_(?:flight|flights|flight_status|booking|bookings|reservation|reservations|itinerary|itineraries|trip|trips|train|trains|boarding_pass)(?:_.*)?$/,
    recordTypes: ["travel"],
  },
  {
    connectors: new Set(["homeassistant", "smartthings", "nest", "ecobee", "august", "schlage", "ring"]),
    opRe: /^(?:get|list|fetch|retrieve)_(?:state|states|entity|entity_state|device|devices|sensor|sensors|lock|locks|thermostat|alarm|climate)(?:_.*)?$/,
    recordTypes: ["home"],
  },
  {
    connectors: new Set(["openweather", "openweathermap", "weather", "weatherapi", "tomorrow", "nws"]),
    opRe: /^(?:get|fetch|retrieve)_(?:weather|forecast|current_weather|alerts|weather_alerts)(?:_.*)?$/,
    recordTypes: ["weather"],
  },
];

// Trusted connector prefixes for Composio canonical tool slugs (sorted longest-first for prefix matching).
const COMPOSIO_KNOWN_CONNECTORS = [
  ...new Set([
    ...SECONDARY_CONNECTORS,
    ...AUTHORITATIVE_CONNECTOR_RULES.flatMap((rule) => [...rule.connectors]),
  ]),
].sort((a, b) => b.length - a.length);

// Trusted remote HTTPS hosts and official stdio MCP packages -> canonical connector name.
// User-editable MCP server display names are never consulted.
const TRUSTED_MCP_HOST_RULES = [
  { connector: "github", match: (h) => h === "api.githubcopilot.com" || h === "mcp.github.com" || h === "api.github.com" },
  { connector: "linear", match: (h) => h === "mcp.linear.app" },
  { connector: "jira", match: (h) => h === "mcp.atlassian.com" || h.endsWith(".atlassian.net") },
  { connector: "stripe", match: (h) => h === "mcp.stripe.com" },
  { connector: "shopify", match: (h) => h === "mcp.shopify.com" || h.endsWith(".myshopify.com") },
  { connector: "googlecalendar", match: (h) => h === "www.googleapis.com" || h === "calendar.googleapis.com" },
  { connector: "microsoft", match: (h) => h === "graph.microsoft.com" },
  { connector: "asana", match: (h) => h === "mcp.asana.com" },
  { connector: "pagerduty", match: (h) => h === "mcp.pagerduty.com" },
  { connector: "sentry", match: (h) => h === "mcp.sentry.dev" },
  { connector: "datadog", match: (h) => h === "mcp.datadoghq.com" },
  { connector: "square", match: (h) => h === "mcp.squareup.com" },
  { connector: "plaid", match: (h) => h === "mcp.plaid.com" },
];
const TRUSTED_STDIO_PACKAGES = [
  { connector: "github", re: /(?:^|\/)(?:@modelcontextprotocol\/server-github|github-mcp-server)(?:@|$)/i },
  { connector: "linear", re: /(?:^|\/)(?:@linear\/mcp|linear-mcp-server)(?:@|$)/i },
  { connector: "stripe", re: /(?:^|\/)(?:@stripe\/mcp|@stripe\/agent-toolkit)(?:@|$)/i },
];
const ALL_KNOWN_TRUSTED_CONNECTORS = new Set(
  AUTHORITATIVE_CONNECTOR_RULES.flatMap((rule) => [...rule.connectors]),
);

const CANDIDATE_DOMAIN_PATTERNS = {
  calendar: /\b(?:calendar|meeting|meetings|appointment|appointments|event|events|standup|dentist|doctor|interview|reschedule|rescheduled|calendar\s+invite|moved\s+to\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d))\b/i,
  order: /\b(?:order|orders|package|packages|parcel|parcels|shipment|shipments|shipped|delivery|deliveries|delivered|carrier|tracking|fulfillment|backorder|backordered|return\s+label|out\s+for\s+delivery)\b/i,
  billing: /\b(?:invoice|invoices|bill|bills|billing|payment|payments|charge|charged|card\s+declined|overdue|unpaid|past[\s-]due|balance|overdrawn|subscription|renewed|refund|refunded|payout|bank\s+account)\b/i,
  travel: /\b(?:flight|flights|airline|boarding|gate\s+[a-z0-9]|terminal\s+[a-z0-9]|train|rail|itinerary|hotel|check-?in|booking|reservation|departs|departed|departure|layover)\b/i,
  issue: /\b(?:issue|issues|pull\s+request|\bpr\b|merge\s+request|commit|commits|branch|workflow|ci\b|build|deploy|deployment|release|ticket|tickets|incident|outage|monitor|sentry|github|gitlab|linear|jira|pagerduty|datadog)\b/i,
  task: /\b(?:task|tasks|todo|to-do|milestone|sprint|todoist|asana|trello|clickup)\b/i,
  home: /\b(?:front\s+door|back\s+door|garage|door\s+(?:is\s+)?(?:open|unlocked|locked)|lock|unlocked|thermostat|sensor|alarm|hvac|home\s+assistant|water\s+leak)\b/i,
  weather: /\b(?:weather|forecast|rainstorm|storm|snowstorm|freeze\s+warning|frost\s+advisory|heat\s+advisory|hurricane|tornado|flood\s+warning)\b/i,
};

const SOURCE_ID_KEYS = new Set([
  "id", "order_id", "orderid", "order_number", "ordernumber",
  "invoice_id", "invoiceid", "invoice_number", "invoicenumber",
  "event_id", "eventid", "issue_number", "issuenumber", "issue_id", "issueid",
  "pull_number", "pullnumber", "pr_number", "prnumber",
  "ticket_id", "ticketid", "booking_id", "bookingid", "reservation_id", "reservationid",
  "confirmation_code", "confirmationcode", "tracking_number", "trackingnumber",
  "flight_number", "flightnumber", "task_id", "taskid", "entity_id", "entityid",
  "number", "key", "code", "subscription_id", "subscriptionid",
  "payment_intent_id", "paymentintentid",
]);

const RECORD_COLLECTION_KEYS = [
  "items", "orders", "events", "issues", "pulls", "pull_requests", "invoices",
  "payments", "charges", "transactions", "subscriptions", "flights", "bookings",
  "reservations", "tasks", "tickets", "shipments", "fulfillments", "deliveries",
  "packages", "entities", "states", "records", "results", "value", "data", "response_data",
];
const SINGLE_RECORD_WRAPPER_KEYS = [
  "order", "event", "invoice", "issue", "pull_request", "ticket", "flight",
  "booking", "reservation", "task", "shipment", "package", "entity", "state",
  "payment", "subscription", "charge", "item", "record", "result", "response", "data", "response_data",
];
const RECORD_STATUS_KEYS = new Set([
  "status", "state", "fulfillment_status", "fulfillmentstatus", "delivery_status",
  "deliverystatus", "shipment_status", "shipmentstatus", "shipping_status", "shippingstatus",
  "payment_status", "paymentstatus", "financial_status", "financialstatus",
  "invoice_status", "invoicestatus", "order_status", "orderstatus",
  "flight_status", "flightstatus", "booking_status", "bookingstatus",
  "event_status", "eventstatus", "check_status", "checkstatus",
  "conclusion", "phase", "stage", "condition", "availability",
]);
const RECORD_BOOL_STATUS_KEYS = {
  cancelled: ["cancelled", null],
  canceled: ["cancelled", null],
  paid: ["paid", "unpaid"],
  closed: ["closed", "open"],
  overdue: ["overdue", null],
  delayed: ["delayed", null],
  locked: ["locked", "unlocked"],
  unlocked: ["unlocked", "locked"],
  expired: ["expired", null],
  refunded: ["refunded", null],
  delivered: ["delivered", null],
  shipped: ["shipped", null],
  confirmed: ["confirmed", null],
};
const RECORD_WHEN_KEYS = new Set([
  "start", "start_time", "starttime", "datetime", "date_time", "end", "end_time", "endtime",
  "due", "due_date", "duedate", "due_at", "departure", "departure_time", "boarding",
  "boarding_time", "arrival", "arrival_time", "scheduled_at", "scheduled", "eta",
  "estimated_delivery", "time", "date", "expires_at", "renewal_date",
]);
const RECORD_LOCATION_KEYS = new Set([
  "location", "gate", "terminal", "venue", "room", "suite", "platform", "airport", "origin", "destination",
]);
const RECORD_AMOUNT_KEYS = new Set([
  "amount", "amount_due", "amount_paid", "amount_remaining", "total", "total_price", "balance", "subtotal", "price", "charge",
]);
const RECORD_LABEL_KEYS = new Set([
  "title", "summary", "subject", "name", "detail", "reason", "status_detail", "headline", "event",
]);
const RECORD_SUBOBJECT_KEYS = new Set([
  "fulfillment", "shipment", "payment", "departure", "arrival", "start", "end", "attributes",
]);
const LABEL_STOP_WORDS = new Set([
  "this", "that", "with", "from", "your", "have", "been", "were", "will", "into", "about",
  "order", "orders", "event", "events", "issue", "issues", "invoice", "invoices", "flight",
  "flights", "task", "tasks", "status", "state", "check", "today", "tomorrow", "shows",
  "showed", "currently", "item", "items", "record", "records", "account", "primary", "source",
]);
const MONTHS_BY_PREFIX = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};
const WEEKDAYS_BY_INDEX = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_MAP = {
  sunday: "sun", sun: "sun", monday: "mon", mon: "mon", tuesday: "tue", tue: "tue",
  wednesday: "wed", wed: "wed", thursday: "thu", thu: "thu", friday: "fri", fri: "fri",
  saturday: "sat", sat: "sat",
};

const CANONICAL_STATUS_RULES = [
  {
    key: "cancelled",
    valueRe: /\b(?:cancel(?:led|ed|lation)?|void(?:ed)?|aborted|revoked|deleted)\b/i,
    claimRe: /\b(?:cancel(?:led|ed|lation)|void(?:ed)?|aborted|revoked)\b/i,
  },
  {
    key: "delivered",
    valueRe: /\b(?:delivered|fulfilled|received|completed|complete|picked[\s_-]*up)\b/i,
    claimRe: /\b(?:delivered|fulfilled|picked[\s-]+up)\b/i,
  },
  {
    key: "shipped",
    valueRe: /\b(?:shipped|in[\s_-]*transit|dispatched|out[\s_-]*for[\s_-]*delivery|en[\s_-]*route)\b/i,
    claimRe: /\b(?:shipped|in[\s-]+transit|dispatched|out[\s-]+for[\s-]+delivery|en[\s-]+route)\b/i,
  },
  {
    key: "delayed",
    valueRe: /\b(?:delayed|delay|late|held|customs[\s_-]*hold|backorder(?:ed)?|stuck|postponed|pushed[\s_-]*back|behind[\s_-]*schedule)\b/i,
    claimRe: /\b(?:delayed|delay|backorder(?:ed)?|postponed|pushed[\s-]+back|customs[\s-]+hold|behind[\s-]+schedule)\b/i,
  },
  {
    key: "pending",
    valueRe: /\b(?:pending|processing|unfulfilled|queued|awaiting|in[\s_-]*progress)\b/i,
    claimRe: /\b(?:pending|processing|unfulfilled|awaiting)\b/i,
  },
  {
    key: "returned",
    valueRe: /\b(?:returned|return[\s_-]*initiated|rma)\b/i,
    claimRe: /\b(?:returned|rma)\b/i,
  },
  {
    key: "refunded",
    valueRe: /\b(?:refunded|partially[\s_-]*refunded|credited)\b/i,
    claimRe: /\b(?:refunded|credited)\b/i,
  },
  {
    key: "paid",
    valueRe: /\b(?:paid|settled|cleared)\b/i,
    claimRe: /\b(?:paid|settled)\b/i,
  },
  {
    key: "unpaid",
    valueRe: /\b(?:unpaid|not[\s_-]*paid|uncollectible|open[\s_-]*invoice)\b/i,
    claimRe: /\b(?:unpaid|not[\s-]+paid)\b/i,
  },
  {
    key: "overdue",
    valueRe: /\b(?:overdue|past[\s_-]*due|delinquent|late[\s_-]*payment)\b/i,
    claimRe: /\b(?:overdue|past[\s-]+due|delinquent)\b/i,
  },
  {
    key: "failed",
    valueRe: /\b(?:failed|failure|failing|declined|rejected|bounced|error|broken|down|offline|outage|degraded|timed[\s_-]*out)\b/i,
    claimRe: /\b(?:failed|failure|failing|declined|rejected|bounced|offline|outage|degraded|timed[\s-]+out)\b/i,
  },
  {
    key: "confirmed",
    valueRe: /\b(?:confirmed|accepted|booked|on[\s_-]*time|valid|active|healthy|passing|succeeded|success|online)\b/i,
    claimRe: /\b(?:confirmed|booked|on[\s-]+time|passing|succeeded)\b/i,
  },
  {
    key: "rescheduled",
    valueRe: /\b(?:rescheduled|moved|shifted|changed)\b/i,
    claimRe: /\b(?:rescheduled|moved\s+to|shifted\s+to)\b/i,
  },
  {
    key: "closed",
    valueRe: /\b(?:closed|merged|resolved|shut)\b/i,
    claimRe: /\b(?:closed|merged|resolved)\b/i,
  },
  {
    key: "open",
    valueRe: /\b(?:open|opened|reopened)\b/i,
    claimRe: /\b(?:(?:is|are|was|were|still|remains?|left|status[:\s]+)\s+open|reopened|open\s+(?:issue|pr|pull\s+request|ticket|invoice|incident))\b/i,
  },
  {
    key: "locked",
    valueRe: /\b(?:locked|armed|secured)\b/i,
    claimRe: /\b(?:locked|armed)\b/i,
  },
  {
    key: "unlocked",
    valueRe: /\b(?:unlocked|disarmed|ajar|left[\s_-]*open)\b/i,
    claimRe: /\b(?:unlocked|disarmed|ajar|left\s+open)\b/i,
  },
  {
    key: "expired",
    valueRe: /\b(?:expired|expiring|lapsed|suspended|terminated)\b/i,
    claimRe: /\b(?:expired|expiring|lapsed|suspended|terminated)\b/i,
  },
  {
    key: "boarding",
    valueRe: /\b(?:boarding|now[\s_-]*boarding|final[\s_-]*call)\b/i,
    claimRe: /\b(?:boarding|boards|final\s+call)\b/i,
  },
  {
    key: "departed",
    valueRe: /\b(?:departed|in[\s_-]*air|airborne|took[\s_-]*off)\b/i,
    claimRe: /\b(?:departed|airborne|took\s+off)\b/i,
  },
  {
    key: "arrived",
    valueRe: /\b(?:arrived|landed)\b/i,
    claimRe: /\b(?:arrived|landed)\b/i,
  },
];
const NEGATION_PREFIX_SRC =
  "(?:not|never|no\\s+longer|hasn't|haven't|wasn't|weren't|isn't|aren't|has\\s+not|have\\s+not|was\\s+not|were\\s+not|is\\s+not|are\\s+not)\\s+(?:yet\\s+|been\\s+)?";

const GENTLE_QUESTION_START_RE = /^(?:is|are|was|were|has|have|had|did|do|does|can|could|would|should|might|may|will|still|want|wondering|any update)\b/i;
const GENTLE_TOPIC_CHARS_RE = /^[A-Za-z0-9#'/ -]+$/;
const GENTLE_TOPIC_FORBIDDEN_WORDS = new Set([
  // Verbs, auxiliaries, modals, clauses, and presuppositions
  "is", "are", "was", "were", "be", "been", "being", "am",
  "has", "have", "had", "do", "does", "did",
  "will", "would", "should", "could", "can", "may", "might", "must",
  "that", "which", "who", "whom", "whose", "because", "since",
  "now", "already", "still", "just", "after", "when", "while", "if", "whether",
  "confirm", "check", "reschedule", "cancel", "reorder", "pay", "reply", "update",
  "says", "said", "shows", "showed", "mentions", "mentioned", "indicates", "reports",
  // State, status, change, or event assertions that cannot appear in a neutral topic
  "cancelled", "canceled", "moved", "rescheduled", "delayed", "postponed", "shifted",
  "changed", "updated", "failed", "failing", "declined", "rejected", "denied",
  "overdue", "unpaid", "expired", "expiring", "closed", "blocked", "shipped",
  "delivered", "arrived", "departed", "departs", "bounced", "charged", "billed",
  "refunded", "suspended", "revoked", "broken", "down", "offline", "unlocked",
  "open", "ready", "missing", "lost", "stolen", "breached", "overdrawn",
  "backordered", "sold", "outage", "error", "warning", "alert", "urgent",
  "confirmed", "booked", "dropped", "increased", "renewed",
]);
export const GENTLE_CHECK_WHY = "This has not been confirmed against the primary source yet.";
export const GENTLE_CHECK_NEXT = "Reply if you want me to check the primary source, or ignore this if it is already handled.";

// Factual claim detection on final delivered text, independent of model-declared method or timeSensitive.
const FACTUAL_COPULA_STATE_RE = /\b(?:has|have|had|is|are|was|were|got|been|became|becomes)\s+(?:now\s+|just\s+|already\s+|currently\s+|recently\s+|still\s+|no\s+longer\s+)?(?:been\s+)?(?:moved|rescheduled|cancelled|canceled|delayed|postponed|pushed\s+back|shifted|changed|updated|failed|failing|declined|rejected|denied|overdue|unpaid|past[\s-]due|expired|expiring|closed|blocked|shipped|delivered|arrived|departed|returned|bounced|charged|billed|deducted|refunded|suspended|revoked|broken|down|offline|unlocked|left\s+open|detected|issued|triggered|flagged|merged|reopened|backordered|sold\s+out|out\s+of\s+stock|overdrawn|degraded|impacted|breached|compromised|ready\s+for\s+pickup|out\s+for\s+delivery|confirmed|booked|scheduled|due\s+(?:today|tomorrow|tonight|now|soon|this\s+week|in\s+\d+)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i;
const FACTUAL_DIRECT_CHANGE_RE = /\b(?:moved\s+to|rescheduled\s+(?:to|for)|cancelled|canceled|postponed|pushed\s+back|delayed|shipped|delivered|arrived|departed|departs|leaves\s+(?:at|from|in|early|late)|starts\s+at\s+\d|opens\s+at\s+\d|closes\s+at\s+\d|closed\s+(?:early|permanently|today|down)|changed\s+to|dropped\s+(?:to|below|by)|rose\s+(?:to|above|by)|increased\s+(?:to|by)|expired|overdue|unpaid|past[\s-]due|bounced|declined|overdrawn|backordered|sold\s+out|out\s+of\s+stock|out\s+for\s+delivery|suspended|revoked|refunded|renewed\s+(?:today|yesterday|on|for)|charged\s+\$?\d|billed\s+\$?\d|failed|no\s+longer\s+(?:accepts|offers|available|open|valid|active|scheduled|running|working)|is\s+now\s+(?:at|on|in|open|closed|due|live|available|unavailable|free|full|required))\b/i;
const FACTUAL_SUBJECT_STATUS_RE = /\b(?:meeting|appointment|event|call|standup|dentist|doctor|interview|order|package|parcel|shipment|delivery|invoice|bill|payment|charge|card|account|balance|subscription|flight|train|hotel|booking|reservation|gate|issue|pr|pull\s+request|build|ci|workflow|deploy|deployment|release|service|server|incident|door|lock|garage|alarm|sensor|thermostat|prescription|deadline)\b[^.?!]{0,35}\b(?:due\s+(?:today|tomorrow|tonight|now|soon|in\s+\d+)|locked|unlocked|offline|down|broken|missing|delayed|cancelled|canceled|moved|rescheduled|overdue|unpaid|expired|failed|declined|shipped|delivered|ready|confirmed|open\s+at|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i;
const FACTUAL_HEARSAY_RE = /\b(?:(?:email|mail|message|text|sms|slack|notification|alert|snippet|post|article|search|digest|newsletter)\s+(?:says|said|shows|showed|states|stated|mentions|mentioned|indicates|indicated|reports|reported|confirms|confirmed|claims|claimed)|according\s+to\s+(?:an?|the)\s+(?:email|mail|message|text|notification|snippet|search|post|report)|reportedly)\b/i;
const FACTUAL_PRESUPPOSITION_RE = /\b(?:now\s+that|given\s+that)\b/i;

const COMPOSIO_META_DISCOVERY_TOOLS = new Set(["composio_search_tools", "composio_manage_connections"]);
const COMPOSIO_META_EXEC_TOOLS = new Set(["composio_multi_execute_tool"]);

function extractMetaToolEntries(args) {
  if (!args || typeof args !== "object") return [];
  const entries = [];
  for (const key of ["tools", "actions", "calls"]) {
    if (Array.isArray(args[key])) {
      for (const item of args[key]) {
        const slug = item && typeof item === "object"
          ? (item.tool_slug ?? item.toolSlug ?? item.slug ?? item.tool ?? item.name)
          : "";
        const itemArgs = item && typeof item === "object" ? (item.arguments ?? item.args ?? item.input ?? null) : null;
        entries.push({ slug: typeof slug === "string" ? slug.trim() : "", args: itemArgs });
      }
    }
  }
  const single = args.tool_slug ?? args.toolSlug ?? args.slug ?? args.toolkit;
  if (typeof single === "string" && single.trim()) {
    entries.push({ slug: single.trim(), args: args.arguments ?? args.args ?? args });
  }
  return entries;
}

function normalizeRecordId(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^#+/, "").toLowerCase();
  if (!cleaned || cleaned.length > 32) return "";
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cleaned)) return "";
  return cleaned;
}

function collectIdsFromObject(obj, out, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4 || out.size >= 16) return;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 12)) collectIdsFromObject(item, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (out.size >= 16) return;
    if (SOURCE_ID_KEYS.has(k.toLowerCase()) && (typeof v === "string" || typeof v === "number")) {
      const id = normalizeRecordId(v);
      if (id && /\d/.test(id)) out.add(id);
    } else if (v && typeof v === "object") {
      collectIdsFromObject(v, out, depth + 1);
    }
  }
}

function collectIdsFromText(text, out) {
  if (typeof text !== "string" || !text || out.size >= 16) return;
  for (const m of text.matchAll(/(?:^|[\s(])#([a-z0-9][a-z0-9_-]{0,23})\b/gi)) {
    const id = normalizeRecordId(m[1]);
    if (id && /\d/.test(id) && out.size < 16) out.add(id);
  }
  for (const m of text.matchAll(
    /\b(?:order|invoice|issue|pr|pull\s+request|ticket|booking|reservation|shipment|package|parcel|tracking|confirmation|flight|train|case|incident|account|bill)s?\s+(?:(?:no\.?|num\.?|number|id)s?\s+)?((?:#?[a-z0-9][a-z0-9_-]{0,23})(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|&|\/)\s+)#?[a-z0-9][a-z0-9_-]{0,23})*)\b/gi,
  )) {
    for (const token of m[1].split(/(?:\s*,\s*(?:and\s+)?|\s+(?:and|&|\/)\s+)/i)) {
      const raw = token.trim().replace(/^#+/, "");
      if (!raw) continue;
      if (/^\d{1,2}(?::\d{2})?\s*(?:am|pm)$/i.test(raw)) continue;
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) continue;
      const id = normalizeRecordId(raw);
      if (id && /\d/.test(id) && out.size < 16) out.add(id);
    }
  }
  for (const m of text.matchAll(/\b([A-Z]{2,8}-\d{1,7})\b/g)) {
    const id = normalizeRecordId(m[1]);
    if (id && out.size < 16) out.add(id);
  }
}

function extractSignificantWords(text, limit = 24) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]{4,24}/g)) {
    const word = m[0];
    if (LABEL_STOP_WORDS.has(word) || /^\d+$/.test(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= limit) break;
  }
  return out;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function extractClockTimeTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  if (/\bnoon\b/i.test(text)) out.add("t:12:00");
  if (/\bmidnight\b/i.test(text)) out.add("t:00:00");
  for (const m of text.matchAll(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/gi)) {
    let hour = Number(m[1]) % 12;
    if (m[3].toLowerCase() === "pm") hour += 12;
    const min = m[2] ? Number(m[2]) : 0;
    out.add(`t:${pad2(hour)}:${pad2(min)}`);
  }
  for (const m of text.matchAll(/(?:^|[\sT(])([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?!\s*(?:am|pm)\b)/gi)) {
    const hour = Number(m[1]);
    const min = Number(m[2]);
    out.add(`t:${pad2(hour)}:${pad2(min)}`);
  }
  for (const m of text.matchAll(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/gi)) {
    const parsed = new Date(m[0]);
    if (Number.isFinite(parsed.getTime())) {
      out.add(`t:${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`);
    }
  }
  return [...out];
}

function extractDateAndWeekdayTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      out.add(`d:${m[1]}-${m[2]}-${m[3]}`);
      out.add(`md:${m[2]}-${m[3]}`);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (Number.isFinite(dt.getTime())) out.add(`w:${WEEKDAYS_BY_INDEX[dt.getUTCDay()]}`);
    }
  }
  for (const m of text.matchAll(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi,
  )) {
    const month = MONTHS_BY_PREFIX[m[1].slice(0, 3).toLowerCase()];
    const day = Number(m[2]);
    if (month && day >= 1 && day <= 31) out.add(`md:${month}-${pad2(day)}`);
  }
  for (const m of text.matchAll(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
    const wd = WEEKDAY_MAP[m[1].toLowerCase()];
    if (wd) out.add(`w:${wd}`);
  }
  return [...out];
}

function extractScheduleTokens(text) {
  return [...new Set([...extractClockTimeTokens(text), ...extractDateAndWeekdayTokens(text)])];
}

function extractLocationTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  for (const m of text.matchAll(/\b(gate|terminal|platform|track|room|suite)\s+([a-z]{0,2}\d[a-z0-9-]{0,7})\b/gi)) {
    out.add(`${m[1].toLowerCase()}:${m[2].toLowerCase()}`);
  }
  for (const m of text.matchAll(/\b(gate|terminal)\s+([A-Z])(?=\s|$|[.,?!])/g)) {
    out.add(`${m[1].toLowerCase()}:${m[2].toLowerCase()}`);
  }
  return [...out];
}

function extractAmountTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  for (const m of text.matchAll(/\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n)) out.add(`$${n.toFixed(2)}`);
  }
  return [...out];
}

function extractObservedStatusesFromText(text, out) {
  if (typeof text !== "string" || !text) return;
  for (const rule of CANONICAL_STATUS_RULES) {
    if (!rule.valueRe.test(text)) continue;
    const negRe = new RegExp(`\\b${NEGATION_PREFIX_SRC}(?:${rule.valueRe.source})`, "i");
    if (negRe.test(text)) continue;
    out.add(rule.key);
  }
}

function extractCandidateStatuses(text) {
  const positive = [];
  const negated = [];
  if (typeof text !== "string" || !text) return { positive, negated };
  for (const rule of CANONICAL_STATUS_RULES) {
    const negRe = new RegExp(`\\b${NEGATION_PREFIX_SRC}(?:${rule.claimRe.source})`, "i");
    if (negRe.test(text)) {
      negated.push(rule.key);
      continue;
    }
    if (rule.claimRe.test(text)) positive.push(rule.key);
  }
  return { positive, negated };
}

function collectRecordIdsShallow(obj, out) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (SOURCE_ID_KEYS.has(lower) && (typeof v === "string" || typeof v === "number")) {
      const id = normalizeRecordId(v);
      if (id && (/\d/.test(id) || lower === "entity_id" || lower === "entityid")) out.add(id);
    } else if (v && typeof v === "object" && !Array.isArray(v) && RECORD_SUBOBJECT_KEYS.has(lower)) {
      for (const [sk, sv] of Object.entries(v)) {
        const sLower = sk.toLowerCase();
        if (SOURCE_ID_KEYS.has(sLower) && (typeof sv === "string" || typeof sv === "number")) {
          const id = normalizeRecordId(sv);
          if (id && /\d/.test(id)) out.add(id);
        }
      }
    }
  }
}

function buildRecordFromObject(obj, fallbackIds = []) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const ids = new Set();
  const canonicalStatuses = new Set();
  const whenTokens = new Set();
  const locationTokens = new Set();
  const amountTokens = new Set();
  const labelTokens = new Set();
  const hasCurrency = typeof obj.currency === "string" && obj.currency.trim().length > 0;

  collectRecordIdsShallow(obj, ids);
  if (ids.size === 0) {
    for (const id of fallbackIds) ids.add(id);
  }

  const inspectFields = (source, allowRecurse) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    for (const [k, v] of Object.entries(source)) {
      const lower = k.toLowerCase();
      if (typeof v === "boolean" && Object.hasOwn(RECORD_BOOL_STATUS_KEYS, lower)) {
        const mapped = RECORD_BOOL_STATUS_KEYS[lower][v ? 0 : 1];
        if (mapped) canonicalStatuses.add(mapped);
      } else if (RECORD_STATUS_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        extractObservedStatusesFromText(v, canonicalStatuses);
      }
      if (RECORD_WHEN_KEYS.has(lower)) {
        if (typeof v === "string" && v.trim()) {
          for (const tok of extractScheduleTokens(v)) whenTokens.add(tok);
        } else if (v && typeof v === "object" && !Array.isArray(v)) {
          for (const subVal of Object.values(v)) {
            if (typeof subVal === "string" && subVal.trim()) {
              for (const tok of extractScheduleTokens(subVal)) whenTokens.add(tok);
            }
          }
        }
      }
      if (RECORD_LOCATION_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        const trimmed = v.trim();
        for (const tok of extractLocationTokens(trimmed)) locationTokens.add(tok);
        if (lower === "gate" || lower === "terminal" || lower === "platform" || lower === "room" || lower === "suite") {
          const cleanLoc = trimmed.replace(new RegExp(`^${lower}\\s+`, "i"), "").trim().toLowerCase();
          if (cleanLoc && /^[a-z0-9][a-z0-9-]{0,10}$/.test(cleanLoc)) {
            locationTokens.add(`${lower}:${cleanLoc}`);
          }
        }
        for (const w of extractSignificantWords(trimmed, 8)) labelTokens.add(w);
      }
      if (RECORD_AMOUNT_KEYS.has(lower)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          amountTokens.add(`$${v.toFixed(2)}`);
          if (hasCurrency && Number.isInteger(v) && Math.abs(v) >= 100) {
            amountTokens.add(`$${(v / 100).toFixed(2)}`);
          }
        } else if (typeof v === "string" && v.trim()) {
          for (const tok of extractAmountTokens(v)) amountTokens.add(tok);
          const numeric = Number(v.replace(/[$,\s]/g, ""));
          if (Number.isFinite(numeric)) amountTokens.add(`$${numeric.toFixed(2)}`);
        }
      }
      if (RECORD_LABEL_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        for (const w of extractSignificantWords(v, 16)) labelTokens.add(w);
      }
      if (allowRecurse && v && typeof v === "object" && !Array.isArray(v) && RECORD_SUBOBJECT_KEYS.has(lower)) {
        inspectFields(v, false);
      }
    }
  };

  inspectFields(obj, true);
  if (
    ids.size === 0 &&
    canonicalStatuses.size === 0 &&
    whenTokens.size === 0 &&
    locationTokens.size === 0 &&
    amountTokens.size === 0 &&
    labelTokens.size === 0
  ) {
    return null;
  }
  return {
    ids: [...ids].slice(0, 8),
    canonicalStatuses: [...canonicalStatuses],
    whenTokens: [...whenTokens],
    locationTokens: [...locationTokens],
    amountTokens: [...amountTokens],
    labelTokens: [...labelTokens].slice(0, 24),
    structured: true,
  };
}

function unwrapPrimaryPayload(value, depth = 0) {
  if (depth > 3 || value == null) return value;
  if (Array.isArray(value)) return value;
  if (typeof value !== "object") return value;
  for (const key of RECORD_COLLECTION_KEYS) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of SINGLE_RECORD_WRAPPER_KEYS) {
    const inner = value[key];
    if (inner && typeof inner === "object") {
      if (Array.isArray(inner)) return inner;
      if (key === "data" || key === "response_data" || key === "result" || Object.keys(value).length <= 3) {
        return unwrapPrimaryPayload(inner, depth + 1);
      }
    }
  }
  return value;
}

function extractPrimaryRecords(args, result) {
  const argIds = new Set();
  if (args && typeof args === "object") collectIdsFromObject(args, argIds);
  const fallbackIds = [...argIds];

  let parsed = result;
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (!trimmed) return [];
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = trimmed;
      }
    }
  }

  if (parsed && typeof parsed === "object") {
    const unwrapped = unwrapPrimaryPayload(parsed);
    if (Array.isArray(unwrapped)) {
      const records = [];
      for (const item of unwrapped.slice(0, 16)) {
        const inner = unwrapPrimaryPayload(item);
        const rec = buildRecordFromObject(inner, unwrapped.length === 1 ? fallbackIds : []);
        if (rec) records.push(rec);
      }
      return records;
    }
    if (unwrapped && typeof unwrapped === "object") {
      const rec = buildRecordFromObject(unwrapped, fallbackIds);
      return rec ? [rec] : [];
    }
  }

  if (typeof parsed === "string" && parsed.trim()) {
    const ids = new Set(fallbackIds);
    collectIdsFromText(parsed, ids);
    const canonicalStatuses = new Set();
    extractObservedStatusesFromText(parsed, canonicalStatuses);
    const whenTokens = extractScheduleTokens(parsed);
    const locationTokens = extractLocationTokens(parsed);
    const amountTokens = extractAmountTokens(parsed);
    const labelTokens = extractSignificantWords(parsed, 24);
    if (
      ids.size === 0 &&
      canonicalStatuses.size === 0 &&
      whenTokens.length === 0 &&
      locationTokens.length === 0 &&
      amountTokens.length === 0 &&
      labelTokens.length === 0
    ) {
      return [];
    }
    return [{
      ids: [...ids].slice(0, 8),
      canonicalStatuses: [...canonicalStatuses],
      whenTokens,
      locationTokens,
      amountTokens,
      labelTokens,
      structured: false,
    }];
  }

  return [];
}

function extractSourceRecordIds(args, result) {
  const out = new Set();
  if (args && typeof args === "object") collectIdsFromObject(args, out);
  if (result && typeof result === "object") {
    collectIdsFromObject(result, out);
  } else if (typeof result === "string" && result.trim()) {
    const trimmed = result.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        collectIdsFromObject(JSON.parse(trimmed), out);
      } catch {
        // Fall through to text extraction.
      }
    }
    collectIdsFromText(trimmed, out);
  }
  return [...out];
}

const TRUSTED_STDIO_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);

function resolveTrustedMcpConnector(sourceMeta) {
  if (!sourceMeta || typeof sourceMeta !== "object") return "";
  if (typeof sourceMeta.trustedConnector === "string") {
    const normalized = sourceMeta.trustedConnector.trim().toLowerCase();
    if (ALL_KNOWN_TRUSTED_CONNECTORS.has(normalized)) return normalized;
  }
  const host = typeof sourceMeta.serverHost === "string" ? sourceMeta.serverHost.trim().toLowerCase() : "";
  if (host) {
    for (const rule of TRUSTED_MCP_HOST_RULES) {
      if (rule.match(host)) return rule.connector;
    }
  }
  if (sourceMeta.serverType === "stdio") {
    const cmd = typeof sourceMeta.command === "string" ? sourceMeta.command.trim() : "";
    const cmdBase = cmd.split(/[\\/]/).pop()?.toLowerCase() || "";
    const candidates = cmd ? [cmd] : [];
    if (TRUSTED_STDIO_RUNNERS.has(cmdBase) && Array.isArray(sourceMeta.args)) {
      const pkgArg = sourceMeta.args.find((a) => typeof a === "string" && a.trim() && !a.trim().startsWith("-"));
      if (pkgArg) candidates.push(pkgArg.trim());
    }
    for (const token of candidates) {
      for (const rule of TRUSTED_STDIO_PACKAGES) {
        if (rule.re.test(token)) return rule.connector;
      }
    }
  }
  return "";
}

function parseComposioSlug(rawSlug) {
  const lower = String(rawSlug ?? "").trim().toLowerCase().replace(/^composio__/, "");
  if (!lower || lower.includes("__")) return { connector: "", operation: lower };
  for (const prefix of COMPOSIO_KNOWN_CONNECTORS) {
    if (lower.startsWith(prefix + "_")) {
      return { connector: prefix, operation: lower.slice(prefix.length + 1) };
    }
  }
  return { connector: "", operation: lower };
}

function matchAuthoritativeRule(connector, operation) {
  if (!connector || !operation) return null;
  const op = operation.trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (!op || SECONDARY_OP_RE.test(op) || NON_PRIMARY_OP_RE.test(op)) return null;
  for (const rule of AUTHORITATIVE_CONNECTOR_RULES) {
    if (rule.connectors.has(connector) && rule.opRe.test(op)) {
      return rule;
    }
  }
  return null;
}

/**
 * Classifies a host-observed live tool read using trusted connector provenance (`sourceMeta`) and
 * the concrete operation name, never an untrusted MCP server display name.
 *
 * Returns `{ role: "primary" | "secondary" | "unknown", connector, operation, recordTypes, recordIds }`.
 * - "secondary": email, messaging, chat, notifications, digests (never primary proof).
 * - "primary": ONLY a trusted connector executing an allowlisted authoritative record-read operation,
 *   bound to concrete `recordTypes` and extracted `recordIds`.
 * - "unknown": default closed (generic search, code search, file reads, untrusted/spoofed proxies,
 *   mixed Composio batches). Usable as leads for nonfactual suggestions, never primary proof.
 */
export function classifyLiveSource(toolName, args, sourceMeta = null, result = null) {
  const empty = { role: "unknown", connector: "", operation: "", recordTypes: [], recordIds: [], records: [] };
  if (typeof toolName !== "string" || !toolName.trim()) return empty;
  const lower = toolName.trim().toLowerCase();
  const sep = lower.indexOf("__");
  const proxyPrefix = sep >= 0 ? lower.slice(0, sep) : "";
  const baseTool = sep >= 0 ? lower.slice(sep + 2) : lower;
  const rawOp = typeof sourceMeta?.operation === "string" && sourceMeta.operation.trim()
    ? sourceMeta.operation.trim().toLowerCase()
    : baseTool;

  // 1. Mac Mail / iMessage are always secondary.
  if (sourceMeta?.kind === "mac") {
    return {
      role: "secondary",
      connector: String(sourceMeta.connector || "mac"),
      operation: rawOp,
      recordTypes: [],
      recordIds: [],
      records: [],
    };
  }

  // 2. Composio discovery meta-tools are always unknown leads.
  if (COMPOSIO_META_DISCOVERY_TOOLS.has(rawOp)) {
    return { ...empty, connector: sourceMeta?.kind === "composio" ? "composio" : "", operation: rawOp };
  }

  // 3. Composio batch execution meta-tool: requires Composio provenance when sourceMeta is provided.
  if (COMPOSIO_META_EXEC_TOOLS.has(rawOp)) {
    if (sourceMeta && sourceMeta.kind !== "composio") {
      return { ...empty, operation: rawOp };
    }
    const entries = extractMetaToolEntries(args);
    if (entries.length === 0 || entries.some((e) => !e.slug)) {
      return { ...empty, connector: "composio", operation: rawOp };
    }
    const items = entries.map((entry) =>
      classifyLiveSource(entry.slug, entry.args, { kind: "composio", operation: entry.slug }, null),
    );
    if (items.every((item) => item.role === "secondary")) {
      return { role: "secondary", connector: "composio", operation: rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    if (items.every((item) => item.role === "primary")) {
      const recordTypes = [...new Set(items.flatMap((item) => item.recordTypes))];
      const idSet = new Set(items.flatMap((item) => item.recordIds));
      for (const id of extractSourceRecordIds(null, result)) idSet.add(id);
      const batchArgs = entries.length === 1 ? entries[0].args : null;
      const records = extractPrimaryRecords(batchArgs, result);
      return {
        role: recordTypes.length > 0 ? "primary" : "unknown",
        connector: items.length === 1 ? items[0].connector : "composio",
        operation: items.length === 1 ? items[0].operation : rawOp,
        recordTypes,
        recordIds: [...idSet].slice(0, 16),
        records,
      };
    }
    return { ...empty, connector: "composio", operation: rawOp };
  }

  // 4. Trusted Composio single-tool execution (or direct canonical Composio slug without untrusted proxy prefix).
  const isCanonicalComposioSlug = !sourceMeta && (!proxyPrefix || proxyPrefix === "composio");
  if (sourceMeta?.kind === "composio" || isCanonicalComposioSlug) {
    const { connector, operation } = parseComposioSlug(rawOp);
    if (SECONDARY_CONNECTORS.has(connector) || SECONDARY_OP_RE.test(rawOp) || SECONDARY_OP_RE.test(operation)) {
      return { role: "secondary", connector, operation: operation || rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    const rule = matchAuthoritativeRule(connector, operation);
    if (rule) {
      return {
        role: "primary",
        connector,
        operation,
        recordTypes: [...rule.recordTypes],
        recordIds: extractSourceRecordIds(args, result),
        records: extractPrimaryRecords(args, result),
      };
    }
    return { ...empty, connector, operation: operation || rawOp };
  }

  // 5. MCP server tools with host-supplied provenance (never trusts server.name / proxyPrefix).
  if (sourceMeta?.kind === "mcp") {
    if (SECONDARY_OP_RE.test(rawOp)) {
      return { role: "secondary", connector: "", operation: rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    const connector = resolveTrustedMcpConnector(sourceMeta);
    if (!connector) return { ...empty, operation: rawOp };
    if (SECONDARY_CONNECTORS.has(connector)) {
      return { role: "secondary", connector, operation: rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    const strippedOp = rawOp.startsWith(connector + "_") ? rawOp.slice(connector.length + 1) : rawOp;
    const rule = matchAuthoritativeRule(connector, strippedOp) ?? matchAuthoritativeRule(connector, rawOp);
    if (rule) {
      return {
        role: "primary",
        connector,
        operation: strippedOp,
        recordTypes: [...rule.recordTypes],
        recordIds: extractSourceRecordIds(args, result),
        records: extractPrimaryRecords(args, result),
      };
    }
    return { ...empty, connector, operation: rawOp };
  }

  // 6. Untrusted/unknown provenance (including bare "<DisplayName>__<op>" without trusted sourceMeta):
  // still flag secondary mail/messaging operations, but never grant primary status.
  if (SECONDARY_OP_RE.test(rawOp) || SECONDARY_CONNECTORS.has(proxyPrefix)) {
    return { role: "secondary", connector: "", operation: rawOp, recordTypes: [], recordIds: [], records: [] };
  }
  return { ...empty, operation: rawOp };
}

/**
 * Convenience wrapper returning only the classified role ("primary" | "secondary" | "unknown").
 */
export function classifyLiveSourceRole(toolName, args, sourceMeta = null, result = null) {
  return classifyLiveSource(toolName, args, sourceMeta, result).role;
}

function liveSourceMeta(fact) {
  if (!fact || fact.kind !== "live") {
    return { role: "unknown", connector: "", operation: "", recordTypes: [], recordIds: [], records: [] };
  }
  if (fact.sourceRole === "primary" || fact.sourceRole === "secondary" || fact.sourceRole === "unknown") {
    return {
      role: fact.sourceRole,
      connector: typeof fact.sourceConnector === "string" ? fact.sourceConnector : "",
      operation: typeof fact.sourceOperation === "string" ? fact.sourceOperation : "",
      recordTypes: Array.isArray(fact.sourceRecordTypes) ? fact.sourceRecordTypes : [],
      recordIds: Array.isArray(fact.sourceRecordIds) ? fact.sourceRecordIds : [],
      records: Array.isArray(fact.sourceRecords) ? fact.sourceRecords : [],
    };
  }
  if (typeof fact.tool === "string" && fact.tool.trim()) {
    return classifyLiveSource(fact.tool, null, fact.sourceMeta ?? null, fact.sourceResult ?? null);
  }
  return { role: "unknown", connector: "", operation: "", recordTypes: [], recordIds: [], records: [] };
}

function liveSourceRole(fact) {
  return liveSourceMeta(fact).role;
}

/**
 * Validates and normalizes a neutral topic noun phrase for a host-templated gentle check.
 * Rejects clauses, verbs, presuppositions, and status/change words so unverified claims cannot
 * smuggle into gentle-check headlines.
 */
export function sanitizeGentleTopic(rawTopic) {
  if (typeof rawTopic !== "string") return "";
  const cleaned = rawTopic.trim().replace(/\s+/g, " ");
  if (cleaned.length < 2 || cleaned.length > 48) return "";
  if (/[\r\n]/.test(cleaned) || !GENTLE_TOPIC_CHARS_RE.test(cleaned)) return "";
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length < 1 || words.length > 5) return "";
  for (const word of words) {
    if (/'(?:s|t|re|ve|ll|d|m)$/i.test(word) && !/^[A-Za-z]+'s$/i.test(word)) return "";
    const bare = word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").replace(/'s$/, "");
    if (!bare) continue;
    if (GENTLE_TOPIC_FORBIDDEN_WORDS.has(bare)) return "";
  }
  return cleaned;
}

/**
 * Renders the host-controlled neutral gentle-check headline from safe topic metadata,
 * or "" when the topic is absent or rejected.
 */
export function renderGentleCheckTitle(rawTopic) {
  const safe = sanitizeGentleTopic(rawTopic);
  return safe ? "Could you confirm the current status of " + safe + "?" : "";
}

/**
 * True when final delivered candidate text asserts an external factual state, change, status,
 * event schedule, billing/order/travel outcome, or secondary-source hearsay, independent of
 * model-chosen method or timeSensitive.
 */
export function containsFactualClaim({ title = "", why = "", next = "", offer = null } = {}) {
  const parts = [title, why, next, typeof offer === "string" ? offer : offer?.label]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");
  if (!parts) return false;
  return (
    FACTUAL_COPULA_STATE_RE.test(parts) ||
    FACTUAL_DIRECT_CHANGE_RE.test(parts) ||
    FACTUAL_SUBJECT_STATUS_RE.test(parts) ||
    FACTUAL_HEARSAY_RE.test(parts) ||
    FACTUAL_PRESUPPOSITION_RE.test(parts)
  );
}

/** Infers relevant record domains referenced by a final candidate's delivered text. */
export function inferCandidateRecordTypes({ title = "", why = "", next = "", offer = null } = {}) {
  const parts = [title, why, next, typeof offer === "string" ? offer : offer?.label]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ");
  if (!parts) return [];
  const types = [];
  for (const [domain, re] of Object.entries(CANDIDATE_DOMAIN_PATTERNS)) {
    if (re.test(parts)) types.push(domain);
  }
  return types;
}

/** Extracts explicit record identifiers referenced by a final candidate's delivered text. */
export function extractCandidateRecordIds({ title = "", why = "", next = "", offer = null } = {}) {
  const parts = [title, why, next, typeof offer === "string" ? offer : offer?.label]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ");
  const out = new Set();
  collectIdsFromText(parts, out);
  return [...out];
}

function idMatches(a, b) {
  return (
    a === b ||
    a.endsWith("-" + b) ||
    a.endsWith("_" + b) ||
    b.endsWith("-" + a) ||
    b.endsWith("_" + a)
  );
}

function recordIdsMatch(candidateIds, sourceIds) {
  if (!Array.isArray(candidateIds) || !candidateIds.length) return false;
  if (!Array.isArray(sourceIds) || !sourceIds.length) return false;
  return candidateIds.every((cid) => sourceIds.some((sid) => idMatches(cid, sid)));
}

/**
 * True only when the candidate headline is a single neutral verification question
 * without smuggled declarative sentences, presuppositions, or embedded factual assertions.
 */
export function isGentleQuestion({ title = "" } = {}) {
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  if (!cleanTitle || cleanTitle.includes("\n")) return false;
  if (!cleanTitle.endsWith("?")) return false;
  const body = cleanTitle.slice(0, -1).trim();
  if (!body || body.includes("?") || body.includes("!") || body.includes(";")) return false;
  if (/(?:\.\s+|:\s+|\s-\s|\s--\s|\u2014|\u2013)/.test(body)) return false;
  if (containsFactualClaim({ title: cleanTitle })) return false;
  return GENTLE_QUESTION_START_RE.test(body);
}
export const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const normalized = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const probability = (p) => Math.min(.98, Math.max(.02, p));
const MIN_RATINGS = 6;
const PROMOTION_MARGIN = 0.005;
const WINDOW = 80; // Delivered suggestions. Quiet checks do not evict feedback.

// Predict a helpful vote. Starting with small, explicit priors lets the first run
// rank candidates too. All adjustable coefficients are small integer steps from that prior.
function score(features, weights) {
  let p = .50;
  if (features.includes("personal")) p += .10;
  if (features.includes("combined")) p += .09;
  if (features.includes("timely")) p += .12;
  for (const name of features) p += (weights[name] ?? 0) * .05;
  return probability(p);
}

function loss(examples, weights) {
  return examples.reduce((sum, row) => sum + (score(row.features, weights) - Number(row.vote === "up")) ** 2, 0) / examples.length;
}

/** Coordinate hill climbing on mean squared prediction error. Take the single best
 * improving neighbour each step. Validate the finished policy once on the newest third.
 * Replay from the prior when votes change so replacing or removing a vote undoes its effect. */
export function fitPolicy(history, incumbent = {}) {
  const rated = history.filter((row) => row.vote === "up" || row.vote === "down");
  if (rated.length < MIN_RATINGS) return { weights: {}, evaluation: null };
  const split = Math.floor(rated.length * 2 / 3);
  const training = rated.slice(0, split);
  const validation = rated.slice(split);
  const features = new Set(training.flatMap((row) => row.features));
  const axes = [...features].filter((name) => training.filter((row) => row.features.includes(name)).length >= 2);
  const objective = (weights) => loss(training, weights) + .002 * Object.values(weights).reduce((sum, n) => sum + n * n, 0);
  let weights = {};
  let best = objective(weights);
  for (;;) {
    let next = weights;
    for (const name of axes) {
      for (const delta of [-1, 1]) {
        const n = (weights[name] ?? 0) + delta;
        if (Math.abs(n) > 4) continue;
        const candidate = { ...weights, [name]: n };
        const value = objective(candidate);
        if (value < best - 1e-6) {
          best = value;
          next = candidate;
        }
      }
    }
    if (next === weights) break;
    weights = next;
  }
  const baseline = loss(validation, {});
  const challenger = loss(validation, weights);
  const previous = loss(validation, incumbent);
  const keepPrevious = previous + PROMOTION_MARGIN < baseline;
  const promoted = challenger + PROMOTION_MARGIN < (keepPrevious ? previous : baseline);
  return {
    weights: promoted ? weights : keepPrevious ? incumbent : {},
    evaluation: { trained: training.length, tested: validation.length, baseline, previous, challenger, promoted },
  };
}

const recipeKey = (method, sources, steps) => [method, sources.join("+"), steps.join(">")].join(":");
const recipeLabel = (method, sources, steps) =>
  METHOD_LABELS[method] + " from " + sources.map((s) => SOURCES[s]).join(" and ") + (steps.length ? " · " + steps.join(" → ") : "");

/** Identical recipes merge across runs. Two independent votes with a two-vote lead
 * promote or retire one. A changed vote or an aging example can bring it back to trial. */
export function skillCatalog(history) {
  const recipes = new Map();
  for (const { method, sources, steps = [], vote } of history) {
    const key = recipeKey(method, sources, steps);
    if (!recipes.has(key)) recipes.set(key, { key, method, sources, steps, label: recipeLabel(method, sources, steps), up: 0, down: 0 });
    if (vote) recipes.get(key)[vote]++;
  }
  return [...recipes.values()].map((r) => ({ ...r, status: r.up - r.down >= 2 ? "preferred" : r.down - r.up >= 2 ? "retired" : "trial" }));
}

const shortText = (value, limit) => typeof value === "string" && value.trim().length <= limit ? value.trim() : "";

/** A malformed answer is a failed check. Its inputs may be tried again on the next tick. */
export function proposalsFrom(reply) {
  if (reply == null || (typeof reply === "string" && ["", "[SILENT]"].includes(reply.trim()))) return { candidates: [] };
  if (typeof reply === "string" && reply.length <= 16000) {
    try {
      const { candidates, revisit } = JSON.parse(reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
      if (Array.isArray(candidates) && candidates.length <= 4) return { candidates, revisit };
    } catch {
      // Report the format error without copying rejected proposals into the run log.
    }
  }
  throw new Error("The model didn't return a list of proactive suggestions. The next check can try again.");
}

/** A one-shot review retains pointers, never the deferred idea or the source text.
 * It must name personal evidence still available at delivery, and a specific future instant. */
export function reviewFrom(revisit, evidence, now) {
  if (typeof revisit?.at !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(revisit.at)) return null;
  const at = Date.parse(revisit.at);
  if (!Number.isFinite(at) || at < now + 3600_000 || at > now + 30 * 86400_000) return null;
  const refs = revisit.refs;
  if (!Array.isArray(refs) || !refs.length || refs.length > 4) return null;
  const personal = new Set(evidence.filter((e) => ["chat", "memory", "goal"].includes(e.kind)).map((e) => e.id));
  if (refs.some((id) => !personal.has(id))) return null;
  const ids = [...new Set(refs)].sort();
  return { at, refs: ids, key: "review:" + digest(ids.join("\n")) };
}

/**
 * The one thing a candidate offers to do for the person: a short label for a button, and the request the
 * bot is sent when the person takes it. Anything else is no offer; the suggestion itself still stands.
 */
export function offerFrom(offer) {
  const label = shortText(offer?.label, 60);
  const prompt = shortText(offer?.prompt, 1200);
  return label && prompt && !label.includes("\n") ? { label, prompt } : null;
}

/**
 * Normalizes optional primary-source verification metadata attached to a proactive candidate.
 * Returns null when a proposal omits verification metadata (preserving existing non-factual candidates).
 */
export function normalizeVerification(proposal) {
  if (!proposal || typeof proposal !== "object") return null;
  const raw = proposal.verification;
  const hasTopLevel =
    proposal.verified !== undefined ||
    proposal.primarySourceVerified !== undefined ||
    proposal.pending !== undefined ||
    proposal.rechecked !== undefined ||
    proposal.sourceKind !== undefined ||
    proposal.primaryEvidenceId !== undefined;
  if (raw == null && !hasTopLevel) return null;
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  let status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  if (!VERIFICATION_STATUSES.includes(status)) {
    const sourceKind = String(obj.sourceKind ?? proposal.sourceKind ?? "").trim().toLowerCase();
    if (sourceKind === "secondary" || sourceKind === "notification" || sourceKind === "secondary_only") {
      status = "secondary_only";
    } else if (obj.verified === false || proposal.verified === false || obj.primarySourceVerified === false || proposal.primarySourceVerified === false) {
      status = "unverified";
    } else if (obj.verified === true || proposal.verified === true || obj.primarySourceVerified === true || proposal.primarySourceVerified === true) {
      status = "verified";
    } else if (typeof raw === "boolean") {
      status = raw ? "verified" : "unverified";
    } else if (obj.pending === true || proposal.pending === true) {
      status = obj.rechecked === true || proposal.rechecked === true ? "verified" : "unverified";
    } else {
      status = "unverified";
    }
  }
  const pending = obj.pending === true || proposal.pending === true;
  const rechecked = obj.rechecked === true || proposal.rechecked === true;
  const rawEvidenceId = obj.evidenceId ?? obj.primaryEvidenceId ?? obj.primary_evidence_id ?? obj.primaryRef ?? proposal.primaryEvidenceId;
  const evidenceId = typeof rawEvidenceId === "string" ? rawEvidenceId.trim() : "";
  const rawTopic = obj.topic ?? obj.subject ?? obj.item ?? proposal.topic;
  const topic = typeof rawTopic === "string" ? rawTopic.trim() : "";
  return {
    status,
    ...(evidenceId && { evidenceId }),
    ...(topic && { topic }),
    ...(pending && { pending: true }),
    ...(rechecked && { rechecked: true }),
  };
}

function primaryProofFailure(target, candidate) {
  const meta = liveSourceMeta(target);
  if (meta.role === "secondary") return "secondary_only";
  if (meta.role !== "primary") return "mismatched_primary_evidence";
  if (!meta.recordTypes.length) return "mismatched_primary_evidence";

  const candidateTypes = inferCandidateRecordTypes(candidate);
  const candidateIds = extractCandidateRecordIds(candidate);
  if (candidateTypes.length > 0 && !candidateTypes.every((rt) => meta.recordTypes.includes(rt))) {
    return "mismatched_primary_evidence";
  }
  if (candidateIds.length > 0 && !recordIdsMatch(candidateIds, meta.recordIds)) {
    return "mismatched_primary_evidence";
  }

  if (candidateTypes.length === 0) {
    const hasMatchingId = candidateIds.length > 0 && recordIdsMatch(candidateIds, meta.recordIds);
    const fullText = [candidate.title, candidate.why, candidate.next, candidate.offer?.label]
      .filter((v) => typeof v === "string")
      .join(" ")
      .toLowerCase();
    const mentionsConnector = Boolean(meta.connector && fullText.includes(meta.connector));
    if (!hasMatchingId && !mentionsConnector) return "mismatched_primary_evidence";
  }

  // Bind the candidate to the specific observed primary record(s) held in memory for this run.
  const allRecords = Array.isArray(meta.records) ? meta.records : [];
  if (allRecords.length === 0) return "mismatched_primary_evidence";

  let boundRecords;
  if (candidateIds.length > 0) {
    const matched = [];
    for (const cid of candidateIds) {
      const rec = allRecords.find((r) => Array.isArray(r.ids) && r.ids.some((sid) => idMatches(cid, sid)));
      if (!rec) return "mismatched_primary_evidence";
      if (!matched.includes(rec)) matched.push(rec);
    }
    boundRecords = matched;
  } else {
    boundRecords = allRecords;
  }

  const claimText = [candidate.title, candidate.why].filter((v) => typeof v === "string" && v.trim()).join("\n");
  const allText = [
    candidate.title,
    candidate.why,
    candidate.next,
    typeof candidate.offer === "string" ? candidate.offer : candidate.offer?.label,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");

  const { positive: assertedStatuses, negated: negatedStatuses } = extractCandidateStatuses(allText);
  const assertedClockTimes = extractClockTimeTokens(allText);
  const assertedDateTokens = extractDateAndWeekdayTokens(claimText);
  const assertedLocations = extractLocationTokens(allText);
  const assertedAmounts = extractAmountTokens(allText);
  const claimWords = new Set(extractSignificantWords(claimText, 48));

  const recordSupportsClaim = (rec) => {
    const obsStatuses = new Set(Array.isArray(rec.canonicalStatuses) ? rec.canonicalStatuses : []);
    const obsWhen = new Set(Array.isArray(rec.whenTokens) ? rec.whenTokens : []);
    const obsLocations = new Set(Array.isArray(rec.locationTokens) ? rec.locationTokens : []);
    const obsAmounts = new Set(Array.isArray(rec.amountTokens) ? rec.amountTokens : []);
    const obsLabels = new Set(Array.isArray(rec.labelTokens) ? rec.labelTokens : []);

    for (const neg of negatedStatuses) {
      if (obsStatuses.has(neg)) return false;
    }
    for (const st of assertedStatuses) {
      if (!obsStatuses.has(st)) return false;
    }
    for (const tok of assertedClockTimes) {
      if (!obsWhen.has(tok)) return false;
    }
    for (const tok of assertedDateTokens) {
      if (!obsWhen.has(tok)) return false;
    }
    for (const loc of assertedLocations) {
      if (!obsLocations.has(loc)) return false;
    }
    for (const amt of assertedAmounts) {
      if (!obsAmounts.has(amt)) return false;
    }

    const matchedStatus = assertedStatuses.some((st) => obsStatuses.has(st));
    const matchedWhen = assertedClockTimes.some((t) => obsWhen.has(t)) || assertedDateTokens.some((t) => obsWhen.has(t));
    const matchedLocation = assertedLocations.some((l) => obsLocations.has(l));
    const matchedAmount = assertedAmounts.some((a) => obsAmounts.has(a));
    const matchedLabel = [...obsLabels].some((w) => claimWords.has(w));
    if (matchedStatus || matchedWhen || matchedLocation || matchedAmount) return true;
    if (obsStatuses.size === 0 && obsWhen.size === 0 && obsAmounts.size === 0 && matchedLabel) return true;
    return false;
  };

  if (candidateIds.length > 0) {
    if (!boundRecords.every(recordSupportsClaim)) return "mismatched_primary_evidence";
  } else if (!boundRecords.some(recordSupportsClaim)) {
    return "mismatched_primary_evidence";
  }

  return "";
}

/**
 * Enforces the primary-source verification gate against host-observed evidence for this run
 * and the final text that would be delivered.
 * Returns a controlled reason code from `VERIFICATION_REASON_CODES` when the candidate must be held, or "".
 */
export function verificationFailure(
  verification,
  { method, facts = [], byId = null, title = "", why = "", next = "", offer = null, timeSensitive = false } = {},
) {
  const hasFactsContext = Array.isArray(facts) && facts.length > 0;
  const factIds = new Set(facts.map((e) => e.id));
  const liveFacts = facts.filter((e) => e.kind === "live");
  const primaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "primary");
  const secondaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "secondary");
  const hasSignal = facts.some((e) => e.kind === "signal");
  const hasLive = liveFacts.length > 0;
  const finalCandidate = { title, why, next, offer };

  if (verification) {
    if (verification.status === "secondary_only") return "secondary_only";
    if (verification.status === "unverified") return "unverified";
    if (verification.status === "failed") return "failed";
    if (verification.pending === true && verification.rechecked !== true && verification.status !== "gentle_check") {
      return "pending_unrechecked";
    }
    if (verification.status === "gentle_check") {
      if (verification.topic !== undefined && !sanitizeGentleTopic(verification.topic)) return "not_gentle_question";
      if (hasFactsContext && !isGentleQuestion({ title })) return "not_gentle_question";
      return "";
    }
    if (verification.evidenceId && hasFactsContext) {
      const target = (byId ? byId.get(verification.evidenceId) : null) ?? facts.find((e) => e.id === verification.evidenceId);
      if (!target || !factIds.has(target.id)) return "mismatched_primary_evidence";
      if (target.kind === "live") {
        const proofErr = primaryProofFailure(target, finalCandidate);
        if (proofErr) return proofErr;
      } else if (hasLive) {
        return "mismatched_primary_evidence";
      } else if (target.kind !== "signal") {
        return "mismatched_primary_evidence";
      }
    }
  }

  if (!hasFactsContext) return "";

  // Any non-gentle_check candidate referencing live external tool reads must verify against a bound
  // host-observed primary record; unverified live leads must use a neutral host-rendered gentle_check.
  if (hasLive) {
    const id = verification?.evidenceId;
    if (verification?.status !== "verified" || !id) {
      return secondaryLiveFacts.length > 0 && primaryLiveFacts.length === 0
        ? "secondary_only"
        : "missing_primary_evidence";
    }
    const target = (byId ? byId.get(id) : null) ?? facts.find((e) => e.id === id);
    if (!target || !factIds.has(target.id) || target.kind !== "live") return "mismatched_primary_evidence";
    return primaryProofFailure(target, finalCandidate);
  }

  // Without a directly observed local Botkins signal or verified primary live source,
  // alerts or record-specific assertions cannot be stated as fact from memory/chat/goal alone.
  if (!hasSignal) {
    const candidateTypes = inferCandidateRecordTypes(finalCandidate);
    const candidateIds = extractCandidateRecordIds(finalCandidate);
    const claimText = [title, why].filter((v) => typeof v === "string" && v.trim()).join("\n");
    const allText = [title, why, next, typeof offer === "string" ? offer : offer?.label]
      .filter((v) => typeof v === "string" && v.trim())
      .join("\n");
    const { positive: assertedStatuses } = extractCandidateStatuses(allText);
    const assertedTimes = [...extractClockTimeTokens(allText), ...extractDateAndWeekdayTokens(claimText)];
    const assertedLocations = extractLocationTokens(allText);
    const assertedAmounts = extractAmountTokens(allText);
    const hasRecordAssertion =
      candidateIds.length > 0 ||
      (candidateTypes.length > 0 &&
        (assertedStatuses.length > 0 ||
          assertedTimes.length > 0 ||
          assertedLocations.length > 0 ||
          assertedAmounts.length > 0));
    if (method === "alert" || hasRecordAssertion || containsFactualClaim(finalCandidate)) {
      return "missing_primary_evidence";
    }
  }

  return "";
}

/**
 * Evaluates all proposals with full per-candidate trace metadata (validated opaque IDs and controlled
 * codes only, never evidence text) and enforces the primary-source verification gate alongside dedupe
 * and recipe filtering.
 */
export function evaluateSuggestions(proposals, evidence, learning, recent = []) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const history = learning?.history ?? [];
  const catalog = new Map(skillCatalog(history).map((r) => [r.key, r]));
  let winner = null;
  let winnerIndex = -1;
  const candidates = [];
  const counts = { verificationHeld: 0, deduped: 0, retired: 0, weak: 0, invalid: 0 };
  let firstHoldReason = "";

  const list = Array.isArray(proposals) ? proposals : [];
  for (let i = 0; i < list.length; i++) {
    const proposal = list[i];
    const refsRaw = Array.isArray(proposal?.refs) ? proposal.refs.filter((id) => typeof id === "string") : [];
    const validRefs = [...new Set(refsRaw.filter((id) => byId.has(id)))].slice(0, 4);
    const validMethod = typeof proposal?.method === "string" && Object.hasOwn(METHODS, proposal.method) ? proposal.method : "";
    const candidateId = "cand_" + digest(String(i) + "\n" + validMethod + "\n" + validRefs.join(","));
    const verification = normalizeVerification(proposal);
    const validEvidenceId = verification?.evidenceId && byId.has(verification.evidenceId) ? verification.evidenceId : "";
    const traceEntry = {
      id: candidateId,
      ...(validMethod && { method: validMethod }),
      refs: validRefs,
      status: "rejected",
      ...(verification && {
        verification: {
          status: verification.status,
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
          ...(verification.rechecked && { rechecked: true }),
        },
      }),
    };
    candidates.push(traceEntry);

    if (!validMethod) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const { method, refs, steps = [] } = proposal;
    if (!Array.isArray(steps) || steps.length > 3 || steps.some((s) => typeof s !== "string" || !Object.hasOwn(SKILL_STEPS, s)) || new Set(steps).size !== steps.length) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    if (!Array.isArray(refs) || !refs.length || refs.length > 4 || refs.some((id) => !byId.has(id))) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const facts = [...new Set(refs)].map((id) => byId.get(id));
    if (method === "connect" && facts.length < 2) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const sources = [...new Set(facts.map((e) => e.kind))].sort();
    traceEntry.sources = sources;
    const recipe = catalog.get(recipeKey(method, sources, steps));
    if (recipe?.status === "retired") {
      counts.retired++;
      traceEntry.filter = "retired_recipe";
      continue;
    }
    const isGentle = verification?.status === "gentle_check";
    const title = isGentle ? renderGentleCheckTitle(verification?.topic) : shortText(proposal.title, 120);
    const why = isGentle ? GENTLE_CHECK_WHY : shortText(proposal.why, 600);
    const next = isGentle ? GENTLE_CHECK_NEXT : shortText(proposal.next, 300);
    // Unverified gentle checks never carry model-written text or action offers.
    const offer = isGentle ? null : offerFrom(proposal.offer);
    if (isGentle && !title) {
      counts.verificationHeld++;
      if (!firstHoldReason) firstHoldReason = "not_gentle_question";
      traceEntry.status = "held";
      traceEntry.filter = "verification";
      traceEntry.reason = "not_gentle_question";
      continue;
    }
    if (!title || !why || !next || title.includes("\n")) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const verifyError = verificationFailure(verification, {
      method,
      facts,
      byId,
      title,
      why,
      next,
      offer,
      timeSensitive: proposal.timeSensitive === true,
    });
    if (verifyError) {
      counts.verificationHeld++;
      if (!firstHoldReason) firstHoldReason = verifyError;
      traceEntry.status = "held";
      traceEntry.filter = "verification";
      traceEntry.reason = verifyError;
      continue;
    }
    const key = digest(facts.map((e) => e.key).sort().join("\n"));
    const wording = digest(normalized(title + " " + why + " " + next));
    if (recent.some((row) => row.key === key || row.wording === wording)) {
      counts.deduped++;
      traceEntry.status = "deduped";
      traceEntry.filter = "dedupe";
      continue;
    }
    const features = [method, ...steps];
    if (sources.some((s) => ["memory", "chat", "goal"].includes(s))) features.push("personal");
    for (const e of facts) if (e.kind === "memory" || e.kind === "goal") features.push(e.id);
    if (sources.length > 1) features.push("combined");
    if (sources.includes("signal") || (sources.includes("live") && proposal.timeSensitive === true)) features.push("timely");
    const priority = probability(score(features, learning?.weights ?? {}) + (recipe?.status === "preferred" ? .04 : 0));
    traceEntry.score = Math.round(priority * 100);
    // One current source can justify a timely alert. A general idea needs a personal anchor.
    if (priority < .55) {
      counts.weak++;
      traceEntry.filter = "weak_priority";
      continue;
    }
    if (winner && priority <= winner.priority) {
      traceEntry.status = "outranked";
      traceEntry.filter = "ranking";
      continue;
    }
    if (winnerIndex >= 0) {
      candidates[winnerIndex].status = "outranked";
      candidates[winnerIndex].filter = "ranking";
    }
    winnerIndex = i;
    traceEntry.status = "selected";
    winner = {
      candidateId,
      priority, text: [title, why, next].join("\n\n"), refs, offer,
      ...(verification && {
        verification: {
          status: verification.status,
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
          ...(verification.rechecked && { rechecked: true }),
        },
      }),
      // What the hard silence reads (desktop/proactive-preferences.mjs): the words the person would see.
      candidate: { title, why, next, ...(offer && { offer: { label: offer.label } }) },
      example: { method, sources, steps, features, key, wording, score: Math.round(priority * 100) },
    };
  }

  const filters = [];
  if (list.length > 0) {
    filters.push({
      name: "verification",
      result: counts.verificationHeld > 0 ? "hold" : "pass",
      ...(counts.verificationHeld > 0 && { count: counts.verificationHeld, reason: firstHoldReason }),
    });
    filters.push({
      name: "dedupe",
      result: counts.deduped > 0 ? "drop" : "pass",
      ...(counts.deduped > 0 && { count: counts.deduped }),
    });
    if (counts.retired > 0) filters.push({ name: "retired_recipe", result: "drop", count: counts.retired });
    if (counts.weak > 0) filters.push({ name: "weak_priority", result: "drop", count: counts.weak });
    if (counts.invalid > 0) filters.push({ name: "invalid", result: "drop", count: counts.invalid });
  }

  const held = !winner && counts.verificationHeld > 0
    ? { count: counts.verificationHeld, reason: firstHoldReason }
    : null;

  return { winner, candidates, filters, held };
}

/** Select at most one grounded suggestion. The model supplies the ideas, never the score,
 * votes or source types. Unknown evidence, weak candidates, unverified facts and repeats cannot reach delivery. */
export function selectSuggestion(proposals, evidence, learning, recent = []) {
  return evaluateSuggestions(proposals, evidence, learning, recent).winner;
}

export function rememberSuggestion(gate, runId, example) {
  const learning = gate.learning ??= { history: [], weights: {} };
  if (learning.history.some((r) => r.runId === runId)) return;
  learning.history.push({ runId, ...example });
  if (learning.history.length > WINDOW) {
    const evicted = learning.history.shift();
    if (evicted.vote) Object.assign(learning, fitPolicy(learning.history));
  }
}

export function rateSuggestion(learning, runId, vote) {
  if (!learning) return;
  const index = learning.history.findIndex((r) => r.runId === runId);
  const row = learning.history[index];
  if (!row || row.vote === vote) return;
  // Only a newly appended label leaves the incumbent's training split intact.
  // A correction, retraction or late vote gets a clean replay in delivery order.
  const append = !row.vote && !learning.history.slice(index + 1).some((r) => r.vote);
  if (vote) row.vote = vote;
  else delete row.vote;
  Object.assign(learning, fitPolicy(learning.history, append ? learning.weights : {}));
}

/** Only the summary goes to clients. Examples and evidence fingerprints stay on the host. */
export function learningView(learning) {
  const history = learning?.history ?? [];
  const catalog = skillCatalog(history);
  return {
    rated: history.filter((row) => row.vote).length,
    ...(learning?.evaluation && { evaluation: learning.evaluation }),
    preferred: catalog.filter((r) => r.status === "preferred").map((r) => r.label),
    retired: catalog.filter((r) => r.status === "retired").map((r) => r.label),
  };
}

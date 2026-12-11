// A proactive skill is a reusable way to turn particular sources into a suggestion.
// Recipes contain only known operations and source types. Feedback can change which
// ones the bot tries, without writing to its profile, installed skills or permissions.
import { createHash } from "node:crypto";
import {
  SOURCE_RECORD_TYPES,
  applyOwnerRecordTypes,
  classifyToolCapability,
  isSecondaryMessagingTool,
  normalizeOperationName,
} from "./source-record-types.mjs";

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
export const VERIFICATION_STATUSES = Object.freeze(["verified", "secondary_lead", "gentle_check", "secondary_only", "unverified", "failed"]);
export const VERIFICATION_REASON_CODES = Object.freeze([
  "secondary_only",
  "unverified",
  "failed",
  "pending_unrechecked",
  "missing_primary_evidence",
  "mismatched_primary_evidence",
  "not_gentle_question",
  "unverified_lead",
]);
const SECONDARY_CONNECTORS = new Set([
  "mac_mail", "mac_imessage", "gmail", "outlook_mail", "imap", "mail", "email",
  "slack", "discord", "telegram", "whatsapp", "teams", "microsoft_teams",
  "sms", "twilio", "mailgun", "sendgrid", "postmark", "intercom", "front",
  "helpscout", "twitter", "x", "reddit", "linkedin", "facebook", "instagram",
  "rss", "news",
]);
const SECONDARY_OP_RE = /(?:^|_)(?:mail|email|emails|gmail|imap|inbox|mailbox|imessage|sms|mms|message|messages|messaging|text_message|text_messages|chat|chats|channel_history|conversation|conversations|notification|notifications|notify|digest|newsletter|newsletters|mention|mentions)(?:$|_)/;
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
  billing: /\b(?:invoice|invoices|bill|bills|billing|payment|payments|charge|charged|card\s+declined|unpaid|balance|overdrawn|subscription|renewed|refund|refunded|payout|bank\s+account)\b/i,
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
  "reservations", "tasks", "todos", "todo_items", "reminders", "appointments",
  "tickets", "shipments", "fulfillments", "deliveries",
  "packages", "entities", "devices", "sensors", "repairs", "states", "records", "results", "value", "data", "response_data",
];
const SINGLE_RECORD_WRAPPER_KEYS = [
  "order", "event", "invoice", "issue", "pull_request", "ticket", "flight",
  "booking", "reservation", "task", "todo", "reminder", "appointment", "shipment", "package", "entity", "device", "sensor", "state",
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
  completed: ["closed", "open"],
  done: ["closed", "open"],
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
const RECORD_TIME_FIELD_ROLES = {
  start: "start", start_time: "start", starttime: "start", starts_at: "start", begin: "start", begin_time: "start",
  end: "end", end_time: "end", endtime: "end", ends_at: "end", finish: "end", finish_time: "end",
  due: "due", due_date: "due", duedate: "due", due_at: "due", deadline: "due", expires_at: "due", renewal_date: "due",
  departure: "departure", departure_time: "departure", departs_at: "departure", scheduled_departure: "departure", estimated_departure: "departure",
  arrival: "arrival", arrival_time: "arrival", arrives_at: "arrival", scheduled_arrival: "arrival", estimated_arrival: "arrival", eta: "arrival", estimated_delivery: "arrival",
  boarding: "boarding", boarding_time: "boarding", boards_at: "boarding",
  datetime: "scheduled", date_time: "scheduled", scheduled_at: "scheduled", scheduled: "scheduled", time: "scheduled", date: "scheduled",
};
const RECORD_LOCATION_KEYS = new Set([
  "location", "gate", "terminal", "venue", "room", "suite", "platform", "airport", "origin", "destination",
]);
const RECORD_AMOUNT_ROLES = {
  amount_due: "due",
  amount_paid: "paid",
  amount_remaining: "remaining",
  balance: "balance",
  balance_cents: "balance",
  subtotal: "subtotal",
  subtotal_cents: "subtotal",
  amount_refunded: "refund",
  refund_amount: "refund",
  amount: "total",
  unit_amount: "total",
  amount_capturable: "total",
  amount_received: "paid",
  total: "total",
  total_price: "total",
  total_cents: "total",
  amount_cents: "total",
  price: "total",
  price_cents: "total",
  charge: "total",
};
const MINOR_UNIT_CONNECTORS = new Set(["stripe", "square", "braintree", "adyen"]);
const MINOR_UNIT_OBJECT_TYPES = new Set([
  "invoice", "charge", "payment_intent", "subscription", "payout", "refund", "credit_note", "checkout.session", "invoiceitem",
]);
const MINOR_UNIT_AMOUNT_KEYS = new Set([
  "amount_due", "amount_paid", "amount_remaining", "unit_amount", "amount_capturable", "amount_received",
  "amount_refunded", "total_cents", "amount_cents", "price_cents", "subtotal_cents", "balance_cents",
]);
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);
const ISO_CURRENCY_CODES = new Set([
  "USD", "EUR", "GBP", "CAD", "AUD", "CHF", "NZD", "SGD", "HKD", "MXN", "JPY", "KRW", "BRL", "INR",
  "SEK", "NOK", "DKK", "PLN", "CZK", "ILS", "ZAR", "AED", "SAR", "BHD", "JOD", "KWD", "OMR", "TND",
]);
const SUBJECT_KEYS_PRIORITY = ["summary", "title", "subject", "event_name", "name", "headline", "event"];
const RECORD_LABEL_KEYS = new Set([
  "title", "summary", "subject", "event_name", "name", "detail", "reason", "status_detail", "headline", "event",
  "customer_name", "merchant", "vendor", "organizer", "airline", "carrier", "product", "repo", "repository", "project",
]);
const RECORD_SUBOBJECT_KEYS = new Set([
  "fulfillment", "shipment", "payment", "attributes",
]);
const LABEL_STOP_WORDS = new Set([
  "this", "that", "with", "from", "your", "have", "been", "were", "will", "into", "about",
  "order", "orders", "event", "events", "issue", "issues", "invoice", "invoices", "flight",
  "flights", "task", "tasks", "status", "state", "check", "today", "tomorrow", "shows",
  "showed", "currently", "item", "items", "record", "records", "account", "primary", "source",
]);
const SUBJECT_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "for", "by", "with", "from", "about", "into",
  "your", "my", "our", "their", "his", "her", "its", "this", "that", "these", "those",
  "is", "are", "was", "were", "be", "been", "being", "has", "have", "had", "do", "does", "did",
  "will", "would", "shall", "should", "can", "could", "may", "might", "must",
]);
const GENERIC_CLAIM_WORDS = new Set([
  ...SUBJECT_STOP_WORDS,
  "it", "as", "up", "out", "off", "not", "no", "all", "both", "one", "now", "still", "just", "already", "yet", "soon",
  "today", "tomorrow", "tonight", "yesterday", "morning", "afternoon", "evening", "next", "last", "upcoming", "new", "latest", "current", "recent",
  "order", "orders", "shipment", "shipments", "package", "packages", "parcel", "delivery", "tracking",
  "event", "events", "meeting", "meetings", "appointment", "appointments", "call", "calls", "session", "sessions", "calendar", "invite", "schedule",
  "flight", "flights", "plane", "trip", "boarding", "gate", "terminal", "platform", "room", "suite", "track",
  "invoice", "invoices", "bill", "bills", "billing", "payment", "payments", "charge", "charges", "balance", "subtotal", "total", "refund", "account", "subscription",
  "issue", "issues", "ticket", "tickets", "pull", "request", "requests", "pr", "task", "tasks", "routine", "routines", "turn", "plan", "step", "steps",
  "item", "items", "record", "records", "status", "state", "update", "alert", "notice", "reminder", "attention", "check", "confirm", "needs", "need",
  "starts", "start", "starting", "started", "begins", "begin", "beginning", "began", "ends", "end", "ending", "ended", "finishes", "finish", "runs", "running",
  "departs", "depart", "departing", "departed", "departure", "leaves", "leaving", "arrives", "arrive", "arriving", "arrived", "arrival", "boards", "board",
  "due", "owed", "owing", "remaining", "left", "paid", "unpaid", "open", "closed", "resolved", "pending", "overdue", "delayed", "late",
  "cancelled", "canceled", "cancellation", "void", "voided", "delivered", "fulfilled", "shipped", "transit", "dispatched",
  "confirmed", "rescheduled", "moved", "changed", "postponed", "blocked", "waiting", "stopped", "failed", "failing", "declined", "refunded", "ready", "active", "past",
  "am", "pm", "noon", "midnight", "until", "til", "through", "between", "around", "before", "after",
  "usd", "eur", "gbp", "cad", "aud", "chf", "nzd", "sgd", "hkd", "mxn", "jpy", "krw", "brl", "inr",
  "dollar", "dollars", "cent", "cents", "euro", "euros", "pound", "pounds", "yen",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "mon", "tue", "wed", "thu", "fri", "sat", "sun",
  "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may", "jun", "june", "jul", "july", "aug", "august",
  "sep", "sept", "september", "oct", "october", "nov", "november", "dec", "december",
]);
const CONNECTOR_DISPLAY_NAMES = {
  googlecalendar: "Google Calendar",
  outlookcalendar: "Outlook Calendar",
  applecalendar: "Calendar",
  cal: "Calendar",
  calendly: "Calendly",
  stripe: "Stripe",
  shopify: "Shopify",
  github: "GitHub",
  linear: "Linear",
  jira: "Jira",
  asana: "Asana",
  trello: "Trello",
  notion: "Notion",
  quickbooks: "QuickBooks",
  xero: "Xero",
  square: "Square",
  paypal: "PayPal",
  shippo: "Shippo",
  easypost: "EasyPost",
  fedex: "FedEx",
  ups: "UPS",
  usps: "USPS",
  dhl: "DHL",
  flightaware: "FlightAware",
  amadeus: "Amadeus",
};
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
    valueRe: /\b(?:pending|processing|unfulfilled|queued|awaiting|in[\s_-]*progress|needs[\s_-]*action)\b/i,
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
    valueRe: /\b(?:open|opened|reopened|needs[\s_-]*action|incomplete|todo)\b/i,
    claimRe: /\b(?:(?:is|are|was|were|still|remains?|left|status[:\s]+)\s+open|reopened|open\s+(?:issue|pr|pull\s+request|ticket|invoice|incident|task|todo))\b/i,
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

function formatClockToken(token) {
  const m = /^t:(\d{2}):(\d{2})$/.exec(String(token ?? ""));
  if (!m) return "";
  const h24 = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h24) || !Number.isFinite(min)) return "";
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 || 12;
  return `${h12}:${pad2(min)} ${period}`;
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
  return [...out];
}

function extractDateAndWeekdayTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?=\b|[Tt]\d)/g)) {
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

function inferTimeRoleBefore(prefix) {
  const tail = String(prefix ?? "").slice(-40).toLowerCase();
  if (/(?:\b(?:ends?|ending|finish(?:es|ing)?)\s+(?:at|by|on)?|\b(?:until|til|through))\s*$/.test(tail)) return "end";
  if (/(?:\b(?:starts?|starting|begins?|beginning)\s+(?:at|by|on)?|\bfrom)\s*$/.test(tail)) return "start";
  if (/\b(?:departs?|departing|departure|leaves?|leaving)\s*(?:at|by|on)?\s*$/.test(tail)) return "departure";
  if (/\b(?:arrives?|arriving|arrival|lands?|landing|eta)\s*(?:at|by|on)?\s*$/.test(tail)) return "arrival";
  if (/\b(?:boards?|boarding)\s*(?:at|by)?\s*$/.test(tail)) return "boarding";
  if (/\b(?:due|deadline|expires?|expiring|renews?|renewal)\s*(?:at|by|on)?\s*$/.test(tail)) return "due";
  return "default";
}

function extractRoleTaggedClockClaims(text) {
  if (typeof text !== "string" || !text) return [];
  const matches = [];
  const addMatch = (start, end, token) => {
    if (matches.some((m) => start < m.end && end > m.start)) return;
    matches.push({ start, end, token, kind: "clock", role: inferTimeRoleBefore(text.slice(0, start)) });
  };
  for (const m of text.matchAll(/\b(noon|midnight)\b/gi)) {
    addMatch(m.index, m.index + m[0].length, m[1].toLowerCase() === "noon" ? "t:12:00" : "t:00:00");
  }
  for (const m of text.matchAll(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/gi)) {
    let hour = Number(m[1]) % 12;
    if (m[3].toLowerCase() === "pm") hour += 12;
    const min = m[2] ? Number(m[2]) : 0;
    addMatch(m.index, m.index + m[0].length, `t:${pad2(hour)}:${pad2(min)}`);
  }
  for (const m of text.matchAll(/(?:^|[\sT(])([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?!\s*(?:am|pm)\b)/gi)) {
    const offset = m[0].length - m[0].trimStart().length;
    const start = m.index + (/^[\sT(]/.test(m[0]) ? 1 : offset);
    const end = m.index + m[0].length;
    const hour = Number(m[1]);
    const min = Number(m[2]);
    addMatch(start, end, `t:${pad2(hour)}:${pad2(min)}`);
  }
  matches.sort((a, b) => a.start - b.start);
  for (let i = 1; i < matches.length; i += 1) {
    const between = text.slice(matches[i - 1].end, matches[i].start);
    if (/^\s*(?:to|-|–|—|until|til|through)\s*$/i.test(between)) {
      if (matches[i - 1].role === "default") matches[i - 1].role = "start";
      matches[i].role = "end";
    }
  }
  return matches.map(({ token, kind, role }) => ({ token, kind, role }));
}

function extractRoleTaggedDateClaims(text) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  const push = (token, role) => {
    const key = `${role}|${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ token, kind: "date", role });
  };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?=\b|[Tt]\d)/g)) {
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      const role = inferTimeRoleBefore(text.slice(0, m.index));
      push(`d:${m[1]}-${m[2]}-${m[3]}`, role);
    }
  }
  for (const m of text.matchAll(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi,
  )) {
    const month = MONTHS_BY_PREFIX[m[1].slice(0, 3).toLowerCase()];
    const day = Number(m[2]);
    if (month && day >= 1 && day <= 31) {
      const role = inferTimeRoleBefore(text.slice(0, m.index));
      push(`md:${month}-${pad2(day)}`, role);
    }
  }
  for (const m of text.matchAll(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
    const wd = WEEKDAY_MAP[m[1].toLowerCase()];
    if (wd) {
      const role = inferTimeRoleBefore(text.slice(0, m.index));
      push(`w:${wd}`, role);
    }
  }
  return out;
}

function currencyDecimals(code) {
  const upper = String(code ?? "").trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
  return 2;
}

function normalizeCurrencyCode(raw) {
  const upper = String(raw ?? "").trim().toUpperCase();
  return ISO_CURRENCY_CODES.has(upper) ? upper : "";
}

function currencyFromSymbol(sym) {
  switch (sym) {
    case "$":
    case "US$": return "USD";
    case "CA$": return "CAD";
    case "A$": return "AUD";
    case "NZ$": return "NZD";
    case "HK$": return "HKD";
    case "S$": return "SGD";
    case "€": return "EUR";
    case "£": return "GBP";
    case "¥": return "JPY";
    default: return "";
  }
}

function formatMinorAmount(minorUnits, currency, decimals) {
  if (!Number.isFinite(minorUnits)) return "";
  const dec = Number.isInteger(decimals) ? decimals : currencyDecimals(currency);
  const factor = 10 ** dec;
  const neg = minorUnits < 0 ? "-" : "";
  const absMajor = Math.abs(minorUnits) / factor;
  const formattedNum = absMajor.toLocaleString("en-US", {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
  const code = normalizeCurrencyCode(currency);
  if (code === "USD") return `${neg}$${formattedNum}`;
  if (code === "EUR") return `${neg}€${formattedNum}`;
  if (code === "GBP") return `${neg}£${formattedNum}`;
  if (code === "JPY") return `${neg}¥${formattedNum}`;
  if (code) return `${neg}${code} ${formattedNum}`;
  return `${neg}${formattedNum}`;
}

function inferAmountRoleAround(text, start, end) {
  const before = text.slice(Math.max(0, start - 36), start).toLowerCase();
  const after = text.slice(end, Math.min(text.length, end + 24)).toLowerCase();
  const ctx = `${before} ${after}`;
  if (/\b(?:refunded|refund)\b/.test(ctx)) return "refund";
  if (/\bsubtotal\b/.test(ctx)) return "subtotal";
  if (/\b(?:paid|received|settled)\b/.test(ctx)) return "paid";
  if (/\b(?:remaining|left\s+to\s+pay)\b/.test(ctx)) return "remaining";
  if (/\bbalance\b/.test(ctx)) return "balance";
  if (/\b(?:due|owed|owing|payable|overdue)\b/.test(ctx)) return "due";
  if (/\b(?:total|charged|charge|billed|costs?|price)\b/.test(ctx)) return "total";
  return "any";
}

function extractAssertedAmounts(text) {
  if (typeof text !== "string" || !text) return [];
  const spans = [];
  const add = (start, end, currency, minorUnits, decimals, role, isMinorLiteral = false) => {
    if (!Number.isFinite(minorUnits)) return;
    if (spans.some((s) => start < s.end && end > s.start)) return;
    spans.push({ start, end, currency, minorUnits, decimals, role, isMinorLiteral });
  };
  const numSrc = "((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)(?![\\d,])";
  const isoSrc = "(USD|EUR|GBP|CAD|AUD|CHF|NZD|SGD|HKD|MXN|JPY|KRW|BRL|INR|SEK|NOK|DKK|PLN|CZK|ILS|ZAR|AED|SAR|BHD|JOD|KWD|OMR|TND)";
  const prefixRe = new RegExp(`(?:(CA\\$|US\\$|A\\$|NZ\\$|HK\\$|S\\$|[$€£¥])|\\b${isoSrc}\\b)\\s*${numSrc}(?:\\s*\\b${isoSrc}\\b)?`, "gi");
  for (const m of text.matchAll(prefixRe)) {
    const sym = m[1] || "";
    const preCode = m[2] ? normalizeCurrencyCode(m[2]) : "";
    const numStr = m[3];
    const postCode = m[4] ? normalizeCurrencyCode(m[4]) : "";
    let currency = preCode || currencyFromSymbol(sym);
    if (postCode) {
      if (preCode && preCode !== postCode) continue;
      if (sym && sym !== "$" && currencyFromSymbol(sym) !== postCode) continue;
      currency = postCode;
    }
    const major = Number(numStr.replace(/,/g, ""));
    if (!Number.isFinite(major)) continue;
    const decimals = currencyDecimals(currency);
    const minorUnits = Number((major * (10 ** decimals)).toFixed(4));
    const role = inferAmountRoleAround(text, m.index, m.index + m[0].length);
    add(m.index, m.index + m[0].length, currency, minorUnits, decimals, role, false);
  }
  const suffixRe = new RegExp(`\\b${numSrc}\\s*(${isoSrc.slice(1, -1)}|dollars?|euros?|pounds?|yen|cents?)\\b`, "gi");
  for (const m of text.matchAll(suffixRe)) {
    const numStr = m[1];
    const unitRaw = m[2].toLowerCase();
    const numeric = Number(numStr.replace(/,/g, ""));
    if (!Number.isFinite(numeric)) continue;
    const role = inferAmountRoleAround(text, m.index, m.index + m[0].length);
    if (unitRaw === "cent" || unitRaw === "cents") {
      add(m.index, m.index + m[0].length, "", Number(numeric.toFixed(4)), 2, role, true);
      continue;
    }
    let currency = normalizeCurrencyCode(unitRaw);
    if (!currency) {
      if (unitRaw.startsWith("dollar")) currency = "USD";
      else if (unitRaw.startsWith("euro")) currency = "EUR";
      else if (unitRaw.startsWith("pound")) currency = "GBP";
      else if (unitRaw === "yen") currency = "JPY";
    }
    const decimals = currencyDecimals(currency);
    const minorUnits = Number((numeric * (10 ** decimals)).toFixed(4));
    add(m.index, m.index + m[0].length, currency, minorUnits, decimals, role, false);
  }
  return spans.map(({ currency, minorUnits, decimals, role, isMinorLiteral }) => ({
    currency,
    minorUnits,
    decimals,
    role,
    isMinorLiteral,
  }));
}

function extractLocationEntries(text) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(/\b(gate|terminal|platform|track|room|suite)\s+([a-z]{0,2}\d[a-z0-9-]{0,7})\b/gi)) {
    const kind = m[1].toLowerCase();
    const val = m[2].trim();
    const token = `${kind}:${val.toLowerCase()}`;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push({ token, display: `${kind} ${val.toUpperCase()}` });
  }
  for (const m of text.matchAll(/\b(gate|terminal)\s+([A-Z])(?=\s|$|[.,?!])/g)) {
    const kind = m[1].toLowerCase();
    const val = m[2];
    const token = `${kind}:${val.toLowerCase()}`;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push({ token, display: `${kind} ${val}` });
  }
  return out;
}

function extractLocationTokens(text) {
  return extractLocationEntries(text).map((entry) => entry.token);
}

function extractSubjectTokens(text, limit = 16) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9]{1,23}/g)) {
    const word = m[0];
    if (SUBJECT_STOP_WORDS.has(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= limit) break;
  }
  return out;
}

function extractClaimWords(text, limit = 32) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9]{1,23}/g)) {
    const word = m[0];
    if (SUBJECT_STOP_WORDS.has(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= limit) break;
  }
  return out;
}

function extractSpecificSubjectWords(text, idTokens = new Set()) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9_-]{1,23}/g)) {
    const raw = m[0];
    if (idTokens.has(raw)) continue;
    for (const part of raw.split(/[_-]+/)) {
      if (!part || part.length < 3 || /^\d+$/.test(part)) continue;
      if (GENERIC_CLAIM_WORDS.has(part) || idTokens.has(part) || seen.has(part)) continue;
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

function wordSetContains(set, word) {
  if (!word || !set || set.size === 0) return false;
  if (set.has(word)) return true;
  if (word.length > 4 && word.endsWith("s") && set.has(word.slice(0, -1))) return true;
  if (set.has(`${word}s`)) return true;
  return false;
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

function addTimeValueToSlot(timeFields, role, rawValue) {
  if (!role) return;
  const strings = [];
  if (typeof rawValue === "string" && rawValue.trim()) {
    strings.push(rawValue.trim());
  } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
    for (const [subKey, subVal] of Object.entries(rawValue)) {
      const sl = subKey.toLowerCase();
      if (typeof subVal === "string" && subVal.trim() && (sl.includes("date") || sl.includes("time") || sl === "at" || sl === "scheduled" || sl === "estimated")) {
        strings.push(subVal.trim());
      }
    }
  }
  if (strings.length === 0) return;
  if (!timeFields[role]) {
    timeFields[role] = { clocks: [], dates: [], clockDisplay: "", dateDisplay: "" };
  }
  const slot = timeFields[role];
  const clockSet = new Set(slot.clocks);
  const dateSet = new Set(slot.dates);
  for (const s of strings) {
    for (const tok of extractClockTimeTokens(s)) {
      clockSet.add(tok);
      if (!slot.clockDisplay) slot.clockDisplay = formatClockToken(tok);
    }
    for (const tok of extractDateAndWeekdayTokens(s)) {
      dateSet.add(tok);
      if (!slot.dateDisplay && tok.startsWith("d:")) slot.dateDisplay = tok.slice(2);
    }
  }
  slot.clocks = [...clockSet];
  slot.dates = [...dateSet];
}

function addLocationEntry(locationMap, token, display) {
  if (!token || locationMap.has(token)) return;
  locationMap.set(token, { token, display: display || token });
}

function buildRecordFromObject(obj, fallbackIds = [], context = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const ids = new Set();
  const canonicalStatuses = new Set();
  const timeFields = {};
  const locationMap = new Map();
  const amountFields = [];
  const labelTokens = new Set();
  const connector = String(context?.connector ?? "").trim().toLowerCase();
  const objectType = typeof obj.object === "string"
    ? obj.object.trim().toLowerCase()
    : typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  const recordCurrency = normalizeCurrencyCode(obj.currency ?? obj.currency_code ?? obj.presentment_currency);
  const recordUsesMinorUnits = MINOR_UNIT_CONNECTORS.has(connector) || MINOR_UNIT_OBJECT_TYPES.has(objectType);

  let subject = "";
  for (const key of SUBJECT_KEYS_PRIORITY) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      subject = val.trim().replace(/\s+/g, " ").slice(0, 90);
      break;
    }
  }

  collectRecordIdsShallow(obj, ids);
  if (ids.size === 0) {
    for (const id of fallbackIds) ids.add(id);
  }

  const inspectLocation = (lower, val) => {
    if (typeof val !== "string" || !val.trim()) return;
    const trimmed = val.trim();
    for (const entry of extractLocationEntries(trimmed)) {
      addLocationEntry(locationMap, entry.token, entry.display);
    }
    if (lower === "gate" || lower === "terminal" || lower === "platform" || lower === "room" || lower === "suite") {
      const cleanLoc = trimmed.replace(new RegExp(`^${lower}\\s+`, "i"), "").trim();
      if (cleanLoc && /^[a-z0-9][a-z0-9-]{0,10}$/i.test(cleanLoc)) {
        addLocationEntry(locationMap, `${lower}:${cleanLoc.toLowerCase()}`, `${lower} ${cleanLoc.toUpperCase()}`);
      }
    }
    for (const w of extractSubjectTokens(trimmed, 8)) labelTokens.add(w);
  };

  const inspectFields = (source, allowRecurse) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    const localCurrency = normalizeCurrencyCode(source.currency ?? source.currency_code) || recordCurrency;
    for (const [k, v] of Object.entries(source)) {
      const lower = k.toLowerCase();
      if (typeof v === "boolean" && Object.hasOwn(RECORD_BOOL_STATUS_KEYS, lower)) {
        const mapped = RECORD_BOOL_STATUS_KEYS[lower][v ? 0 : 1];
        if (mapped) canonicalStatuses.add(mapped);
      } else if (RECORD_STATUS_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        extractObservedStatusesFromText(v, canonicalStatuses);
      }

      if (Object.hasOwn(RECORD_TIME_FIELD_ROLES, lower)) {
        const role = RECORD_TIME_FIELD_ROLES[lower];
        addTimeValueToSlot(timeFields, role, v);
        if (v && typeof v === "object" && !Array.isArray(v) && (role === "departure" || role === "arrival")) {
          for (const [sk, sv] of Object.entries(v)) {
            const sLower = sk.toLowerCase();
            if (RECORD_LOCATION_KEYS.has(sLower)) inspectLocation(sLower, sv);
          }
        }
      }

      if (RECORD_LOCATION_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        inspectLocation(lower, v);
      }

      if (Object.hasOwn(RECORD_AMOUNT_ROLES, lower)) {
        const role = RECORD_AMOUNT_ROLES[lower];
        const fieldIsMinor = MINOR_UNIT_AMOUNT_KEYS.has(lower) || lower.endsWith("_cents") || lower.endsWith("_minor");
        if (typeof v === "number" && Number.isFinite(v)) {
          const decimals = currencyDecimals(localCurrency);
          const isMinor = Number.isInteger(v) && (fieldIsMinor || recordUsesMinorUnits);
          const minorUnits = isMinor ? v : Number((v * (10 ** decimals)).toFixed(4));
          amountFields.push({
            field: lower,
            role,
            currency: localCurrency,
            minorUnits,
            decimals,
            formatted: formatMinorAmount(minorUnits, localCurrency, decimals),
          });
        } else if (typeof v === "string" && v.trim()) {
          const parsedAmounts = extractAssertedAmounts(v);
          if (parsedAmounts.length === 1) {
            const parsed = parsedAmounts[0];
            const currency = parsed.currency || localCurrency;
            const decimals = currencyDecimals(currency);
            amountFields.push({
              field: lower,
              role,
              currency,
              minorUnits: parsed.minorUnits,
              decimals,
              formatted: formatMinorAmount(parsed.minorUnits, currency, decimals),
            });
          } else {
            const numeric = Number(v.replace(/[$,\s]/g, ""));
            if (Number.isFinite(numeric)) {
              const decimals = currencyDecimals(localCurrency);
              const minorUnits = Number((numeric * (10 ** decimals)).toFixed(4));
              amountFields.push({
                field: lower,
                role,
                currency: localCurrency,
                minorUnits,
                decimals,
                formatted: formatMinorAmount(minorUnits, localCurrency, decimals),
              });
            }
          }
        }
      }

      if (RECORD_LABEL_KEYS.has(lower) && typeof v === "string" && v.trim()) {
        for (const w of extractSubjectTokens(v, 16)) labelTokens.add(w);
      }

      if (allowRecurse && v && typeof v === "object" && !Array.isArray(v) && RECORD_SUBOBJECT_KEYS.has(lower)) {
        inspectFields(v, false);
      }
    }
  };

  inspectFields(obj, true);
  const subjectTokens = extractSubjectTokens(subject, 16);
  const locationFields = [...locationMap.values()];
  const hasTime = Object.values(timeFields).some((slot) => slot.clocks.length > 0 || slot.dates.length > 0);
  if (
    ids.size === 0 &&
    canonicalStatuses.size === 0 &&
    !hasTime &&
    locationFields.length === 0 &&
    amountFields.length === 0 &&
    labelTokens.size === 0 &&
    !subject
  ) {
    return null;
  }
  return {
    ids: [...ids].slice(0, 8),
    objectType,
    subject,
    subjectTokens,
    canonicalStatuses: [...canonicalStatuses],
    timeFields,
    locationFields,
    amountFields,
    labelTokens: [...labelTokens].slice(0, 32),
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
      if (key === "data" || key === "response_data" || key === "result" || (key === "response" && !("id" in value)) || Object.keys(value).length <= 3) {
        return unwrapPrimaryPayload(inner, depth + 1);
      }
    }
  }
  return value;
}

function isMcpToolResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.structuredContent && typeof value.structuredContent === "object") return true;
  if (!Array.isArray(value.content)) return false;
  const keys = Object.keys(value);
  if (!keys.every((k) => k === "content" || k === "structuredContent" || k === "isError" || k === "_meta")) {
    return false;
  }
  return value.content.every(
    (part) => part && typeof part === "object" && typeof part.type === "string",
  );
}

function tryParseJsonStructured(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Unwraps an MCP tool result so trusted structured records take precedence over presentation text:
 * `structuredContent` always wins when present, followed by JSON object/array content parts;
 * pure text results stay text-only and are never merged into verified records.
 */
function resolvePrimaryPayload(result) {
  if (!isMcpToolResult(result)) return { kind: "raw", payload: result };
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { kind: "structured", payload: result.structuredContent };
  }
  const textParts = [];
  const jsonParts = [];
  for (const item of Array.isArray(result.content) ? result.content : []) {
    let text = "";
    if (item?.type === "text" && typeof item.text === "string") text = item.text;
    else if (item?.type === "resource" && typeof item.resource?.text === "string") text = item.resource.text;
    if (!text) continue;
    textParts.push(text);
    const parsed = tryParseJsonStructured(text);
    if (parsed) jsonParts.push(parsed);
  }
  if (jsonParts.length === 1) return { kind: "structured", payload: jsonParts[0] };
  if (jsonParts.length > 1) return { kind: "structured", payload: jsonParts };
  return { kind: "text", payload: textParts.join("\n") };
}

function collectStructuredRecords(value, fallbackIds, context, records, depth = 0) {
  if (depth > 4 || value == null || records.length >= 16) return;
  const unwrapped = unwrapPrimaryPayload(value);
  if (Array.isArray(unwrapped)) {
    const itemFallback = unwrapped.length === 1 ? fallbackIds : [];
    for (const item of unwrapped) {
      if (records.length >= 16) break;
      collectStructuredRecords(item, itemFallback, context, records, depth + 1);
    }
    return;
  }
  if (unwrapped && typeof unwrapped === "object") {
    const rec = buildRecordFromObject(unwrapped, fallbackIds, context);
    if (rec) records.push(rec);
  }
}

function extractPrimaryRecords(args, result, context = {}) {
  const argIds = new Set();
  if (args && typeof args === "object") collectIdsFromObject(args, argIds);
  const fallbackIds = [...argIds];

  const resolved = resolvePrimaryPayload(result);
  if (resolved.kind === "text") return [];

  let parsed = resolved.payload;
  if (typeof parsed === "string") {
    parsed = tryParseJsonStructured(parsed);
    if (!parsed) return [];
  }

  if (parsed && typeof parsed === "object") {
    const records = [];
    collectStructuredRecords(parsed, fallbackIds, context, records);
    return records;
  }

  return [];
}

function extractSourceRecordIds(args, result) {
  const out = new Set();
  if (args && typeof args === "object") collectIdsFromObject(args, out);
  const resolved = resolvePrimaryPayload(result);
  if (resolved.kind === "structured") {
    collectIdsFromObject(resolved.payload, out);
    return [...out];
  }
  const value = resolved.payload;
  if (value && typeof value === "object") {
    collectIdsFromObject(value, out);
  } else if (typeof value === "string" && value.trim()) {
    const parsed = tryParseJsonStructured(value);
    if (parsed) {
      collectIdsFromObject(parsed, out);
    } else {
      collectIdsFromText(value, out);
    }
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
  const idx = lower.indexOf("_");
  if (idx > 0 && idx < lower.length - 1) {
    return { connector: lower.slice(0, idx), operation: lower.slice(idx + 1), inferredConnector: true };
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
 * Classifies a host-observed live tool read using host-recorded provenance (`sourceMeta`) and
 * capability/metadata (readOnlyHint, outputSchema, Composio action metadata, with operation-name
 * heuristics as fallback). Static vendor/host allowlists serve only as a fast path, and user-editable
 * MCP server display names are never consulted.
 *
 * Returns `{ role: "primary" | "secondary" | "unknown", connector, operation, recordTypes, recordIds, records }`.
 * - "secondary": email, messaging, chat, notifications, digests (always secondary, never primary proof).
 * - "primary": an owner-configured or verified Composio/trusted-host connection executing a read-only
 *   structured record read, bound to concrete `recordTypes`, `recordIds`, and observed `records`.
 * - "unknown": default closed (web search/fetch, code search, file reads, write tools, untrusted or
 *   unconfigured proxies, display-name spoofs, mixed Composio batches).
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
  const hasResult = result !== null && result !== undefined;
  const isTextOnlyResult = () => hasResult && resolvePrimaryPayload(result).kind === "text";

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
    const items = entries.map((entry) => {
      const parsed = parseComposioSlug(entry.slug);
      const override = parsed.connector && Array.isArray(sourceMeta?.composioRecordTypes?.[parsed.connector])
        ? sourceMeta.composioRecordTypes[parsed.connector]
        : undefined;
      return classifyLiveSource(
        entry.slug,
        entry.args,
        { kind: "composio", operation: entry.slug, ...(override !== undefined && { ownerRecordTypes: override }) },
        null,
      );
    });
    if (items.every((item) => item.role === "secondary")) {
      const connectors = [...new Set(items.map((item) => item.connector).filter(Boolean))];
      return { role: "secondary", connector: connectors.length === 1 ? connectors[0] : "composio", operation: rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    if (items.every((item) => item.role === "primary")) {
      const recordTypes = [...new Set(items.flatMap((item) => item.recordTypes))];
      const idSet = new Set(items.flatMap((item) => item.recordIds));
      for (const id of extractSourceRecordIds(null, result)) idSet.add(id);
      const batchArgs = entries.length === 1 ? entries[0].args : null;
      const batchConnector = items.length === 1 ? items[0].connector : "composio";
      const records = extractPrimaryRecords(batchArgs, result, { connector: batchConnector, recordTypes });
      return {
        role: recordTypes.length > 0 ? "primary" : "unknown",
        connector: batchConnector,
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
    const { connector, operation, inferredConnector } = parseComposioSlug(rawOp);
    if (
      SECONDARY_CONNECTORS.has(connector) ||
      SECONDARY_OP_RE.test(rawOp) ||
      SECONDARY_OP_RE.test(operation) ||
      isSecondaryMessagingTool(operation || rawOp, { outputSchema: sourceMeta?.outputSchema, connector })
    ) {
      return { role: "secondary", connector, operation: operation || rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    // Fast path: static authoritative rule.
    if (!inferredConnector) {
      const rule = matchAuthoritativeRule(connector, operation);
      if (rule) {
        const recordTypes = applyOwnerRecordTypes([...rule.recordTypes], sourceMeta?.ownerRecordTypes);
        if (recordTypes.length === 0) return { ...empty, connector, operation: operation || rawOp };
        return {
          role: "primary",
          connector,
          operation,
          recordTypes,
          recordIds: extractSourceRecordIds(args, result),
          records: extractPrimaryRecords(args, result, { connector, recordTypes }),
        };
      }
    }
    // Capability + metadata path for any Composio connector/action (including unlisted toolkits).
    const cap = classifyToolCapability(
      {
        name: operation || rawOp,
        readOnly: sourceMeta?.readOnly,
        destructive: sourceMeta?.destructive,
        outputSchema: sourceMeta?.outputSchema,
        inputSchema: sourceMeta?.inputSchema,
        title: sourceMeta?.title,
        description: sourceMeta?.description,
      },
      {
        ownerRecordTypes: sourceMeta?.ownerRecordTypes,
        connector,
        requireReadOnlyAnnotation: false,
      },
    );
    if (cap.role === "secondary") {
      return { role: "secondary", connector, operation: operation || rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    if (cap.role === "primary" && (sourceMeta?.outputSchema || !isTextOnlyResult())) {
      return {
        role: "primary",
        connector: connector || "composio",
        operation: operation || rawOp,
        recordTypes: cap.recordTypes,
        recordIds: extractSourceRecordIds(args, result),
        records: extractPrimaryRecords(args, result, { connector: connector || "composio", recordTypes: cap.recordTypes }),
      };
    }
    return { ...empty, connector, operation: operation || rawOp };
  }

  // 5. MCP server tools with host-supplied provenance (never trusts server.name / proxyPrefix).
  if (sourceMeta?.kind === "mcp") {
    const trustedConnector = resolveTrustedMcpConnector(sourceMeta);
    if (
      SECONDARY_CONNECTORS.has(trustedConnector) ||
      SECONDARY_OP_RE.test(rawOp) ||
      isSecondaryMessagingTool(rawOp, { outputSchema: sourceMeta.outputSchema, connector: trustedConnector })
    ) {
      return { role: "secondary", connector: trustedConnector, operation: rawOp, recordTypes: [], recordIds: [], records: [] };
    }
    // Fast path: static trusted vendor host or official stdio package.
    if (trustedConnector) {
      const strippedOp = rawOp.startsWith(trustedConnector + "_") ? rawOp.slice(trustedConnector.length + 1) : rawOp;
      const rule = matchAuthoritativeRule(trustedConnector, strippedOp) ?? matchAuthoritativeRule(trustedConnector, rawOp);
      if (rule) {
        const recordTypes = applyOwnerRecordTypes([...rule.recordTypes], sourceMeta.ownerRecordTypes);
        if (recordTypes.length === 0) return { ...empty, connector: trustedConnector, operation: rawOp };
        return {
          role: "primary",
          connector: trustedConnector,
          operation: strippedOp,
          recordTypes,
          recordIds: extractSourceRecordIds(args, result),
          records: extractPrimaryRecords(args, result, { connector: trustedConnector, recordTypes }),
        };
      }
    }
    // General provenance + capability path: any connection the owner configured in Settings
    // (from host-recorded provenance, never the display name) can be primary for read-only
    // structured record reads.
    if (sourceMeta.ownerConfigured === true) {
      const cap = classifyToolCapability(
        {
          name: rawOp,
          readOnly: sourceMeta.readOnly,
          destructive: sourceMeta.destructive,
          outputSchema: sourceMeta.outputSchema,
          inputSchema: sourceMeta.inputSchema,
          title: sourceMeta.title,
          description: sourceMeta.description,
        },
        {
          ownerRecordTypes: sourceMeta.ownerRecordTypes,
          connector: trustedConnector,
          requireReadOnlyAnnotation: true,
        },
      );
      if (cap.role === "secondary") {
        return { role: "secondary", connector: trustedConnector, operation: rawOp, recordTypes: [], recordIds: [], records: [] };
      }
      if (cap.role === "primary" && (sourceMeta.outputSchema || !isTextOnlyResult())) {
        const effConnector = trustedConnector || "mcp";
        return {
          role: "primary",
          connector: effConnector,
          operation: rawOp,
          recordTypes: cap.recordTypes,
          recordIds: extractSourceRecordIds(args, result),
          records: extractPrimaryRecords(args, result, { connector: effConnector, recordTypes: cap.recordTypes }),
        };
      }
    }
    return { ...empty, connector: trustedConnector, operation: rawOp };
  }

  // 6. Untrusted/unknown provenance (including bare "<DisplayName>__<op>" without trusted sourceMeta):
  // still flag secondary mail/messaging operations, but never grant primary status.
  if (SECONDARY_OP_RE.test(rawOp) || SECONDARY_CONNECTORS.has(proxyPrefix) || isSecondaryMessagingTool(rawOp, { connector: proxyPrefix })) {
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

const LOCAL_WORKFLOW_WORDS = new Set([
  "routine", "routines", "job", "jobs", "run", "runs", "bot", "bots", "approval", "approvals", "approve",
  "question", "questions", "review", "plan", "step", "steps", "work", "something", "check", "unfinished",
  "incomplete", "input", "reply", "answer", "sign", "signin", "login", "auth", "token", "reauth",
]);
const ROUTINE_ARTIFACT_WORDS = new Set(["report", "reports", "summary", "digest", "brief", "briefing"]);

const EXTERNAL_EVENT_VERB_RE = /\b(?:towed|shipped|delivered|cancelled|canceled|rescheduled|postponed|charged|billed|debited|refunded|declined|departed|landed|boarded)\b/gi;

const STATUS_PREDICATES = {
  delivered: "was delivered",
  cancelled: "was cancelled",
  shipped: "shipped",
  delayed: "is delayed",
  rescheduled: "was rescheduled",
  overdue: "is overdue",
  paid: "is paid",
  unpaid: "is unpaid",
  open: "is open",
  closed: "is closed",
  pending: "is pending",
  failed: "failed",
  blocked: "is blocked",
  refunded: "was refunded",
  declined: "was declined",
  confirmed: "is confirmed",
};

const OBJECT_TYPE_NOUNS = {
  invoice: "Invoice",
  charge: "Charge",
  payment_intent: "Payment",
  subscription: "Subscription",
  payout: "Payout",
  refund: "Refund",
  order: "Order",
  shipment: "Shipment",
  fulfillment: "Shipment",
  event: "Event",
  issue: "Issue",
  pull_request: "PR",
  flight: "Flight",
  task: "Task",
};

const DOMAIN_NOUNS = {
  billing: "Invoice",
  order: "Order",
  shipping: "Shipment",
  calendar: "Event",
  flight: "Flight",
  travel: "Trip",
  home: "Device",
  issue: "Issue",
  task: "Task",
};

function connectorDisplayName(connector) {
  const key = String(connector ?? "").trim().toLowerCase();
  if (!key || key === "mcp") return "your connected source";
  if (CONNECTOR_DISPLAY_NAMES[key]) return CONNECTOR_DISPLAY_NAMES[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function amountRolesCompatible(claimRole, obsRole) {
  if (claimRole === "any") {
    return obsRole === "due" || obsRole === "remaining" || obsRole === "balance" || obsRole === "total";
  }
  if (claimRole === "due") return obsRole === "due" || obsRole === "remaining" || obsRole === "balance";
  if (claimRole === "remaining") return obsRole === "remaining" || obsRole === "due" || obsRole === "balance";
  if (claimRole === "balance") return obsRole === "balance" || obsRole === "due" || obsRole === "remaining";
  if (claimRole === "total") return obsRole === "total" || obsRole === "due" || obsRole === "balance";
  return claimRole === obsRole;
}

function resolveTimeSlotsForRole(timeFields, role) {
  if (!timeFields || typeof timeFields !== "object") return [];
  if (role === "start") {
    if (timeFields.start) return [{ role: "start", slot: timeFields.start }];
    if (timeFields.scheduled) return [{ role: "scheduled", slot: timeFields.scheduled }];
    return [];
  }
  if (role === "end") {
    return timeFields.end ? [{ role: "end", slot: timeFields.end }] : [];
  }
  if (role === "departure") {
    if (timeFields.departure) return [{ role: "departure", slot: timeFields.departure }];
    if (timeFields.start) return [{ role: "start", slot: timeFields.start }];
    return [];
  }
  if (role === "arrival") {
    if (timeFields.arrival) return [{ role: "arrival", slot: timeFields.arrival }];
    if (timeFields.end) return [{ role: "end", slot: timeFields.end }];
    return [];
  }
  if (role === "boarding") {
    return timeFields.boarding ? [{ role: "boarding", slot: timeFields.boarding }] : [];
  }
  if (role === "due") {
    if (timeFields.due) return [{ role: "due", slot: timeFields.due }];
    if (timeFields.scheduled) return [{ role: "scheduled", slot: timeFields.scheduled }];
    return [];
  }
  // Default / unspecified time claims bind only to the primary start/departure/due/scheduled field, never end or arrival.
  for (const primaryRole of ["start", "departure", "due", "scheduled"]) {
    if (timeFields[primaryRole]) return [{ role: primaryRole, slot: timeFields[primaryRole] }];
  }
  return [];
}

function formatAmountClause(obs) {
  if (!obs?.formatted) return "";
  switch (obs.role) {
    case "due": return `has ${obs.formatted} due`;
    case "remaining": return `has ${obs.formatted} remaining`;
    case "balance": return `has a balance of ${obs.formatted}`;
    case "paid": return `was paid ${obs.formatted}`;
    case "refund": return `was refunded ${obs.formatted}`;
    case "subtotal": return `has a subtotal of ${obs.formatted}`;
    default: return `totals ${obs.formatted}`;
  }
}

function formatTimeClause(role, matchedClock, matchedDate) {
  const clock = matchedClock ? formatClockToken(matchedClock) : "";
  const date = matchedDate?.startsWith("d:")
    ? matchedDate.slice(2)
    : matchedDate?.startsWith("md:")
      ? matchedDate.slice(3)
      : matchedDate?.startsWith("w:")
        ? matchedDate.slice(2)
        : "";
  if (!clock && !date) return "";
  const when = clock && date ? `at ${clock} on ${date}` : clock ? `at ${clock}` : `on ${date}`;
  switch (role) {
    case "start": return `starts ${when}`;
    case "end": return `ends ${when}`;
    case "departure": return `departs ${when}`;
    case "arrival": return `arrives ${when}`;
    case "boarding": return `boards ${when}`;
    case "due": return `is due ${when}`;
    default: return `is scheduled ${when}`;
  }
}

function renderVerifiedRecordAlert(rec, matched, meta, candidateTypes, candidateIds) {
  const connectorLabel = connectorDisplayName(meta.connector);
  const entityNoun = OBJECT_TYPE_NOUNS[rec.objectType]
    || DOMAIN_NOUNS[candidateTypes[0]]
    || DOMAIN_NOUNS[meta.recordTypes[0]]
    || "Record";
  const matchedId = candidateIds.length > 0
    ? (rec.ids.find((sid) => idMatches(candidateIds[0], sid)) || rec.ids[0] || "")
    : (rec.ids[0] || "");
  const subjectText = rec.subject
    ? rec.subject
    : matchedId
      ? `${entityNoun} ${matchedId}`
      : entityNoun;

  const clauses = [];
  for (const amt of matched.amounts) {
    const clause = formatAmountClause(amt);
    if (clause && !clauses.includes(clause)) clauses.push(clause);
  }
  for (const t of matched.times) {
    const clause = formatTimeClause(t.role, t.clock, t.date);
    if (clause && !clauses.includes(clause)) clauses.push(clause);
  }
  for (const loc of matched.locations) {
    const clause = `at ${loc.display}`;
    if (!clauses.includes(clause)) clauses.push(clause);
  }
  const subjectLower = subjectText.toLowerCase();
  const statusClauses = [];
  for (const st of matched.statuses) {
    const pred = STATUS_PREDICATES[st];
    if (!pred) continue;
    // Avoid duplicating a status already stated in the bound record's subject.
    if (rec.subject && clauses.length === 0 && subjectLower.includes(st)) continue;
    if (!statusClauses.includes(pred)) statusClauses.push(pred);
  }

  let title = "";
  if (clauses.length > 0) {
    const allClauses = [...clauses, ...statusClauses];
    title = `${subjectText} ${allClauses.join(", ")}`;
  } else if (statusClauses.length > 0) {
    title = `${subjectText} ${statusClauses.join(", ")}`;
  } else if (rec.subject && matched.statuses.length > 0) {
    title = rec.subject;
  } else {
    return null;
  }

  title = title.trim().replace(/\s+/g, " ").slice(0, 120);
  if (!title || title.includes("\n")) return null;
  const why = `Verified in ${connectorLabel}: ${title}.`;
  const next = `Open ${connectorLabel} to review.`;
  return { title, why, next, offer: null };
}

function evaluatePrimaryProof(target, candidate) {
  const meta = liveSourceMeta(target);
  if (meta.role === "secondary") return { error: "secondary_only", rendered: null };
  if (meta.role !== "primary") return { error: "mismatched_primary_evidence", rendered: null };
  if (!meta.recordTypes.length) return { error: "mismatched_primary_evidence", rendered: null };

  const candidateTypes = inferCandidateRecordTypes(candidate);
  const candidateIds = extractCandidateRecordIds(candidate);
  if (candidateTypes.length > 0 && !candidateTypes.every((rt) => meta.recordTypes.includes(rt))) {
    return { error: "mismatched_primary_evidence", rendered: null };
  }
  if (candidateIds.length > 0 && !recordIdsMatch(candidateIds, meta.recordIds)) {
    return { error: "mismatched_primary_evidence", rendered: null };
  }

  // Bind the candidate to one specific structured primary record held in memory for this run.
  const allRecords = (Array.isArray(meta.records) ? meta.records : []).filter((r) => r && r.structured === true);
  if (allRecords.length === 0) return { error: "mismatched_primary_evidence", rendered: null };

  if (candidateTypes.length === 0) {
    const hasMatchingId = candidateIds.length > 0 && recordIdsMatch(candidateIds, meta.recordIds);
    const fullText = [candidate.title, candidate.why, candidate.next, candidate.offer?.label]
      .filter((v) => typeof v === "string")
      .join(" ")
      .toLowerCase();
    const mentionsConnector = Boolean(meta.connector && fullText.includes(meta.connector));
    const titleWords = new Set(extractClaimWords(candidate.title, 32));
    const matchesRecordSubject = allRecords.some(
      (r) =>
        Array.isArray(r.subjectTokens) &&
        r.subjectTokens.length > 0 &&
        r.subjectTokens.every((w) => wordSetContains(titleWords, w)),
    );
    if (!hasMatchingId && !mentionsConnector && !matchesRecordSubject) {
      return { error: "mismatched_primary_evidence", rendered: null };
    }
  }

  let boundRecords;
  if (candidateIds.length > 0) {
    const matching = allRecords.filter(
      (r) => Array.isArray(r.ids) && candidateIds.every((cid) => r.ids.some((sid) => idMatches(cid, sid))),
    );
    if (matching.length !== 1) return { error: "mismatched_primary_evidence", rendered: null };
    boundRecords = matching;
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
  const clockClaims = extractRoleTaggedClockClaims(allText);
  const dateClaims = extractRoleTaggedDateClaims(claimText);
  const timeClaims = [...clockClaims, ...dateClaims];
  const locationClaims = extractLocationEntries(allText);
  const amountClaims = extractAssertedAmounts(allText);
  const claimWords = new Set(extractClaimWords(claimText, 48));
  const connectorWords = new Set(extractSubjectTokens(`${meta.connector} ${connectorDisplayName(meta.connector)}`, 8));

  const matchRecord = (rec) => {
    const obsStatuses = new Set(Array.isArray(rec.canonicalStatuses) ? rec.canonicalStatuses : []);
    const obsTimeFields = rec.timeFields && typeof rec.timeFields === "object" ? rec.timeFields : {};
    const obsLocations = Array.isArray(rec.locationFields) ? rec.locationFields : [];
    const obsAmounts = Array.isArray(rec.amountFields) ? rec.amountFields : [];
    const obsSubjectTokens = Array.isArray(rec.subjectTokens) ? rec.subjectTokens : [];
    const obsLabels = Array.isArray(rec.labelTokens) ? rec.labelTokens : [];

    // 1. Status binding
    for (const neg of negatedStatuses) {
      if (obsStatuses.has(neg)) return null;
    }
    const matchedStatuses = [];
    for (const st of assertedStatuses) {
      if (!obsStatuses.has(st)) return null;
      if (!matchedStatuses.includes(st)) matchedStatuses.push(st);
    }

    // 2. Role-bound temporal field matching (start != end, departure != arrival)
    const matchedTimeByRole = new Map();
    for (const claim of timeClaims) {
      const slots = resolveTimeSlotsForRole(obsTimeFields, claim.role);
      const hit = slots.find(({ slot }) =>
        claim.kind === "clock"
          ? Array.isArray(slot.clocks) && slot.clocks.includes(claim.token)
          : Array.isArray(slot.dates) && slot.dates.includes(claim.token),
      );
      if (!hit) return null;
      if (!matchedTimeByRole.has(hit.role)) {
        matchedTimeByRole.set(hit.role, { role: hit.role, clock: "", date: "" });
      }
      const entry = matchedTimeByRole.get(hit.role);
      if (claim.kind === "clock" && !entry.clock) entry.clock = claim.token;
      if (claim.kind === "date" && !entry.date) entry.date = claim.token;
    }
    const matchedTimes = [...matchedTimeByRole.values()];

    // 3. Field-, unit-, and currency-bound monetary matching
    const matchedAmounts = [];
    for (const claim of amountClaims) {
      const hit = obsAmounts.find((obs) => {
        if (Math.abs(obs.minorUnits - claim.minorUnits) > 1e-6) return false;
        if (!amountRolesCompatible(claim.role, obs.role)) return false;
        if (claim.isMinorLiteral) {
          if (obs.decimals !== 2) return false;
          if (claim.currency && obs.currency !== claim.currency) return false;
          return true;
        }
        if (obs.currency && claim.currency !== obs.currency) return false;
        if (!obs.currency && claim.currency) return false;
        return true;
      });
      if (!hit) return null;
      if (!matchedAmounts.some((a) => a.field === hit.field && a.minorUnits === hit.minorUnits && a.currency === hit.currency)) {
        matchedAmounts.push(hit);
      }
    }

    // 4. Location binding
    const matchedLocations = [];
    for (const loc of locationClaims) {
      const hit = obsLocations.find((obs) => obs.token === loc.token);
      if (!hit) return null;
      if (!matchedLocations.some((l) => l.token === hit.token)) matchedLocations.push(hit);
    }

    // 5. Subject binding: prevent substituting a foreign subject (e.g. dentist appointment for Design review)
    const idTokens = new Set();
    for (const rawId of [...(rec.ids ?? []), ...candidateIds]) {
      const low = String(rawId).toLowerCase();
      idTokens.add(low);
      for (const part of low.split(/[_-]+/)) {
        if (part) idTokens.add(part);
      }
    }
    const allowedWords = new Set([...obsSubjectTokens, ...obsLabels, ...connectorWords, ...idTokens]);
    const titleSpecific = extractSpecificSubjectWords(candidate.title, idTokens);
    for (const word of titleSpecific) {
      if (!wordSetContains(allowedWords, word)) return null;
    }
    if (obsSubjectTokens.length > 0 && candidateIds.length === 0) {
      const hasSubjectOverlap = obsSubjectTokens.some((w) => wordSetContains(claimWords, w));
      if (!hasSubjectOverlap) return null;
    }

    // 6. Require at least one representable, matched primary fact and host-render it.
    if (
      matchedStatuses.length === 0 &&
      matchedTimes.length === 0 &&
      matchedAmounts.length === 0 &&
      matchedLocations.length === 0
    ) {
      return null;
    }
    const rendered = renderVerifiedRecordAlert(
      rec,
      { statuses: matchedStatuses, times: matchedTimes, amounts: matchedAmounts, locations: matchedLocations },
      meta,
      candidateTypes,
      candidateIds,
    );
    if (!rendered) return null;
    return rendered;
  };

  const renderedMatches = [];
  for (const rec of boundRecords) {
    const rendered = matchRecord(rec);
    if (rendered) renderedMatches.push(rendered);
  }
  if (renderedMatches.length === 0) return { error: "mismatched_primary_evidence", rendered: null };
  // Hold if multiple unindexed records match with different facts.
  const firstTitle = renderedMatches[0].title;
  if (renderedMatches.length > 1 && renderedMatches.some((r) => r.title !== firstTitle)) {
    return { error: "mismatched_primary_evidence", rendered: null };
  }
  return { error: "", rendered: renderedMatches[0] };
}

function extractSignalInfo(fact) {
  if (fact?.signalMeta && typeof fact.signalMeta === "object") {
    return {
      entity: String(fact.signalMeta.entity ?? "generic"),
      entityId: String(fact.signalMeta.entityId ?? ""),
      runId: String(fact.signalMeta.runId ?? ""),
      title: String(fact.signalMeta.title ?? ""),
      state: String(fact.signalMeta.state ?? ""),
      detail: String(fact.signalMeta.detail ?? ""),
      requestKind: String(fact.signalMeta.requestKind ?? ""),
      text: typeof fact.text === "string" ? fact.text : "",
    };
  }
  const key = String(fact?.key ?? "");
  const text = typeof fact?.text === "string" ? fact.text : "";
  const quotedTitle = /[“"]([^”"]{1,120})[”"]/.exec(text)?.[1] ?? "";
  if (key.startsWith("task:")) {
    const state = /\bblocked\b/i.test(text) ? "blocked" : /\breview\b/i.test(text) ? "review" : "";
    return { entity: "task", entityId: key.slice(5), runId: "", title: quotedTitle, state, detail: "", requestKind: "", text };
  }
  if (key.startsWith("run:")) {
    const state = /\bneeds the person\b/i.test(text) ? "needs_you" : /\bfailed\b/i.test(text) ? "failed" : "";
    const detailMatch = /(?:\bfailed\b|\bneeds the person\b)\s*(?:\([^)]*\))?:\s*(.+)$/i.exec(text);
    return { entity: "routine", entityId: key.slice(4), runId: key.slice(4), title: quotedTitle, state, detail: detailMatch?.[1]?.trim() ?? "", requestKind: "", text };
  }
  if (key.startsWith("turn:")) {
    return { entity: "turn", entityId: key.slice(5), runId: key.slice(5), title: quotedTitle, state: "stopped", detail: "", requestKind: "", text };
  }
  if (key.startsWith("request:")) {
    const requestKind = /\bapproval\b/i.test(text) ? "approval" : /\bquestion\b/i.test(text) ? "question" : "";
    return { entity: "request", entityId: key.slice(8), runId: "", title: quotedTitle, state: "waiting", detail: "", requestKind, text };
  }
  return { entity: "generic", entityId: "", runId: "", title: quotedTitle, state: "", detail: "", requestKind: "", text };
}

function allowedSignalStatuses(state) {
  switch (state) {
    case "failed": return ["failed", "blocked"];
    case "needs_you": return ["failed", "blocked", "pending"];
    case "stopped": return ["pending", "blocked", "failed"];
    case "blocked": return ["blocked", "pending"];
    case "review": return ["pending", "open"];
    case "waiting": return ["pending"];
    default: return ["failed", "blocked", "pending", "open"];
  }
}

function signalSupportsCandidate(sigFact, candidate) {
  const sig = extractSignalInfo(sigFact);
  const sigText = [sig.title, sig.detail, sig.text].filter(Boolean).join(" ");
  const sigTextLower = sigText.toLowerCase();

  const claimText = [candidate.title, candidate.why].filter((v) => typeof v === "string" && v.trim()).join("\n");
  const allText = [
    candidate.title,
    candidate.why,
    candidate.next,
    typeof candidate.offer === "string" ? candidate.offer : candidate.offer?.label,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");

  // 1. Domain scoping: a local signal never exempts an unrelated external domain (e.g. flight, order, calendar).
  const sigDomains = new Set(inferCandidateRecordTypes({ title: sig.title, why: sig.detail || sig.text }));
  if (sig.entity === "task") sigDomains.add("task");
  const candidateTypes = inferCandidateRecordTypes(candidate);
  for (const dom of candidateTypes) {
    if (!sigDomains.has(dom)) return false;
  }

  // 2. Observed state scoping: asserted statuses must match the observed signal state or text.
  const baseStatuses = new Set(allowedSignalStatuses(sig.state));
  const allowedStatuses = new Set(baseStatuses);
  if (
    sig.entity === "routine" &&
    sig.state === "needs_you" &&
    /\b(?:sign[- ]?in|login|session|token|auth|oauth|credential)\b/i.test(allText) &&
    !/\b(?:card|subscription|passport|domain|license|warranty|coupon|voucher)\b/i.test(allText)
  ) {
    allowedStatuses.add("expired");
  }
  extractObservedStatusesFromText(sigText, allowedStatuses);
  const { positive: assertedStatuses, negated: negatedStatuses } = extractCandidateStatuses(allText);
  for (const st of assertedStatuses) {
    if (!allowedStatuses.has(st)) return false;
  }
  for (const neg of negatedStatuses) {
    if (sig.state && baseStatuses.has(neg)) return false;
  }
  if (sig.state === "blocked" && /\b(?:in|needs?|ready\s+for|waiting\s+for)\s+review\b/i.test(allText) && !/\breview\b/i.test(sigText)) {
    return false;
  }
  if (sig.state === "review" && /\bblocked\b/i.test(allText) && !/\bblocked\b/i.test(sigText)) {
    return false;
  }

  // 3. Concrete value scoping: IDs, times, dates, amounts, and locations must come from the signal itself.
  const sigIds = new Set();
  for (const rawId of [sig.entityId, sig.runId]) {
    const norm = normalizeRecordId(rawId);
    if (norm) sigIds.add(norm);
  }
  collectIdsFromText(sigText, sigIds);
  const candidateIds = extractCandidateRecordIds(candidate);
  for (const cid of candidateIds) {
    if (![...sigIds].some((sid) => idMatches(cid, sid))) return false;
  }

  const sigClocks = new Set(extractClockTimeTokens(sigText));
  const assertedClocks = extractClockTimeTokens(allText);
  for (const tok of assertedClocks) {
    if (!sigClocks.has(tok)) return false;
  }

  const sigDates = new Set(extractDateAndWeekdayTokens(sigText));
  const assertedDates = extractDateAndWeekdayTokens(claimText);
  for (const tok of assertedDates) {
    if (!sigDates.has(tok)) return false;
  }

  const sigAmounts = extractAssertedAmounts(sigText);
  const assertedAmounts = extractAssertedAmounts(allText);
  for (const amt of assertedAmounts) {
    const matched = sigAmounts.some(
      (sa) => Math.abs(sa.minorUnits - amt.minorUnits) < 1e-6 && (!amt.currency || !sa.currency || sa.currency === amt.currency),
    );
    if (!matched) return false;
  }

  const sigLocations = new Set(extractLocationTokens(sigText));
  const assertedLocations = extractLocationTokens(allText);
  for (const loc of assertedLocations) {
    if (!sigLocations.has(loc)) return false;
  }

  // 4. Reject external-event verbs absent from the signal itself.
  for (const m of claimText.matchAll(EXTERNAL_EVENT_VERB_RE)) {
    const verb = m[0].toLowerCase();
    if (!sigTextLower.includes(verb)) return false;
  }

  // 5. Subject scoping when making a factual/status assertion against a titled local signal.
  const hasAssertion =
    containsFactualClaim(candidate) ||
    assertedStatuses.length > 0 ||
    candidateTypes.length > 0 ||
    candidateIds.length > 0 ||
    assertedClocks.length > 0 ||
    assertedDates.length > 0 ||
    assertedAmounts.length > 0 ||
    assertedLocations.length > 0;
  if (hasAssertion && sig.title && (sig.entity === "task" || sig.entity === "request" || sig.entity === "routine" || sig.entity === "turn")) {
    const sigIdTokens = new Set();
    for (const rawId of sigIds) {
      sigIdTokens.add(rawId);
      for (const part of rawId.split(/[_-]+/)) {
        if (part) sigIdTokens.add(part);
      }
    }
    const sigTitleWords = extractSubjectTokens(sig.title, 24);
    const sigAllowedWords = new Set([
      ...sigTitleWords,
      ...extractSubjectTokens(sig.detail, 24),
      ...extractSubjectTokens(sig.text, 32),
      ...sigIdTokens,
      ...LOCAL_WORKFLOW_WORDS,
      ...(sig.entity === "routine" ? ROUTINE_ARTIFACT_WORDS : []),
      sig.entity,
      ...(sig.requestKind ? [sig.requestKind] : []),
    ]);
    const titleSpecific = extractSpecificSubjectWords(candidate.title, sigIdTokens);
    const hasForeignWord = titleSpecific.some((word) => !wordSetContains(sigAllowedWords, word));
    if (hasForeignWord) {
      if (sig.entity === "task" || sig.entity === "request") return false;
      const candidateTitleWords = new Set(extractClaimWords(candidate.title, 24));
      const mentionsSigTitle = sigTitleWords.some((word) => wordSetContains(candidateTitleWords, word));
      if (!mentionsSigTitle) return false;
    }
  }

  return true;
}

function secondarySourceLabel(fact) {
  const connector = String(fact?.sourceConnector ?? "").trim().toLowerCase();
  const op = normalizeOperationName(fact?.sourceOperation || fact?.tool || "");
  if (
    connector === "mac_mail" ||
    connector === "gmail" ||
    connector === "outlook_mail" ||
    connector === "imap" ||
    connector === "mail" ||
    connector === "email" ||
    /(?:^|_)(?:mail|email|emails|gmail|imap|inbox|mailbox)(?:$|_)/.test(op)
  ) {
    return "your inbox";
  }
  if (
    connector === "mac_imessage" ||
    connector === "sms" ||
    connector === "slack" ||
    connector === "discord" ||
    connector === "telegram" ||
    connector === "whatsapp" ||
    connector === "teams" ||
    connector === "microsoft_teams" ||
    /(?:^|_)(?:imessage|sms|mms|message|messages|dm|dms|chat|chats|slack|teams)(?:$|_)/.test(op)
  ) {
    return "your messages";
  }
  return "a notification";
}

/**
 * Renders an unconfirmed lead strictly from a host-observed secondary source (inbox or messages),
 * naming its source and its limit. Returns null for fact-free questions or missing secondary evidence.
 */
export function renderSecondaryLead({ title = "", why = "", next = "" } = {}, secondaryFacts = []) {
  const source = Array.isArray(secondaryFacts) ? secondaryFacts.find((f) => liveSourceRole(f) === "secondary") : null;
  if (!source) return null;
  const cleanTitle = shortText(title, 120);
  const cleanWhy = shortText(why, 480);
  const cleanNext = shortText(next, 300) || "Check the primary source to confirm.";
  if (!cleanTitle || cleanTitle.includes("\n") || !cleanWhy) return null;
  // Never deliver a fact-free confirmation question.
  if (/^could\s+you\s+confirm\s+(?:the\s+current\s+status\s+of|whether)\b/i.test(cleanTitle)) return null;
  if (isGentleQuestion({ title: cleanTitle }) && /not\s+been\s+confirmed\s+against\s+the\s+primary\s+source/i.test(cleanWhy)) return null;
  const sourceLabel = secondarySourceLabel(source);
  const prefix = `From ${sourceLabel}: `;
  const attributedTitle = cleanTitle.toLowerCase().startsWith(prefix.toLowerCase())
    ? cleanTitle.slice(0, 120)
    : (prefix + cleanTitle).slice(0, 120);
  const limitNote = `Unconfirmed lead from ${sourceLabel}; not verified against a primary source.`;
  const attributedWhy = cleanWhy.toLowerCase().includes("not verified against a primary source")
    ? cleanWhy.slice(0, 600)
    : `${cleanWhy}${/[.!?]$/.test(cleanWhy) ? " " : ". "}${limitNote}`.slice(0, 600);
  return { title: attributedTitle, why: attributedWhy, next: cleanNext, offer: null };
}

function verifyCandidate(
  verification,
  { method, facts = [], byId = null, title = "", why = "", next = "", offer = null, timeSensitive = false, availablePrimaryDomains = null } = {},
) {
  const hasFactsContext = Array.isArray(facts) && facts.length > 0;
  const factIds = new Set(facts.map((e) => e.id));
  const liveFacts = facts.filter((e) => e.kind === "live");
  const primaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "primary");
  const secondaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "secondary");
  const signalFacts = facts.filter((e) => e.kind === "signal");
  const hasSignal = signalFacts.length > 0;
  const hasLive = liveFacts.length > 0;
  const finalCandidate = { title, why, next, offer };

  if (verification) {
    if (verification.status === "secondary_only") return { error: "secondary_only", rendered: null };
    if (verification.status === "unverified") return { error: "unverified", rendered: null };
    if (verification.status === "failed") return { error: "failed", rendered: null };
    const isLeadStatus = verification.status === "secondary_lead" || verification.status === "gentle_check";
    if (verification.pending === true && verification.rechecked !== true && !isLeadStatus) {
      return { error: "pending_unrechecked", rendered: null };
    }
    if (isLeadStatus) {
      // Never deliver a fact-free confirmation question. Drop unless backed by a host-observed
      // secondary source with concrete facts, and only when no primary source covers that domain.
      if (!hasFactsContext || secondaryLiveFacts.length === 0) {
        return { error: "unverified_lead", rendered: null };
      }
      if (availablePrimaryDomains && availablePrimaryDomains.size > 0) {
        const domains = inferCandidateRecordTypes(finalCandidate).filter((d) => SOURCE_RECORD_TYPES.includes(d));
        if (domains.length > 0 && domains.every((d) => availablePrimaryDomains.has(d))) {
          return { error: "missing_primary_evidence", rendered: null };
        }
      }
      const rendered = renderSecondaryLead({ title, why, next }, secondaryLiveFacts);
      if (!rendered) return { error: "unverified_lead", rendered: null };
      return { error: "", rendered };
    }
    if (verification.evidenceId && hasFactsContext) {
      const target = (byId ? byId.get(verification.evidenceId) : null) ?? facts.find((e) => e.id === verification.evidenceId);
      if (!target || !factIds.has(target.id)) return { error: "mismatched_primary_evidence", rendered: null };
      if (target.kind === "live") {
        const proof = evaluatePrimaryProof(target, finalCandidate);
        if (proof.error) return proof;
        return proof;
      }
      if (hasLive) return { error: "mismatched_primary_evidence", rendered: null };
      if (target.kind !== "signal") return { error: "mismatched_primary_evidence", rendered: null };
      if (!signalSupportsCandidate(target, finalCandidate)) {
        return { error: "mismatched_primary_evidence", rendered: null };
      }
      return { error: "", rendered: null };
    }
  }

  if (!hasFactsContext) return { error: "", rendered: null };

  // Any candidate referencing live external tool reads must verify against a bound
  // host-observed primary record (or surface as an attributed secondary lead when no primary source exists).
  if (hasLive) {
    const id = verification?.evidenceId;
    if (verification?.status !== "verified" || !id) {
      return {
        error: secondaryLiveFacts.length > 0 && primaryLiveFacts.length === 0
          ? "secondary_only"
          : "missing_primary_evidence",
        rendered: null,
      };
    }
    const target = (byId ? byId.get(id) : null) ?? facts.find((e) => e.id === id);
    if (!target || !factIds.has(target.id) || target.kind !== "live") {
      return { error: "mismatched_primary_evidence", rendered: null };
    }
    return evaluatePrimaryProof(target, finalCandidate);
  }

  // Local Botkins signals only certify claims scoped to that observed task, run, turn, or request.
  if (hasSignal) {
    if (!signalFacts.some((sig) => signalSupportsCandidate(sig, finalCandidate))) {
      return { error: "missing_primary_evidence", rendered: null };
    }
    return { error: "", rendered: null };
  }

  // Without a directly observed local Botkins signal or verified primary live source,
  // alerts or record-specific assertions cannot be stated as fact from memory/chat/goal alone.
  const candidateTypes = inferCandidateRecordTypes(finalCandidate);
  const candidateIds = extractCandidateRecordIds(finalCandidate);
  const claimText = [title, why].filter((v) => typeof v === "string" && v.trim()).join("\n");
  const allText = [title, why, next, typeof offer === "string" ? offer : offer?.label]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");
  const { positive: assertedStatuses } = extractCandidateStatuses(allText);
  const assertedTimes = [...extractClockTimeTokens(allText), ...extractDateAndWeekdayTokens(claimText)];
  const assertedLocations = extractLocationTokens(allText);
  const assertedAmounts = extractAssertedAmounts(allText);
  const hasRecordAssertion =
    candidateIds.length > 0 ||
    (candidateTypes.length > 0 &&
      (assertedStatuses.length > 0 ||
        assertedTimes.length > 0 ||
        assertedLocations.length > 0 ||
        assertedAmounts.length > 0));
  if (method === "alert" || hasRecordAssertion || containsFactualClaim(finalCandidate)) {
    return { error: "missing_primary_evidence", rendered: null };
  }

  return { error: "", rendered: null };
}

/**
 * Enforces the primary-source verification gate against host-observed evidence for this run
 * and the final text that would be delivered.
 * Returns a controlled reason code from `VERIFICATION_REASON_CODES` when the candidate must be held, or "".
 */
export function verificationFailure(verification, options = {}) {
  return verifyCandidate(verification, options).error;
}

/**
 * Evaluates all proposals with full per-candidate trace metadata (validated opaque IDs and controlled
 * codes only, never evidence text) and enforces the primary-source verification gate alongside dedupe
 * and recipe filtering.
 */
export function evaluateSuggestions(proposals, evidence, learning, recent = [], options = {}) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const history = learning?.history ?? [];
  const catalog = new Map(skillCatalog(history).map((r) => [r.key, r]));
  const availablePrimaryDomains = options?.availablePrimaryDomains instanceof Set
    ? options.availablePrimaryDomains
    : Array.isArray(options?.availablePrimaryDomains)
      ? new Set(options.availablePrimaryDomains)
      : null;
  let winner = null;
  let winnerIndex = -1;
  const candidates = [];
  const counts = { verificationHeld: 0, deduped: 0, retired: 0, weak: 0, invalid: 0 };
  const unverifiedDomains = new Set();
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
    const isLead = verification?.status === "secondary_lead" || verification?.status === "gentle_check";
    let title = shortText(proposal.title, 120);
    let why = shortText(proposal.why, 600);
    let next = shortText(proposal.next, 300);
    // Unverified secondary leads never carry model-written action offers.
    let offer = isLead ? null : offerFrom(proposal.offer);
    if (!title || !why || !next || title.includes("\n")) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const candidateDomains = inferCandidateRecordTypes({ title, why, next, offer })
      .filter((d) => SOURCE_RECORD_TYPES.includes(d));
    const verified = verifyCandidate(verification, {
      method,
      facts,
      byId,
      title,
      why,
      next,
      offer,
      timeSensitive: proposal.timeSensitive === true,
      availablePrimaryDomains,
    });
    if (verified.error) {
      counts.verificationHeld++;
      if (!firstHoldReason) firstHoldReason = verified.error;
      for (const dom of candidateDomains) unverifiedDomains.add(dom);
      traceEntry.status = "held";
      traceEntry.filter = "verification";
      traceEntry.reason = verified.error;
      continue;
    }
    if (isLead) {
      for (const dom of candidateDomains) unverifiedDomains.add(dom);
    }
    // Host-render verified external primary-record facts or attributed secondary leads.
    if (verified.rendered) {
      title = verified.rendered.title;
      why = verified.rendered.why;
      next = verified.rendered.next;
      offer = null;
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
    const rationale = isLead ? "" : shortText(proposal.rationale, 400);
    const rawDeadline = isLead
      ? undefined
      : (typeof proposal.deadlineAt === "number"
          ? proposal.deadlineAt
          : (typeof proposal.deadlineAt === "string" && proposal.deadlineAt.trim() ? Date.parse(proposal.deadlineAt.trim()) : undefined));
    const deadlineAt = Number.isFinite(rawDeadline) && rawDeadline > 0 ? Math.trunc(rawDeadline) : undefined;
    winner = {
      candidateId,
      priority, text: [title, why, next].join("\n\n"), refs, offer,
      ...(verification && {
        verification: {
          status: isLead ? "secondary_lead" : verification.status,
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
          ...(verification.rechecked && { rechecked: true }),
        },
      }),
      ...(rationale && { rationale }),
      ...(deadlineAt !== undefined && { deadlineAt }),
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

  return {
    winner,
    candidates,
    filters,
    held,
    unverifiedDomains: SOURCE_RECORD_TYPES.filter((d) => unverifiedDomains.has(d)),
  };
}

/** Select at most one grounded suggestion. The model supplies the ideas, never the score,
 * votes or source types. Unknown evidence, weak candidates, unverified facts and repeats cannot reach delivery. */
export function selectSuggestion(proposals, evidence, learning, recent = [], options = {}) {
  return evaluateSuggestions(proposals, evidence, learning, recent, options).winner;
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

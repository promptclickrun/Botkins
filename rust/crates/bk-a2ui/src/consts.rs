//! The fixed tables of the card format: versions, limits, which components and icons exist, which
//! functions each catalog declares. Follows the top of `a2ui.mjs`.

use serde_json::{Value, json};

pub const A2UI_VERSION: &str = "1.0";
pub const A2UI_BOTKINS_CATALOG_VERSION: u32 = 3;
/// Most a plan document may hold, in bytes.
pub const PLAN_DOCUMENT_BYTES: usize = 128 * 1024;
pub const A2UI_BASIC_CATALOG_ID: &str = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
pub const A2UI_BOTKINS_CATALOG_ID: &str = "https://botkins.app/a2ui/catalog/v1.json";

/// What a card, a message and a call may hold.
pub struct Limits {
    pub max_messages_per_call: usize,
    pub max_surfaces_per_message: usize,
    pub max_surfaces_per_turn: usize,
    pub max_components: usize,
    pub max_component_id_length: usize,
    pub max_surface_id_length: usize,
    pub max_payload_bytes: usize,
    pub max_data_model_bytes: usize,
    pub max_data_model_depth: usize,
    pub max_string_length: usize,
    pub max_array_length: usize,
    pub max_action_context_bytes: usize,
    pub max_acted_records: usize,
    pub max_function_calls_per_surface: usize,
    pub max_inline_catalogs: usize,
    pub max_inline_catalog_bytes: usize,
    pub default_function_timeout_ms: u64,
    pub max_function_timeout_ms: u64,
}

pub const A2UI_LIMITS: Limits = Limits {
    max_messages_per_call: 32,
    max_surfaces_per_message: 4,
    max_surfaces_per_turn: 4,
    max_components: 150,
    max_component_id_length: 128,
    max_surface_id_length: 128,
    max_payload_bytes: 96 * 1024,
    max_data_model_bytes: 48 * 1024,
    max_data_model_depth: 12,
    max_string_length: 8000,
    max_array_length: 100,
    max_action_context_bytes: 16 * 1024,
    max_acted_records: 64,
    max_function_calls_per_surface: 64,
    max_inline_catalogs: 8,
    max_inline_catalog_bytes: 32 * 1024,
    default_function_timeout_ms: 15_000,
    max_function_timeout_ms: 60_000,
};

impl Limits {
    /// The limits as the JavaScript object holds them (field names and order included).
    pub fn to_value(&self) -> Value {
        json!({
            "maxMessagesPerCall": self.max_messages_per_call,
            "maxSurfacesPerMessage": self.max_surfaces_per_message,
            "maxSurfacesPerTurn": self.max_surfaces_per_turn,
            "maxComponents": self.max_components,
            "maxComponentIdLength": self.max_component_id_length,
            "maxSurfaceIdLength": self.max_surface_id_length,
            "maxPayloadBytes": self.max_payload_bytes,
            "maxDataModelBytes": self.max_data_model_bytes,
            "maxDataModelDepth": self.max_data_model_depth,
            "maxStringLength": self.max_string_length,
            "maxArrayLength": self.max_array_length,
            "maxActionContextBytes": self.max_action_context_bytes,
            "maxActedRecords": self.max_acted_records,
            "maxFunctionCallsPerSurface": self.max_function_calls_per_surface,
            "maxInlineCatalogs": self.max_inline_catalogs,
            "maxInlineCatalogBytes": self.max_inline_catalog_bytes,
            "defaultFunctionTimeoutMs": self.default_function_timeout_ms,
            "maxFunctionTimeoutMs": self.max_function_timeout_ms,
        })
    }
}

/// The components of the Basic catalog, in the order the catalog lists them.
pub const A2UI_BASIC_COMPONENTS: &[&str] = &[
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
];

/// The components of the Botkins catalog, in the order the catalog lists them.
pub const A2UI_BOTKINS_COMPONENTS: &[&str] = &[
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
];

pub const A2UI_TEXT_VARIANTS: &[&str] = &["caption", "body", "h1", "h2", "h3", "h4", "h5", "eyebrow", "meta", "tabular"];
pub const A2UI_BANNER_TONES: &[&str] = &["dawn", "day", "dusk", "night", "clear", "cloudy", "rain", "lavender", "sage", "peach", "slate"];
pub const A2UI_BANNER_SEGMENT_TONES: &[&str] = &["work", "accent", "warning", "negative", "muted"];
pub const A2UI_COLLAPSIBLE_VARIANTS: &[&str] = &["subtle", "row", "card"];
pub const A2UI_HERO_VARIANTS: &[&str] =
    &["calendar", "weather", "alert", "receipt", "bill", "pr-checks", "home-scene", "habit-rings", "bot-team", "metric-hero"];
pub const A2UI_HERO_TONES: &[&str] = &["lavender", "sage", "peach", "blue", "neutral"];

/// The tones a badge, a button or a confirmation may have.
pub const TONE_VALUES: &[&str] = &["neutral", "positive", "warning", "negative", "accent"];

const CARD_DECK_RESOLVED_STATUSES: &[&str] = &["done", "completed", "confirmed", "approved", "resolved", "skipped", "dismissed"];

/// Whether a card-deck step's status means the step is finished.
pub fn is_card_deck_step_resolved(status: &Value) -> bool {
    status.as_str().is_some_and(|status| CARD_DECK_RESOLVED_STATUSES.contains(&bk_base::js::trim(status).to_lowercase().as_str()))
}

/// The next step that isn't finished, going round from after `from_index`; -1 when all are.
pub fn find_next_pending_card_deck_index(statuses: &[Value], from_index: f64) -> i64 {
    if statuses.is_empty() {
        return -1;
    }
    let count = statuses.len() as i64;
    let start = if from_index.is_nan() { 0.0 } else { from_index.trunc() }.clamp(0.0, (count - 1) as f64) as i64;
    for offset in 1..=count {
        let index = (start + offset) % count;
        if !is_card_deck_step_resolved(&statuses[index as usize]) {
            return index;
        }
    }
    -1
}

pub const A2UI_BASIC_ICONS: &[&str] = &[
    "accountCircle",
    "add",
    "arrowBack",
    "arrowForward",
    "attachFile",
    "calendarToday",
    "call",
    "camera",
    "check",
    "close",
    "delete",
    "download",
    "edit",
    "event",
    "error",
    "fastForward",
    "favorite",
    "favoriteOff",
    "folder",
    "help",
    "home",
    "info",
    "locationOn",
    "lock",
    "lockOpen",
    "mail",
    "menu",
    "moreVert",
    "moreHoriz",
    "notificationsOff",
    "notifications",
    "pause",
    "payment",
    "person",
    "phone",
    "photo",
    "play",
    "print",
    "refresh",
    "rewind",
    "search",
    "send",
    "settings",
    "share",
    "shoppingCart",
    "skipNext",
    "skipPrevious",
    "star",
    "starHalf",
    "starOff",
    "stop",
    "upload",
    "visibility",
    "visibilityOff",
    "volumeDown",
    "volumeMute",
    "volumeOff",
    "volumeUp",
    "warning",
];

/// What a catalog says about one of its functions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FunctionDef {
    pub name: &'static str,
    pub return_type: &'static str,
    pub allowed_callers: &'static str,
    pub requires_user_activation: bool,
    /// Present (as `true`) in the catalog only for functions with an effect outside the card.
    pub side_effecting: bool,
}

impl FunctionDef {
    /// The definition as the JavaScript object holds it.
    pub fn to_value(&self) -> Value {
        let mut def =
            json!({ "returnType": self.return_type, "allowedCallers": self.allowed_callers, "requiresUserActivation": self.requires_user_activation });
        if self.side_effecting {
            def["sideEffecting"] = Value::Bool(true);
        }
        def
    }
}

const fn function(
    name: &'static str,
    return_type: &'static str,
    allowed_callers: &'static str,
    requires_user_activation: bool,
    side_effecting: bool,
) -> FunctionDef {
    FunctionDef { name, return_type, allowed_callers, requires_user_activation, side_effecting }
}

const BOTH: &str = "rendererOrAgent";

pub const A2UI_BASIC_FUNCTION_DEFS: &[FunctionDef] = &[
    function("required", "validationResult", BOTH, false, false),
    function("regex", "validationResult", BOTH, false, false),
    function("length", "validationResult", BOTH, false, false),
    function("numeric", "validationResult", BOTH, false, false),
    function("email", "validationResult", BOTH, false, false),
    function("formatString", "string", BOTH, false, false),
    function("formatNumber", "string", BOTH, false, false),
    function("formatCurrency", "string", BOTH, false, false),
    function("formatDate", "string", BOTH, false, false),
    function("pluralize", "string", BOTH, false, false),
    function("openUrl", "void", BOTH, true, true),
    function("and", "boolean", BOTH, false, false),
    function("or", "boolean", BOTH, false, false),
    function("not", "boolean", BOTH, false, false),
    function("@index", "number", "rendererOnly", false, false),
];

pub const A2UI_BOTKINS_FUNCTION_DEFS: &[FunctionDef] = &[
    function("copyToClipboard", "boolean", "rendererOnly", true, true),
    function("openSpace", "void", "rendererOnly", true, true),
    function("getThemeMode", "string", BOTH, false, false),
    function("computeSummary", "object", BOTH, false, false),
];

pub const A2UI_SUPPORTED_CATALOG_IDS: &[&str] = &[A2UI_BASIC_CATALOG_ID, A2UI_BOTKINS_CATALOG_ID];

/// Names of the functions the Basic catalog declares.
pub fn basic_functions() -> Vec<&'static str> {
    A2UI_BASIC_FUNCTION_DEFS.iter().map(|def| def.name).collect()
}

/// Names of the functions the Botkins catalog declares.
pub fn botkins_functions() -> Vec<&'static str> {
    A2UI_BOTKINS_FUNCTION_DEFS.iter().map(|def| def.name).collect()
}

/// The renderer capabilities every agent and every Link peer is told: the catalogs this host
/// understands, the Botkins catalog version, and any inline catalogs.
pub fn renderer_capabilities(extra_catalog_ids: &[Value], inline_catalogs: &[Value]) -> Value {
    let mut ids: Vec<Value> = A2UI_SUPPORTED_CATALOG_IDS.iter().map(|id| Value::String((*id).to_owned())).collect();
    for extra in extra_catalog_ids {
        if extra.as_str().is_some_and(|id| !bk_base::js::trim(id).is_empty()) && !ids.contains(extra) {
            ids.push(extra.clone());
        }
    }
    let mut body = crate::util::Map::new();
    body.insert("supportedCatalogIds".into(), Value::Array(ids));
    body.insert("catalogVersion".into(), Value::from(A2UI_BOTKINS_CATALOG_VERSION));
    if !inline_catalogs.is_empty() {
        body.insert("inlineCatalogs".into(), Value::Array(inline_catalogs.to_vec()));
    }
    let mut out = crate::util::Map::new();
    out.insert(A2UI_VERSION.into(), Value::Object(body));
    Value::Object(out)
}

/// The names the renderer may call to act on its own, as a card's built-in actions.
pub const BUILTIN_ACTION_NAMES: &[&str] = &["dispatch", "dismiss"];

/// What a function may return.
pub const RETURN_TYPES: &[&str] = &["string", "number", "boolean", "array", "object", "validationResult", "any", "void"];
/// Who may call a function.
pub const ALLOWED_CALLERS: &[&str] = &["rendererOnly", "agentOnly", "rendererOrAgent"];

/// Key names that would let a card change an object's prototype.
pub const FORBIDDEN_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

/// Names every JavaScript object has from its prototype: a lookup by one of these never finds
/// nothing.
pub const OBJECT_PROTOTYPE_NAMES: &[&str] = &[
    "constructor",
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

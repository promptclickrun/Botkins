//! What the accessibility driver answers, made safe to read: the controls of a window with their tokens, the apps that can be worked
//! on, and what must never be shown (the value of a secure field, a picture where only text was asked for).
//!
//! Follows the top of computer-use.mjs (everything before `CuaDriverClient`).

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use base64::{Engine as _, alphabet, engine::GeneralPurpose, engine::GeneralPurposeConfig};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use regex::Regex;

/// JavaScript's `\s`.
const S: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
/// JavaScript's `.`: anything but a line end.
const DOT: &str = r"[^\n\r\x{2028}\x{2029}]";

/// What `list_apps` shows by default.
pub const DEFAULT_APPS_LIMIT: i64 = 50;
/// The most apps one call may ask for.
pub const MAX_APPS_LIMIT: i64 = 500;

/// Whether the app took a value that was set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Taken {
    Yes,
    /// The value was sent, and nothing shows that the app took it.
    Unproven,
    No,
}

/// What the driver says of a value it set. A Mac's says it in `committed` where it can tell. Every other driver, and a Mac's for a
/// password field of an app's own, whose text can't be read back, says in `effect` whether the value was seen in the field.
pub fn taken(data: &Value) -> Taken {
    match (data.text("committed"), data.text("effect")) {
        (Some("committed"), _) | (None, None | Some("confirmed")) => Taken::Yes,
        (Some("not_committed"), _) => Taken::No,
        _ => Taken::Unproven,
    }
}

/// A control of a window, as the driver names it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Node {
    /// The handle a tool call names it by. It rotates with every snapshot.
    pub token: String,
    /// Its place in the snapshot.
    pub index: Option<f64>,
    pub secure: bool,
    pub focused: bool,
    pub value: Option<String>,
    pub checked: Option<bool>,
    pub enabled: Option<bool>,
    pub selected: Option<bool>,
    pub role: Option<String>,
    pub title: Option<String>,
    /// The name the app itself has for it, which no language or value changes.
    pub id: Option<String>,
}

impl Node {
    /// A control from JSON in the shape of `parseTreeMarkdown`'s and `collectNodes`' nodes.
    pub fn from_value(value: &Value) -> Self {
        let text = |key: &str| value.text(key).map(str::to_owned);
        Self {
            token: value.text("token").unwrap_or_default().to_owned(),
            index: value.at("index").as_f64(),
            secure: value.truthy("secure"),
            focused: value.truthy("focused"),
            value: text("value"),
            checked: value.flag("checked"),
            enabled: value.flag("enabled"),
            selected: value.flag("selected"),
            role: text("role"),
            title: text("title"),
            id: text("id"),
        }
    }

    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("token".into(), self.token.clone().into());
        if let Some(index) = self.index {
            out.insert("index".into(), bk_base::json::number(index));
        }
        out.insert("secure".into(), self.secure.into());
        out.insert("focused".into(), self.focused.into());
        for (key, value) in [("value", &self.value), ("role", &self.role), ("title", &self.title), ("id", &self.id)] {
            if let Some(value) = value {
                out.insert(key.into(), value.clone().into());
            }
        }
        for (key, value) in [("checked", self.checked), ("enabled", self.enabled), ("selected", self.selected)] {
            if let Some(value) = value {
                out.insert(key.into(), value.into());
            }
        }
        Value::Object(out)
    }
}

/// Whether the app has a window to show.
pub fn has_visible_window(app: &Value) -> bool {
    if !app.is_object() && !app.is_array() {
        return false;
    }
    if let Some(windows) = app.at("windows").as_array() {
        return windows
            .iter()
            .any(|window| (window.is_object() || window.is_array()) && !window.no("visible") && !window.no("is_visible") && !window.yes("hidden"));
    }
    for key in ["window_count", "windowCount"] {
        if let Some(count) = app.at(key).as_f64() {
            return count > 0.0;
        }
    }
    !(app.no("running") || app.yes("background"))
}

/// Whether the driver said which windows the apps have, as earlier ones did with the apps.
pub fn tells_windows(data: &Value) -> bool {
    let apps = data.at("apps").as_array().or_else(|| data.as_array());
    apps.into_iter().flatten().any(|app| app.at("windows").is_array() || app.has("window_count") || app.has("windowCount"))
}

/// The windows a person would call an app's own, of those the driver lists, the front one first: ordinary ones and
/// panels over them, not a menu, a tooltip or the mark that something records the screen.
fn own_windows(listed: &Value, pid: i64) -> Vec<&Value> {
    let own = |window: &&Value| {
        window.whole("pid") == Some(pid)
            && window.whole("layer").is_none_or(|layer| layer == 0 || layer == 8)
            && window.text("kind") != Some("window_sharing_indicator")
    };
    let mut windows: Vec<&Value> = listed.list("windows").iter().filter(own).collect();
    windows
        .sort_by_key(|window| std::cmp::Reverse((!window.no("is_on_screen"), window.whole("z_index").unwrap_or(i64::MIN), window.filled("title").is_some())));
    windows
}

/// Gives each app the windows that the driver lists apart from the apps (`list_windows`).
pub fn with_windows(data: &mut Value, listed: &Value) {
    let apps = match data {
        Value::Array(apps) => Some(apps),
        data => data.get_mut("apps").and_then(Value::as_array_mut),
    };
    for app in apps.into_iter().flatten().filter(|app| app.is_object()) {
        let pid = app.whole("pid").filter(|pid| *pid > 0);
        let windows = pid.map(|pid| own_windows(listed, pid)).unwrap_or_default();
        let windows: Vec<Value> = windows
            .into_iter()
            .map(|window| json!({"window_id": window.at("window_id"), "title": window.at("title"), "visible": !window.no("is_on_screen")}))
            .collect();
        app.put("windows", windows);
    }
}

/// The window of an app that is meant when none is named: the front one.
pub fn front_window(listed: &Value, pid: i64) -> Option<Value> {
    own_windows(listed, pid).first().map(|window| window.at("window_id").clone()).filter(|id| !id.is_null())
}

fn matches_app_query(app: &Value, query: &str) -> bool {
    if !app.is_object() && !app.is_array() {
        return false;
    }
    let has = |value: &Value| value.as_str().is_some_and(|text| text.to_lowercase().contains(query));
    if ["name", "bundle_id", "window_title", "title"].iter().any(|key| has(app.at(key))) {
        return true;
    }
    for window in app.list("windows") {
        if has(window) {
            return true;
        }
        if (window.is_object() || window.is_array()) && ["title", "name", "app_name"].iter().any(|key| has(window.at(key))) {
            return true;
        }
    }
    false
}

/// What `computer_apps` was asked for: `{ include_background, query?, limit }`.
pub fn normalize_apps_args(args: Option<&Value>) -> Result<Value> {
    let empty = json!({});
    let args = args.unwrap_or(&empty);
    if !args.is_object() {
        return Err(Error::new("computer_apps arguments must be an object."));
    }
    if args.has("include_background") && !args.at("include_background").is_boolean() {
        return Err(Error::new("include_background must be a boolean."));
    }
    let include_background = args.yes("include_background");
    let mut query = None;
    if !args.at("query").is_null() && args.has("query") {
        let Some(text) = args.text("query") else { return Err(Error::new("query must be a string.")) };
        let trimmed = js::trim(text);
        if !trimmed.is_empty() {
            query = Some(trimmed.to_owned());
        }
    }
    let mut limit = DEFAULT_APPS_LIMIT;
    if args.has("limit") && !args.at("limit").is_null() {
        match args.whole("limit") {
            Some(value) if (1..=MAX_APPS_LIMIT).contains(&value) => limit = value,
            _ => return Err(Error::new(format!("limit must be an integer between 1 and {MAX_APPS_LIMIT}."))),
        }
    }
    let mut out = Map::new();
    out.insert("include_background".into(), include_background.into());
    if let Some(query) = query {
        out.insert("query".into(), query.into());
    }
    out.insert("limit".into(), limit.into());
    Ok(Value::Object(out))
}

/// Compares as JavaScript compares strings: by UTF-16 units.
fn units(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn pid_of(app: &Value) -> f64 {
    let pid = js::to_number(app.at("pid"));
    if pid.is_nan() { 0.0 } else { pid }
}

/// The apps worth showing, the active one first: `{ apps, totalCount, omittedBackground, driver_pid? }`.
pub fn filter_computer_apps(data: &Value, args: Option<&Value>) -> Result<Value> {
    let normalized = normalize_apps_args(args)?;
    let include_background = normalized.yes("include_background");
    let query = normalized.text("query");
    let limit = normalized.whole("limit").unwrap_or(DEFAULT_APPS_LIMIT) as usize;
    let raw: &[Value] = match (data.at("apps").as_array(), data.as_array()) {
        (Some(apps), _) => apps,
        (None, Some(apps)) => apps,
        _ => &[],
    };
    let visible: Vec<&Value> = raw.iter().filter(|app| has_visible_window(app)).collect();
    let omitted = if include_background { 0 } else { raw.len() - visible.len() };
    let mut candidates: Vec<&Value> = if include_background { raw.iter().collect() } else { visible };
    if let Some(query) = query {
        let query = query.to_lowercase();
        candidates.retain(|app| matches_app_query(app, &query));
    }
    candidates.sort_by(|a, b| {
        let active = |app: &Value| json::truthy(app.at("active"));
        let by_active = (active(b) as i8).cmp(&(active(a) as i8));
        if by_active.is_ne() {
            return by_active;
        }
        let by_window = (has_visible_window(b) as i8).cmp(&(has_visible_window(a) as i8));
        if by_window.is_ne() {
            return by_window;
        }
        let name = |app: &Value| if app.has("name") && !app.at("name").is_null() { js::string(app.at("name")) } else { String::new() }.to_lowercase();
        let by_name = units(&name(a), &name(b));
        if by_name.is_ne() {
            return by_name;
        }
        (pid_of(a) - pid_of(b)).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    let total = candidates.len();
    let mut out = Map::new();
    out.insert("apps".into(), Value::Array(candidates.into_iter().take(limit).cloned().collect()));
    out.insert("totalCount".into(), total.into());
    out.insert("omittedBackground".into(), omitted.into());
    if data.is_object() && data.has("driver_pid") {
        out.insert("driver_pid".into(), data.at("driver_pid").clone());
    }
    Ok(Value::Object(out))
}

/// Text for a person to read, with its control characters written out and cut to `max` units.
pub fn format_visible_text(text: &Value, max: usize) -> String {
    let Some(text) = text.as_str() else { return String::new() };
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\0' => escaped.push_str("\\0"),
            ch if (ch as u32) < 0x20 || ch as u32 == 0x7f => escaped.push_str(&format!("\\x{:02x}", ch as u32)),
            ch => escaped.push(ch),
        }
    }
    if js::len(&escaped) <= max { escaped } else { format!("{}… ({} chars)", js::head(&escaped, max), js::len(text)) }
}

/// The text of a control as a person is shown it: see [`format_visible_text`].
pub fn visible(text: &str, max: usize) -> String {
    format_visible_text(&Value::String(text.to_owned()), max)
}

fn lower(text: &str) -> String {
    text.to_ascii_lowercase()
}

fn secure_role(text: &str) -> bool {
    let text = lower(text);
    text.contains("secure") || text.contains("password") || text.contains("secret")
}

/// Whether the driver says this is a secure field (a password, a secret).
pub fn is_secure_node(node: &Value) -> bool {
    if !node.is_object() && !node.is_array() {
        return false;
    }
    if ["secure", "is_secure", "isSecure", "password", "is_password", "isPassword"].iter().any(|key| node.yes(key)) {
        return true;
    }
    ["role", "subrole", "control_type", "type", "ax_role", "ax_subrole"].iter().any(|key| node.text(key).is_some_and(secure_role))
}

static SNAPSHOT_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([sS][0-9a-fA-F]{8,}):([0-9]+)$").expect("a fixed pattern"));

/// A token of the form `s<snapshot>:<index>`: the snapshot and the index.
pub fn snapshot_token(token: &str) -> Option<(String, String)> {
    SNAPSHOT_TOKEN.captures(token).map(|found| (found[1].to_owned(), found[2].to_owned()))
}

/// What the driver is given as a window id: a number when it is made of digits, else the text.
pub fn driver_window_id(id: Option<&Value>) -> Option<Value> {
    let id = id.filter(|id| !id.is_null())?;
    let text = js::string(id);
    let text = js::trim(&text);
    if text.is_empty() {
        return None;
    }
    if text.bytes().all(|byte| byte.is_ascii_digit()) { Some(bk_base::json::number(js::parse_number(text))) } else { Some(Value::String(text.to_owned())) }
}

/// A role as it is compared: trimmed, lower case, one space between words.
pub fn normalize_role(role: Option<&str>) -> String {
    role.map(|role| js::one_line(role).to_lowercase()).unwrap_or_default()
}

static TREE_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^[{S}]*(?:-[{S}]*)?\[([0-9]+)\][{S}]+({DOT}+)$")).expect("a fixed pattern"));
static QUOTED_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r#"(?-u:\b)value[{S}]*=[{S}]*("(?:[^"\\]|\\{DOT})*")"#)).expect("a fixed pattern"));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r#""(?:[^"\\]|\\{DOT})*""#)).expect("a fixed pattern"));
static NOT_FOCUSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?-u:\b)(?:focused|is_focused|has_keyboard_focus)[{S}]*=[{S}]*false(?-u:\b)|(?-u:\b)not_focused")).expect("a fixed pattern")
});
static FOCUSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?-u:\b)focused(?-u:\b)|(?-u:\b)(?:is_focused|has_keyboard_focus)[{S}]*=[{S}]*true(?-u:\b)")).expect("a fixed pattern")
});
static SECURE_FLAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)(?:secure|is_?secure|password|is_?password)(?-u:\b)").expect("a fixed pattern"));
static FALSE_AFTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^[{S}]*=[{S}]*false")).expect("a fixed pattern"));

static FLAGS: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    ["checked", "enabled", "selected"].map(|name| Regex::new(&format!(r"(?-u:\b){name}[{S}]*=[{S}]*(true|false)(?-u:\b)")).expect("a fixed pattern"))
});

/// `checked = true` and its kind in a node's attributes, in lower case.
fn flag(attrs: &str, which: usize) -> Option<bool> {
    let found = FLAGS[which].captures(attrs)?;
    Some(&found[1] == "true")
}

/// What is written in parentheses right after a role: the control's label, or `None` for what earlier drivers have there,
/// such as `(value="5", focused)`.
fn label_of(meta: &str) -> Option<&str> {
    static FLAGS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)^(?:\s*(?:not_|is_|has_)?(?:focused|keyboard_focus|secure|password|enabled|disabled|checked|selected)\s*(?:=\s*(?:true|false))?\s*[,;]?)+$",
        )
        .expect("a fixed pattern")
    });
    let inside = meta.strip_prefix('(')?;
    let end = inside.find(") [").or_else(|| inside.strip_suffix(')').filter(|inside| !inside.contains('=')).map(str::len))?;
    let label = &inside[..end];
    (!js::trim(label).is_empty() && !FLAGS.is_match(label)).then_some(label)
}

/// The app's own name for a control, without a value that is written behind it (`id=Input;value:5`).
fn id_of(attrs: &str) -> Option<String> {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\[ ]id=([^;\]]*?)(?:;| [a-z_]+=|\]|$)").expect("a fixed pattern"));
    ID.captures(attrs).map(|found| js::trim(&found[1]).to_owned()).filter(|id| !id.is_empty())
}

/// The controls of a window written as an indented list (`[3] button "Save" focused`), with tokens made from the snapshot's id.
pub fn parse_tree_markdown(markdown: &Value, snapshot_id: &Value) -> Vec<Node> {
    let (Some(markdown), Some(snapshot)) = (markdown.as_str().filter(|text| !text.is_empty()), snapshot_id.as_str()) else { return Vec::new() };
    let prefix = js::trim(snapshot);
    if prefix.is_empty() {
        return Vec::new();
    }
    let mut nodes = Vec::new();
    for raw in markdown.replace("\r\n", "\n").split('\n') {
        let Some(line) = TREE_LINE.captures(raw) else { continue };
        let index = js::parse_number(&line[1]);
        let rest = js::trim(&line[2]);
        if rest.is_empty() {
            continue;
        }
        let role;
        let (mut title, mut labelled) = (None, false);
        let attrs;
        let quote = rest.find('"');
        let meta = [rest.find('['), rest.find('(')].into_iter().flatten().min();
        match (quote, meta) {
            (Some(quote), meta) if meta.is_none_or(|meta| quote < meta) => {
                role = js::trim(&rest[..quote]).to_owned();
                let mut unescaped = String::new();
                let mut chars = rest[quote + 1..].char_indices();
                let mut end = rest.len();
                while let Some((at, ch)) = chars.next() {
                    if ch == '\\' {
                        if let Some((_, next)) = chars.next() {
                            unescaped.push(next);
                            continue;
                        }
                        unescaped.push(ch);
                        continue;
                    }
                    if ch == '"' {
                        end = quote + 1 + at;
                        break;
                    }
                    unescaped.push(ch);
                }
                title = Some(unescaped);
                attrs = js::trim(rest.get(end + 1..).unwrap_or_default()).to_owned();
            }
            (_, Some(meta)) => {
                role = js::trim(&rest[..meta]).to_owned();
                attrs = js::trim(&rest[meta..]).to_owned();
                title = label_of(&attrs).map(str::to_owned);
                labelled = title.is_some();
            }
            _ => {
                role = rest.to_owned();
                attrs = String::new();
            }
        }
        // Quoted field contents are data, never state flags.
        let quoted = QUOTED_VALUE.captures(&attrs).map(|found| found[1].to_owned());
        let attrs = QUOTED.replace_all(&attrs, "").into_owned();
        let id = id_of(&attrs);
        let low = lower(&attrs);
        // A label is no flag. (One that speaks of a password still makes the field secure.)
        let label = if labelled { low.find(") [").map_or(low.len(), |end| end + 1) } else { 0 };
        let focused = !NOT_FOCUSED.is_match(&low[label..]) && FOCUSED.is_match(&low[label..]);
        let attr_secure = !attrs.is_empty() && SECURE_FLAG.find_iter(&low).any(|found| !FALSE_AFTER.is_match(&low[found.end()..]));
        let secure = attr_secure || secure_role(&role);
        let value = if secure { None } else { quoted.and_then(|text| serde_json::from_str::<String>(&text).ok()) };
        nodes.push(Node {
            token: format!("{prefix}:{}", js::number(index)),
            index: Some(index),
            secure,
            focused,
            value,
            checked: flag(&low[label..], 0),
            enabled: flag(&low[label..], 1),
            selected: flag(&low[label..], 2),
            role: (!role.is_empty()).then_some(role),
            title,
            id,
        });
    }
    nodes
}

/// Where each password field of a window is in its picture, as `[left, top, width, height]`, or `None` for one whose place isn't
/// said. Only a read with a picture places them, at the end of their row: `@(centre x,centre y) WIDTHxHEIGHT`.
pub fn secure_frames(data: &Value) -> Vec<Option<[f64; 4]>> {
    static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r" @\((-?\d+),(-?\d+)\) (\d+)x(\d+)\s*$").expect("a fixed pattern"));
    let mut places: HashMap<String, [f64; 4]> = HashMap::new();
    let snapshot = data.at("snapshot_id");
    for line in data.text("tree_markdown").unwrap_or_default().split('\n') {
        let Some(node) = parse_tree_markdown(&Value::String(line.to_owned()), snapshot).into_iter().next().filter(|node| node.secure) else { continue };
        let Some(found) = PLACE.captures(line) else { continue };
        let number = |at: usize| js::parse_number(&found[at]);
        let (width, height) = (number(3), number(4));
        // The driver halves in whole pixels: a pixel more on each side covers what that dropped.
        places.insert(node.token, [number(1) - (width / 2.0).floor() - 1.0, number(2) - (height / 2.0).floor() - 1.0, width + 2.0, height + 2.0]);
    }
    collect_nodes(data).into_iter().filter(|node| node.secure).map(|node| places.get(&node.token).copied()).collect()
}

/// A password field of a Mac's window.
#[derive(Clone, Debug, PartialEq)]
pub struct SecretField {
    /// Its number in the tree.
    pub index: i64,
    /// What the app calls it, never what it holds.
    pub name: Option<String>,
    /// Whether it is in a web page, which isn't told of a value that is set through accessibility.
    pub web: bool,
    /// The address of the page it is in, without what follows a `?` or a `#`.
    pub page: Option<String>,
    /// How many characters it shows. None when that is its hint: an empty field of a web page gives its placeholder as its value.
    pub shown: usize,
}

/// The address of the page that a row of a window is in: that of the web area nearest above it.
fn page_of(rows: &HashMap<i64, &Value>, row: &Value) -> Option<String> {
    let mut at = row.whole("parent_index");
    for _ in 0..rows.len() {
        let above = rows.get(&at?)?;
        if above.text("role") == Some("AXWebArea") {
            return above.text("url").map(|url| url.split(['?', '#']).next().unwrap_or_default().to_owned());
        }
        at = above.whole("parent_index");
    }
    None
}

/// The password fields of a window that a Mac's driver has read as text and as rows (`tree_format: "both"`). Only the rows say which
/// fields those are, by their subrole: the text calls each one a text field, like any other. So they are written into the text, by the
/// name AppKit has for them, and the rows are dropped: they say again what the text says, and what a field holds. A page can write what
/// looks like a line of its own into the text, so only what is returned here says that a field is one for passwords. `None` for an answer
/// without a text: there the rows are all there is.
pub fn take_secret_fields(data: &mut Value) -> Option<Vec<SecretField>> {
    static ROW: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\s*-\s*\[([0-9]+)\] )").expect("a fixed pattern"));
    let markdown = data.text("tree_markdown")?.to_owned();
    let said = |row: &Value, key: &str| row.text(key).map(js::one_line).filter(|text| !text.is_empty());
    let mut fields = Vec::new();
    let mut lines: HashMap<String, String> = HashMap::new();
    let rows: HashMap<i64, &Value> = data.list("elements").iter().filter_map(|row| Some((row.whole("element_index")?, row))).collect();
    for row in data.list("elements").iter().filter(|row| is_secure_node(row)) {
        let Some(index) = row.whole("element_index") else { continue };
        let name = ["title", "description", "placeholder"].iter().find_map(|key| said(row, key));
        let mut line = "AXSecureTextField".to_owned();
        if let Some(name) = &name {
            line.push_str(&format!(" \"{}\"", name.replace('\\', "\\\\").replace('"', "\\\"")));
        }
        let id = said(row, "automation_id").map(|id| format!("id={id}"));
        let attrs: Vec<String> = id.into_iter().chain(row.no("enabled").then(|| "enabled=false".to_owned())).collect();
        if !attrs.is_empty() {
            line.push_str(&format!(" [{}]", attrs.join(" ")));
        }
        lines.insert(index.to_string(), line);
        let value = said(row, "value");
        let shown = if value == said(row, "placeholder") { 0 } else { value.as_ref().map_or(0, |value| value.chars().count()) };
        fields.push(SecretField { index, name, web: row.yes("in_web_content"), page: page_of(&rows, row), shown });
    }
    let told = |line: &str| {
        let found = ROW.captures(line)?;
        lines.get(&found[2]).map(|field| format!("{}{field}", &found[1]))
    };
    let markdown: Vec<String> = markdown.split('\n').map(|line| told(line).unwrap_or_else(|| line.to_owned())).collect();
    if let Some(out) = data.as_object_mut() {
        out.insert("tree_markdown".into(), markdown.join("\n").into());
        out.shift_remove("elements");
        out.shift_remove("observations");
        if out.contains_key("tree_format") {
            out.insert("tree_format".into(), "markdown".into());
        }
    }
    Some(fields)
}

/// Says in the tree that a bot is shown which password field is which, as the app calls them.
pub fn name_secret_fields(data: &mut Value, fields: &[SecretField]) {
    let Some(markdown) = data.text("tree_markdown") else { return };
    let named = |line: &str| {
        let field = fields.iter().find(|field| line == format!("[{}] secure field", field.index))?;
        field.name.as_deref().map(|name| format!("{line} {}", js::stringify(&visible(name, 120).into())))
    };
    let lines: Vec<String> = markdown.split('\n').map(|line| named(line).unwrap_or_else(|| line.to_owned())).collect();
    data.put("tree_markdown", lines.join("\n"));
}

/// Every control in what the driver answered, once each, in the order they are found.
pub fn collect_nodes(value: &Value) -> Vec<Node> {
    let mut out = Vec::new();
    collect(value, &mut out, 0, &mut HashSet::new());
    out
}

fn first_present<'a>(value: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter().map(|key| value.at(key)).find(|found| !found.is_null()).unwrap_or(&Value::Null)
}

fn collect(value: &Value, out: &mut Vec<Node>, depth: usize, seen: &mut HashSet<String>) {
    if !(value.is_object() || value.is_array()) || depth > 24 {
        return;
    }
    if let Some(items) = value.as_array() {
        for item in items {
            collect(item, out, depth + 1, seen);
        }
        return;
    }
    let token = first_present(value, &["element_token", "token"]);
    if let Some(token) = token.as_str().filter(|token| !token.is_empty() && !seen.contains(*token)) {
        seen.insert(token.to_owned());
        let snap = snapshot_token(token);
        let secure = is_secure_node(value);
        let flag = |found: &Value| found.as_bool();
        let index = match value.at("element_index") {
            number if js::integer(number).is_some() => number.as_f64(),
            _ => snap.as_ref().map(|(_, index)| js::parse_number(index)),
        };
        let enabled = flag(first_present(value, &["enabled", "is_enabled"])).or_else(|| value.flag("disabled").map(|disabled| !disabled));
        out.push(Node {
            token: token.to_owned(),
            index,
            secure,
            value: if secure { None } else { value.text("value").map(str::to_owned) },
            checked: flag(first_present(value, &["checked", "is_checked"])),
            selected: flag(first_present(value, &["selected", "is_selected"])),
            enabled,
            focused: ["focused", "is_focused", "isFocused", "has_keyboard_focus", "hasKeyboardFocus"].iter().any(|key| value.yes(key)),
            role: value.text("role").or_else(|| value.text("subrole")).map(str::to_owned),
            title: value.text("title").or_else(|| value.text("label")).map(str::to_owned),
            id: value.text("id").map(str::to_owned),
        });
    }
    for key in ["children", "elements", "nodes", "tree", "root", "window", "windows"] {
        if value.has(key) {
            collect(value.at(key), out, depth + 1, seen);
        }
    }
    if value.text("tree_markdown").is_some() && value.text("snapshot_id").is_some() {
        for node in parse_tree_markdown(value.at("tree_markdown"), value.at("snapshot_id")) {
            if seen.insert(node.token.clone()) {
                out.push(node);
            }
        }
    }
}

/// A picture the driver sent.
#[derive(Clone, Debug, PartialEq)]
pub struct Image {
    /// Base64.
    pub data: String,
    pub mime_type: String,
    pub width: Value,
    pub height: Value,
}

/// What a tool call of the driver answered: its data and a picture, when it sent one.
#[derive(Clone, Debug, PartialEq)]
pub struct Reply {
    pub data: Value,
    pub image: Option<Image>,
}

/// An MCP result as data and picture, or the driver's own words when it says it failed.
pub fn parse_mcp_result(result: &Value) -> Result<Reply> {
    if !result.is_object() && !result.is_array() {
        return Ok(Reply { data: if result.is_null() { Value::Null } else { result.clone() }, image: None });
    }
    let mut data = None;
    let mut image = None;
    let structured = result.at("structuredContent");
    if structured.is_object() || structured.is_array() {
        data = Some(structured.clone());
    }
    let mut texts: Vec<&str> = Vec::new();
    for block in result.list("content") {
        if !block.is_object() {
            continue;
        }
        if block.text("type") == Some("text") && block.text("text").is_some() {
            texts.push(block.text("text").unwrap_or_default());
        } else if block.text("type") == Some("image") && block.filled("data").is_some() {
            image = Some(Image {
                data: block.text("data").unwrap_or_default().to_owned(),
                mime_type: block.text("mimeType").unwrap_or("image/jpeg").to_owned(),
                width: Value::Null,
                height: Value::Null,
            });
        }
    }
    if data.is_none() && !texts.is_empty() {
        let joined = js::trim(&texts.join("\n")).to_owned();
        data = Some(serde_json::from_str::<Value>(&joined).unwrap_or_else(|_| json!({"text": joined})));
    }
    if image.is_none() && data.as_ref().is_some_and(|data| data.is_object() || data.is_array()) {
        let data = data.as_ref().unwrap_or(&Value::Null);
        let shot = data.at("screenshot");
        let raw = [data.at("screenshot_base64"), shot.at("data")].into_iter().find(|raw| !raw.is_null()).or_else(|| shot.is_string().then_some(shot));
        if let Some(raw) = raw.and_then(Value::as_str).filter(|raw| !raw.is_empty()) {
            let pick = |first: &Value, second: &Value| if first.is_null() { second.clone() } else { first.clone() };
            image = Some(Image {
                data: raw.to_owned(),
                mime_type: [shot.at("mimeType"), data.at("screenshot_mime_type")].into_iter().find_map(Value::as_str).unwrap_or("image/jpeg").to_owned(),
                width: pick(shot.at("width"), data.at("width")),
                height: pick(shot.at("height"), data.at("height")),
            });
        }
    }
    if result.yes("isError") {
        let said = data
            .as_ref()
            .filter(|data| data.is_object() || data.is_array())
            .and_then(|data| ["error", "message", "text"].iter().map(|key| data.at(key)).find(|found| json::truthy(found)))
            .map(js::string)
            .or_else(|| texts.first().filter(|text| !text.is_empty()).map(|text| (*text).to_owned()))
            .unwrap_or_else(|| "cua-driver tool call failed.".to_owned());
        return Err(Error::new(said));
    }
    Ok(Reply { data: data.unwrap_or_else(|| json!({})), image })
}

const SECURE_KEPT: [&str; 12] =
    ["role", "subrole", "element_token", "token", "element_index", "focused", "secure", "password", "is_secure", "is_password", "isSecure", "isPassword"];

/// The same data without what a secure field holds, and with its lines in the tree written as "secure field".
pub fn redact_secure_fields(data: &Value) -> Value {
    match data {
        Value::Array(items) => Value::Array(items.iter().map(redact_secure_fields).collect()),
        Value::Object(fields) => {
            let secure = is_secure_node(data);
            let mut out = Map::new();
            for (key, value) in fields {
                if secure && !SECURE_KEPT.contains(&key.as_str()) {
                    continue;
                }
                if key == "tree_markdown"
                    && let Some(markdown) = value.as_str()
                {
                    let lines: Vec<String> = markdown
                        .split('\n')
                        .map(|line| match parse_tree_markdown(&Value::String(line.to_owned()), &Value::String("private".into())).first() {
                            Some(node) if node.secure => format!("[{}] secure field", js::number(node.index.unwrap_or(f64::NAN))),
                            _ => line.to_owned(),
                        })
                        .collect();
                    out.insert(key.clone(), lines.join("\n").into());
                } else {
                    out.insert(key.clone(), redact_secure_fields(value));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The same data without its picture, which goes where only the person's own view needs it.
pub fn strip_image_fields(data: &Value) -> Value {
    let Some(fields) = data.as_object() else { return data.clone() };
    let mut copy = fields.clone();
    copy.shift_remove("screenshot_base64");
    match copy.get("screenshot") {
        Some(Value::String(_)) => {
            copy.shift_remove("screenshot");
        }
        Some(Value::Object(shot)) => {
            let rest: Map =
                shot.iter().filter(|(key, _)| key.as_str() != "data" && key.as_str() != "base64").map(|(key, value)| (key.clone(), value.clone())).collect();
            if rest.is_empty() {
                copy.shift_remove("screenshot");
            } else {
                copy.insert("screenshot".into(), Value::Object(rest));
            }
        }
        _ => {}
    }
    Value::Object(copy)
}

/// What `Buffer.from(text, "base64")` makes of it: bad characters are left out, either alphabet is read.
pub fn lenient_base64(text: &str) -> Vec<u8> {
    let mut clean: Vec<u8> = text
        .bytes()
        .take_while(|byte| *byte != b'=')
        .filter_map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' => Some(byte),
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
    );
    engine.decode(&clean).unwrap_or_default()
}

/// The JPEG in a picture, when it is one.
pub fn image_to_jpeg(image: &Image) -> Option<Vec<u8>> {
    if image.data.is_empty() {
        return None;
    }
    let bytes = lenient_base64(&image.data);
    (bytes.len() > 2 && bytes[0] == 0xff && bytes[1] == 0xd8).then_some(bytes)
}

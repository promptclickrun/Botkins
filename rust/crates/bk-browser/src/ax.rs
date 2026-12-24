//! What a page shows a bot: the interactive elements from the accessibility tree, a summary of its
//! text, a highlight on what was acted on, and a wait until the page is quiet.
//!
//! Follows `desktop/desktop/browser/ax.mjs`, adapted from `@browser_use/pi` (MIT). The tree is
//! turned into short lines with stable refs (`e1`, `e2`, …), new elements marked with `*`, and
//! the value of a password or a secure-filled field never read.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use futures_util::future::join_all;
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;
use tokio_util::sync::CancellationToken;

use crate::{
    cdp::{CdpClient, Filter, SendOptions},
    scripts,
};

/// Roles a bot can act on.
pub const INTERACTIVE_ROLES: [&str; 17] = [
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "slider",
    "spinbutton",
    "treeitem",
];

/// Roles of form controls.
pub const FORM_CONTROL_ROLES: [&str; 9] = ["textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "spinbutton", "slider"];

const AUTOCOMPLETE_MODIFIERS: [&str; 10] = ["on", "off", "webauthn", "shipping", "billing", "home", "work", "mobile", "fax", "pager"];

/// Most elements a snapshot lists.
pub const MAX_ELEMENTS: usize = 180;
const MAX_NAME_LEN: usize = 120;
const MAX_VALUE_LEN: usize = 120;
const MAX_META_LEN: usize = 128;

static AUTOCOMPLETE_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z_][a-z0-9_.-]{0,127}$").expect("a valid pattern"));

/// A text on one line, cut to `max` characters with "…" when it was longer. Anything but text is
/// nothing.
pub fn clean_text(value: &Value, max: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let compact = js::one_line(text);
    if js::len(&compact) > max { format!("{}…", js::head(&compact, max)) } else { compact }
}

/// The value of a property of an accessibility node. Nothing when there is none (`undefined`).
fn ax_prop<'a>(node: &'a Value, name: &str) -> Option<&'a Value> {
    node.list("properties").iter().find(|prop| prop.text("name") == Some(name)).and_then(|prop| prop.get("value")).and_then(|value| value.get("value"))
}

fn ax_flag(node: &Value, name: &str) -> bool {
    ax_prop(node, name) == Some(&Value::Bool(true))
}

/// The semantic token of an HTML `autocomplete` attribute ("section-login username" is "username").
pub fn parse_autocomplete_token(raw: &str) -> String {
    let lower = js::trim(raw).to_lowercase();
    let tokens: Vec<&str> = lower.split(js::is_space).filter(|token| !token.is_empty()).collect();
    for token in tokens.iter().rev() {
        if token.starts_with("section-") || AUTOCOMPLETE_MODIFIERS.contains(token) {
            continue;
        }
        return if AUTOCOMPLETE_TOKEN.is_match(token) { (*token).to_owned() } else { String::new() };
    }
    String::new()
}

/// What the DOM says of a form control, beside what the accessibility tree does.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DomMeta {
    pub tag: Option<String>,
    pub input_type: Option<String>,
    /// Another name for the input type that a caller may give.
    pub kind: Option<String>,
    pub input_name: Option<String>,
    pub name: Option<String>,
    pub id: Option<String>,
    pub autocomplete: Option<String>,
    /// Whether a secret field holds something.
    pub has_value: bool,
    /// Whether the secure fill holds this field.
    pub is_secret: bool,
    /// Whether the page confirmed that: nothing when it wasn't asked.
    pub secret_confirmed: Option<bool>,
}

impl DomMeta {
    /// The metadata a node may carry itself (`domMeta` of a node).
    pub fn from_json(value: &Value) -> Option<Self> {
        if !bk_base::json::truthy(value) {
            return None;
        }
        let text = |key: &str| (!value.at(key).is_null()).then(|| js::string(value.at(key)));
        Some(Self {
            tag: text("tag"),
            input_type: text("inputType"),
            kind: text("type"),
            input_name: text("inputName"),
            name: text("name"),
            id: text("id"),
            autocomplete: text("autocomplete"),
            has_value: value.yes("hasValue"),
            is_secret: value.yes("isSecret"),
            secret_confirmed: value.flag("secretConfirmed"),
        })
    }
}

/// One entry of the ref map: how to find the element again.
#[derive(Clone, Debug, PartialEq)]
pub struct RefEntry {
    pub r#ref: String,
    pub backend_node_id: i64,
    pub role: String,
    pub name: String,
    pub stable_key: String,
}

/// The snapshot of a page's elements.
#[derive(Clone, Debug, Default)]
pub struct AxState {
    /// The elements as the bot is told of them, in order.
    pub elements: Vec<Value>,
    pub ref_map: HashMap<String, RefEntry>,
    /// What each element is called across snapshots: `role|name#nth`.
    pub ref_keys: HashSet<String>,
    pub compact_lines: Vec<String>,
}

/// How a snapshot is built.
#[derive(Default)]
pub struct AxOptions<'a> {
    /// The keys of the last snapshot, to mark what is new. Nothing marks nothing.
    pub prev_ref_keys: Option<&'a HashSet<String>>,
    pub max_elements: Option<usize>,
    pub dom_meta: Option<&'a HashMap<i64, DomMeta>>,
    /// A secure fill holds this tab: a form control the page didn't confirm is treated as secret.
    pub secret_locked: bool,
    /// Gives the ref an element had before, if it had one.
    pub ref_for_node: Option<&'a mut dyn FnMut(i64) -> Option<String>>,
}

/// Turns a `Accessibility.getFullAXTree` answer into the elements a bot may act on, with refs, new
/// marks, form metadata, and a password's value left out.
pub fn build_compact_ax_state(ax_nodes: &[Value], mut options: AxOptions<'_>) -> AxState {
    let max_elements = options.max_elements.unwrap_or(MAX_ELEMENTS);
    let mut state = AxState::default();
    let mut key_counts: HashMap<String, usize> = HashMap::new();
    for node in ax_nodes {
        if state.elements.len() >= max_elements {
            break;
        }
        if !node.is_object() || node.yes("ignored") || bk_base::json::truthy(node.at("ignored")) {
            continue;
        }
        let role = js::string(&node.at("role").at("value").clone()).to_lowercase();
        let role = if bk_base::json::truthy(node.at("role").at("value")) { role } else { String::new() };
        if !INTERACTIVE_ROLES.contains(&role.as_str()) && role != "password" {
            continue;
        }
        let Some(backend_node_id) = bk_base::json::whole(node.at("backendDOMNodeId")).filter(|id| *id > 0 && node.at("backendDOMNodeId").is_number()) else {
            continue;
        };
        if ax_flag(node, "hidden") {
            continue;
        }
        let meta: Option<DomMeta> = options.dom_meta.and_then(|metas| metas.get(&backend_node_id).cloned()).or_else(|| DomMeta::from_json(node.at("domMeta")));
        let meta_ref = meta.as_ref();
        let prop_text = |name: &str| ax_prop(node, name).filter(|value| !value.is_null()).map(js::string);
        let pick = |first: Option<&String>, second: Option<&String>, prop: &str| -> String {
            first.or(second).cloned().or_else(|| prop_text(prop)).unwrap_or_default()
        };
        let tag = meta_ref.and_then(|meta| meta.tag.clone()).unwrap_or_default().trim().to_lowercase();
        let tag = js::trim(&tag).to_lowercase();
        let raw_input_type = js::trim(&pick(meta_ref.and_then(|m| m.input_type.as_ref()), meta_ref.and_then(|m| m.kind.as_ref()), "inputType")).to_lowercase();
        let raw_name =
            js::head(js::trim(&pick(meta_ref.and_then(|m| m.input_name.as_ref()), meta_ref.and_then(|m| m.name.as_ref()), "name")), MAX_META_LEN).to_owned();
        let raw_id = js::head(js::trim(&pick(meta_ref.and_then(|m| m.id.as_ref()), None, "id")), MAX_META_LEN).to_owned();
        let raw_ac = js::trim(&pick(meta_ref.and_then(|m| m.autocomplete.as_ref()), None, "autocomplete")).to_owned();
        let ac_token = js::head(&parse_autocomplete_token(&raw_ac), MAX_META_LEN).to_owned();

        let is_password = raw_input_type == "password" || ax_flag(node, "protected") || role == "password";
        let input_type = {
            let chosen = if !raw_input_type.is_empty() {
                raw_input_type.clone()
            } else if is_password {
                "password".to_owned()
            } else if tag == "input" {
                "text".to_owned()
            } else {
                String::new()
            };
            js::head(&chosen, MAX_META_LEN).to_owned()
        };
        let is_form_control = matches!(tag.as_str(), "input" | "textarea" | "select") || FORM_CONTROL_ROLES.contains(&role.as_str()) || is_password;

        let clean_id = if !raw_id.is_empty() && !raw_id.starts_with('_') { raw_id.clone() } else { String::new() };
        let field_key = if is_form_control {
            let chosen = [&raw_name, &clean_id, &ac_token, &raw_id].into_iter().find(|candidate| !candidate.is_empty()).cloned().unwrap_or_else(|| {
                if tag == "input" && !input_type.is_empty() {
                    input_type.clone()
                } else if !tag.is_empty() {
                    tag.clone()
                } else {
                    input_type.clone()
                }
            });
            js::head(&chosen, MAX_META_LEN).to_owned()
        } else {
            String::new()
        };

        let unconfirmed_secret = options.secret_locked && is_form_control && meta_ref.and_then(|m| m.secret_confirmed) != Some(true);
        let is_secret = is_password || meta_ref.is_some_and(|m| m.is_secret) || unconfirmed_secret;
        let name = clean_text(node.at("name").at("value"), MAX_NAME_LEN);
        let raw_val = match node.at("value").at("value") {
            Value::String(text) => text.clone(),
            number @ Value::Number(_) => js::string(number),
            _ => String::new(),
        };
        let value = if is_secret { String::new() } else { clean_text(&Value::String(raw_val.clone()), MAX_VALUE_LEN) };
        let has_value = is_secret && (!raw_val.is_empty() || meta_ref.is_some_and(|m| m.has_value));

        let disabled = ax_flag(node, "disabled");
        let focused = ax_flag(node, "focused");
        let checked = ax_prop(node, "checked");
        let expanded = ax_prop(node, "expanded");
        let selected = ax_flag(node, "selected");
        let required = ax_flag(node, "required");
        let description = clean_text(node.at("description").at("value"), 80);

        if name.is_empty() && value.is_empty() && !has_value && matches!(role.as_str(), "link" | "option" | "menuitem") {
            continue;
        }

        let base_key = format!("{role}|{name}");
        let nth = key_counts.entry(base_key.clone()).and_modify(|count| *count += 1).or_insert(1);
        let stable_key = format!("{base_key}#{nth}");
        state.ref_keys.insert(stable_key.clone());

        let reference = options.ref_for_node.as_mut().and_then(|find| find(backend_node_id)).unwrap_or_else(|| format!("e{}", state.elements.len() + 1));
        let is_new = options.prev_ref_keys.is_some_and(|prev| !prev.is_empty() && !prev.contains(&stable_key));

        let mut entry = Map::new();
        entry.put("ref", reference.as_str());
        entry.put("role", role.as_str());
        if !name.is_empty() {
            entry.put("name", name.as_str());
        }
        if !value.is_empty() {
            entry.put("value", value.as_str());
        }
        if has_value {
            entry.put("hasValue", true);
        }
        if is_form_control && !field_key.is_empty() {
            entry.put("fieldKey", field_key.as_str());
        }
        if is_form_control && !raw_name.is_empty() {
            entry.put("inputName", raw_name.as_str());
        }
        if is_form_control && !raw_id.is_empty() {
            entry.put("id", raw_id.as_str());
        }
        if is_form_control && !ac_token.is_empty() {
            entry.put("autocomplete", ac_token.as_str());
        }
        if is_form_control && !input_type.is_empty() {
            entry.put("inputType", input_type.as_str());
        }
        if !description.is_empty() {
            entry.put("description", description.as_str());
        }
        if disabled {
            entry.put("disabled", true);
        }
        if focused {
            entry.put("focused", true);
        }
        if let Some(checked) = checked.filter(|checked| **checked != json!("false") && **checked != json!(false)) {
            entry.put("checked", checked.clone());
        }
        if let Some(expanded) = expanded {
            entry.put("expanded", bk_base::json::truthy(expanded));
        }
        if selected {
            entry.put("selected", true);
        }
        if required {
            entry.put("required", true);
        }
        if is_new {
            entry.put("isNew", true);
        }
        state.elements.push(Value::Object(entry));
        state.ref_map.insert(reference.clone(), RefEntry { r#ref: reference, backend_node_id, role, name, stable_key });
    }
    state.compact_lines = state.elements.iter().map(compact_line).collect();
    state
}

/// One element as a line: `*[e3] textbox "Email" (type=email, field=email, required)`.
fn compact_line(element: &Value) -> String {
    let prefix = if element.yes("isNew") { "*" } else { "" };
    let mut parts = vec![format!("{prefix}[{}] {}", js::string(element.at("ref")), js::string(element.at("role")))];
    if let Some(name) = element.filled("name") {
        parts.push(js::quoted(name));
    }
    let mut flags: Vec<String> = Vec::new();
    if let Some(kind) = element.filled("inputType") {
        flags.push(format!("type={kind}"));
    }
    if let Some(key) = element.filled("fieldKey") {
        flags.push(format!("field={key}"));
    }
    if let Some(value) = element.filled("value") {
        flags.push(format!("value={}", js::quoted(value)));
    }
    if element.yes("hasValue") {
        flags.push("hasValue=true".into());
    }
    if element.has("checked") {
        flags.push(format!("checked={}", js::string(element.at("checked"))));
    }
    if element.has("expanded") {
        flags.push(format!("expanded={}", js::string(element.at("expanded"))));
    }
    for (key, flag) in [("selected", "selected"), ("focused", "focused"), ("disabled", "disabled"), ("required", "required")] {
        if element.yes(key) {
            flags.push(flag.into());
        }
    }
    if !flags.is_empty() {
        parts.push(format!("({})", flags.join(", ")));
    }
    parts.join(" ")
}

fn opts(session: &str, cancel: Option<&CancellationToken>, ms: Option<u64>) -> SendOptions {
    let options = SendOptions::session(session).stoppable_by(cancel);
    match ms {
        Some(ms) => options.millis(ms),
        None => options,
    }
}

/// Reads what the DOM says of each form control (its tag, type, name, id, autocomplete) without
/// ever returning a password's value. With a secure fill holding the tab, a control that can't be
/// confirmed is marked secret.
pub async fn read_form_control_metadata(
    cdp: &CdpClient,
    session: &str,
    ax_nodes: &[Value],
    cancel: Option<&CancellationToken>,
    secret_world_context_id: Option<i64>,
    secret_locked: bool,
) -> HashMap<i64, DomMeta> {
    let mut candidates: Vec<i64> = Vec::new();
    let mut seen = HashSet::new();
    for node in ax_nodes {
        if candidates.len() >= MAX_ELEMENTS {
            break;
        }
        if !node.is_object() || bk_base::json::truthy(node.at("ignored")) || ax_flag(node, "hidden") {
            continue;
        }
        let role = if bk_base::json::truthy(node.at("role").at("value")) { js::string(node.at("role").at("value")).to_lowercase() } else { String::new() };
        if !FORM_CONTROL_ROLES.contains(&role.as_str()) && role != "password" {
            continue;
        }
        let Some(id) = bk_base::json::whole(node.at("backendDOMNodeId")).filter(|id| *id > 0 && node.at("backendDOMNodeId").is_number()) else { continue };
        if seen.insert(id) {
            candidates.push(id);
        }
    }
    let found: Arc<Mutex<HashMap<i64, DomMeta>>> = Arc::default();
    join_all(candidates.into_iter().map(|id| {
        let found = found.clone();
        async move {
            if let Some(meta) = describe_control(cdp, session, id, cancel, secret_world_context_id, secret_locked).await {
                found.lock().insert(id, meta);
            }
        }
    }))
    .await;
    std::mem::take(&mut *found.lock())
}

fn locked_meta() -> DomMeta {
    DomMeta { is_secret: true, secret_confirmed: Some(false), ..DomMeta::default() }
}

async fn describe_control(
    cdp: &CdpClient,
    session: &str,
    id: i64,
    cancel: Option<&CancellationToken>,
    world: Option<i64>,
    secret_locked: bool,
) -> Option<DomMeta> {
    let described = cdp.send("DOM.describeNode", json!({"backendNodeId": id}), opts(session, cancel, Some(2500))).await;
    let Ok(described) = described else { return secret_locked.then(locked_meta) };
    let Some(dom) = described.get("node").filter(|node| bk_base::json::truthy(node)) else { return secret_locked.then(locked_meta) };
    let tag = js::string(if bk_base::json::truthy(dom.at("localName")) { dom.at("localName") } else { dom.at("nodeName") }).to_lowercase();
    let mut attrs: HashMap<String, String> = HashMap::new();
    let flat = dom.list("attributes");
    let mut at = 0;
    while at + 1 < flat.len() {
        let key = if bk_base::json::truthy(&flat[at]) { js::string(&flat[at]).to_lowercase() } else { String::new() };
        if !key.is_empty() {
            attrs.insert(key, if flat[at + 1].is_null() { String::new() } else { js::string(&flat[at + 1]) });
        }
        at += 2;
    }
    let attr = |key: &str| attrs.get(key).filter(|value| !value.is_empty()).map(|value| js::trim(value).to_owned());
    let input_type = if tag == "input" { js::trim(attr("type").as_deref().unwrap_or("text")).to_lowercase() } else { String::new() };
    let input_type = if tag == "input" && input_type.is_empty() { String::new() } else { input_type };
    let mut meta = DomMeta {
        tag: Some(tag),
        input_type: (!input_type.is_empty()).then(|| input_type.clone()),
        input_name: attr("name"),
        id: attr("id"),
        autocomplete: attr("autocomplete"),
        ..DomMeta::default()
    };
    if input_type == "password" || secret_locked || world.is_some() {
        if secret_locked && world.is_none() {
            meta.is_secret = true;
            meta.secret_confirmed = Some(false);
        } else {
            let mut object_id: Option<String> = None;
            let mut confirmed = false;
            let checked = async {
                let params = match world {
                    Some(context) => json!({"backendNodeId": id, "executionContextId": context}),
                    None => json!({"backendNodeId": id}),
                };
                let resolved = cdp.send("DOM.resolveNode", params, opts(session, cancel, Some(1500))).await.ok()?;
                let object = resolved.at("object").text("objectId")?.to_owned();
                object_id = Some(object.clone());
                let check = cdp
                    .send(
                        "Runtime.callFunctionOn",
                        json!({"objectId": object, "functionDeclaration": scripts::FORM_SECRET_CHECK, "returnByValue": true}),
                        opts(session, cancel, Some(1500)),
                    )
                    .await
                    .ok()?;
                Some(check.at("result").at("value").clone())
            }
            .await;
            if let Some(value) = checked {
                if value == Value::Bool(true) {
                    if input_type == "password" {
                        meta.has_value = true;
                    }
                } else if let Some(is_secret) = value.flag("isSecret") {
                    confirmed = true;
                    if is_secret {
                        meta.is_secret = true;
                    }
                    if (input_type == "password" || is_secret) && value.yes("hasValue") {
                        meta.has_value = true;
                    }
                }
            }
            if let Some(object) = object_id {
                let _ = cdp.send("Runtime.releaseObject", json!({"objectId": object}), opts(session, None, Some(1000))).await;
            }
            if secret_locked {
                meta.secret_confirmed = Some(confirmed);
                if !confirmed {
                    meta.is_secret = true;
                }
            }
        }
    }
    Some(meta)
}

/// A page's title, address, visible headings and text, and scroll position.
#[derive(Clone, Debug, PartialEq)]
pub struct PageSummary(pub Value);

impl PageSummary {
    fn empty() -> Self {
        Self(json!({"url": "", "title": "", "readyState": "unknown", "headings": [], "text": "", "truncated": false, "scroll": null}))
    }

    pub fn url(&self) -> &str {
        self.0.text("url").unwrap_or("")
    }

    pub fn title(&self) -> &str {
        self.0.text("title").unwrap_or("")
    }
}

/// Reads a summary of the page, leaving out what is hidden and the highlight the engine draws.
pub async fn read_page_summary(
    cdp: &CdpClient,
    session: &str,
    max_chars: &Value,
    cancel: Option<&CancellationToken>,
) -> Result<PageSummary, crate::cdp::CdpError> {
    let asked = js::to_number(max_chars);
    let asked = if asked.is_nan() || asked == 0.0 { 12_000.0 } else { asked };
    let limit = asked.clamp(500.0, 50_000.0) as usize;
    let result = cdp
        .send(
            "Runtime.evaluate",
            json!({"expression": scripts::page_summary_expression(limit), "returnByValue": true, "awaitPromise": false}),
            opts(session, cancel, None),
        )
        .await?;
    if result.has("exceptionDetails") && bk_base::json::truthy(result.at("exceptionDetails")) {
        return Ok(PageSummary::empty());
    }
    Ok(match result.at("result").at("value") {
        Value::Null => PageSummary::empty(),
        value => PageSummary(value.clone()),
    })
}

/// Where an element is, in the page's own pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub cx: f64,
    pub cy: f64,
}

impl BoxRect {
    pub fn from_json(value: &Value) -> Option<Self> {
        let n = |key: &str| value.number(key);
        Some(Self { x: n("x")?, y: n("y")?, width: n("width")?, height: n("height")?, cx: n("cx")?, cy: n("cy")? })
    }
}

/// An element found by its backend node: the remote object to act on, and its box.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedNode {
    pub object_id: String,
    pub rect: Option<BoxRect>,
}

/// Scrolls an element into view and gives its remote object and its box.
pub async fn resolve_backend_node(
    cdp: &CdpClient,
    session: &str,
    backend_node_id: i64,
    cancel: Option<&CancellationToken>,
) -> Result<ResolvedNode, bk_base::Error> {
    let _ = cdp.send("DOM.scrollIntoViewIfNeeded", json!({"backendNodeId": backend_node_id}), opts(session, cancel, None)).await;
    let resolved = cdp.send("DOM.resolveNode", json!({"backendNodeId": backend_node_id}), opts(session, cancel, None)).await?;
    let Some(object_id) = resolved.at("object").text("objectId").map(str::to_owned) else {
        return Err(bk_base::Error::new("Element is no longer attached to the document; run browser_snapshot again."));
    };
    let mut rect = None;
    match cdp.send("DOM.getBoxModel", json!({"backendNodeId": backend_node_id}), opts(session, cancel, None)).await {
        Ok(model) => {
            let quad = if bk_base::json::truthy(model.at("model").at("border")) { model.at("model").at("border") } else { model.at("model").at("content") };
            if let Some(points) = quad.as_array().filter(|points| points.len() >= 8) {
                let xs: Vec<f64> = [0, 2, 4, 6].iter().map(|i| js::to_number(&points[*i])).collect();
                let ys: Vec<f64> = [1, 3, 5, 7].iter().map(|i| js::to_number(&points[*i])).collect();
                let left = xs.iter().copied().fold(f64::INFINITY, f64::min);
                let top = ys.iter().copied().fold(f64::INFINITY, f64::min);
                let width = xs.iter().copied().fold(f64::NEG_INFINITY, f64::max) - left;
                let height = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max) - top;
                rect = Some(BoxRect { x: left, y: top, width, height, cx: left + width / 2.0, cy: top + height / 2.0 });
            }
        }
        Err(_) => {
            if let Ok(answer) = cdp
                .send(
                    "Runtime.callFunctionOn",
                    json!({"objectId": object_id, "functionDeclaration": scripts::RECT_FUNCTION, "returnByValue": true}),
                    opts(session, cancel, None),
                )
                .await
            {
                rect = BoxRect::from_json(answer.at("result").at("value"));
            }
        }
    }
    Ok(ResolvedNode { object_id, rect })
}

/// Shows orange corner brackets around an element that was acted on, for a moment, in a closed
/// shadow tree that takes no clicks.
pub async fn show_action_highlight(cdp: &CdpClient, session: &str, rect: Option<&BoxRect>, label: &str, cancel: Option<&CancellationToken>) {
    let Some(rect) = rect.filter(|rect| rect.x.is_finite() && rect.y.is_finite() && rect.width > 0.0 && rect.height > 0.0) else { return };
    let payload = json!({
        "x": js::round(rect.x),
        "y": js::round(rect.y),
        "w": js::round(rect.width).max(8.0),
        "h": js::round(rect.height).max(8.0),
        "label": js::head(label, 32),
    });
    let payload = match serde_json::to_string(&Value::Object(
        payload
            .as_object()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|(key, value)| (key, value.as_f64().map_or(value.clone(), bk_base::json::number)))
            .collect(),
    )) {
        Ok(text) => text,
        Err(_) => return,
    };
    let _ = cdp
        .send("Runtime.evaluate", json!({"expression": scripts::highlight_expression(&payload), "returnByValue": true}), opts(session, cancel, Some(2000)))
        .await;
}

/// How long [`settle_page`] waits.
#[derive(Clone, Copy, Debug)]
pub struct Settle {
    pub timeout: Duration,
    pub quiet: Duration,
}

impl Default for Settle {
    fn default() -> Self {
        Self { timeout: Duration::from_millis(3500), quiet: Duration::from_millis(300) }
    }
}

impl Settle {
    pub fn quiet(ms: u64) -> Self {
        Self { quiet: Duration::from_millis(ms), ..Self::default() }
    }
}

/// Waits until the document has loaded and no request of the page has started or finished for a
/// moment, and no longer than the time allowed. A stop ends the wait without an error.
pub async fn settle_page(cdp: &CdpClient, session: &str, settle: Settle, cancel: Option<&CancellationToken>) {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return;
    }
    let deadline = Instant::now() + settle.timeout.max(Duration::from_millis(150));
    let activity = Arc::new(Mutex::new((0usize, Instant::now())));
    let seen = activity.clone();
    let _listening = cdp.on_event(Filter::Session(session.to_owned()), move |method, _, _| {
        let mut held = seen.lock();
        match method {
            "Network.requestWillBeSent" => {
                held.0 += 1;
                held.1 = Instant::now();
            }
            "Network.loadingFinished" | "Network.loadingFailed" => {
                held.0 = held.0.saturating_sub(1);
                held.1 = Instant::now();
            }
            "Page.loadEventFired" | "Page.domContentEventFired" => held.1 = Instant::now(),
            _ => {}
        }
    });
    while Instant::now() < deadline && !cancel.is_some_and(CancellationToken::is_cancelled) {
        let ready =
            match cdp.send("Runtime.evaluate", json!({"expression": "document.readyState", "returnByValue": true}), opts(session, cancel, Some(1500))).await {
                Ok(result) => result.at("result").at("value") != &json!("loading"),
                Err(_) => false,
            };
        let (inflight, last) = *activity.lock();
        if ready && inflight == 0 && last.elapsed() >= settle.quiet {
            return;
        }
        let wait = deadline.saturating_duration_since(Instant::now()).clamp(Duration::from_millis(10), Duration::from_millis(80));
        match cancel {
            Some(cancel) => {
                tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = cancel.cancelled() => {}
                }
            }
            None => tokio::time::sleep(wait).await,
        }
    }
}

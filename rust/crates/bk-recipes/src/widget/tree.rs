//! Compiles a widget's layout tree into the drawing each phone size paints (`widget-tree.mjs`):
//! binds its data, arranges its boxes, sets its text, lowers its marks to layers and checks that the
//! result is readable.

use std::collections::HashMap;
use std::sync::LazyLock;

use bk_base::{Json, Map, Result, Value, js};
use regex::Regex;
use serde_json::json;

use crate::util::js_regex;
use crate::widget::bindings::bind_tree;
use crate::widget::geometry::{BOXES, widget_box};
use crate::widget::marks::{Rect, accessible_label, color, marks as lower, paint};
use crate::widget::raster::{Unreadable, check_contrast};
use crate::widget::typeset::{text_style, typeset};
use crate::widget::{choose_flag, choose_text, fail, given, num, number, object};

const ALIGNMENTS: [&str; 3] = ["leading", "center", "trailing"];

fn paper() -> Value {
    json!({ "light": "#ffffff", "dark": "#16181c", "tinted": "#253048" })
}

fn ink() -> Value {
    json!({ "light": "#17191d", "dark": "#f5f7fa", "tinted": "#ffffff" })
}

fn round3(n: f64) -> f64 {
    js::round(n * 1000.0) / 1000.0
}

fn fraction(alignment: &str) -> f64 {
    ALIGNMENTS.iter().position(|a| *a == alignment).unwrap_or(0) as f64 / 2.0
}

fn path_of(node: &Map) -> &str {
    node.get("path").and_then(Value::as_str).unwrap_or_default()
}

fn content_box(rect: Rect, node: &Map) -> Result<Rect> {
    let path = path_of(node);
    let keys = ["leading", "top", "trailing", "bottom"];
    let padding = node.get("padding").unwrap_or(&Value::Null);
    let padding = if node.contains_key("padding") { padding } else { &json!(0) };
    let sides = if padding.is_number() {
        [0, 1, 2, 3].map(|_| padding.clone())
    } else {
        let map = object(Some(padding), &format!("{path}.padding"), Some(&keys))?;
        keys.map(|key| given(map, key).cloned().unwrap_or(json!(0)))
    };
    let mut n = [0.0; 4];
    for (i, key) in keys.iter().enumerate() {
        n[i] = number(Some(&sides[i]), &format!("{path}.padding.{key}"), 0.0, 700.0, false)?;
    }
    let [l, t, r, b] = n;
    if rect.w <= l + r || rect.h <= t + b {
        return fail(&format!("{path}.padding"), "leave space for the content");
    }
    Ok(Rect { x: rect.x + l, y: rect.y + t, w: rect.w - l - r, h: rect.h - t - b })
}

fn requested(node: &Map, key: &str, available: f64) -> Result<Option<f64>> {
    let path = path_of(node);
    let none = json!({});
    let frame = object(Some(node.get("frame").filter(|f| !f.is_null()).unwrap_or(&none)), &format!("{path}.frame"), Some(&["width", "height"]))?;
    let Some(value) = frame.get(key) else { return Ok(None) };
    if value.as_str() == Some("max") {
        return Ok(None);
    }
    static PERCENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\d{1,3}(?:\.\d+)?%$", false));
    let n = match value.as_str() {
        Some(text) if PERCENT.is_match(text) => json!(js::parse_number(js::head(text, js::len(text) - 1)) * available / 100.0),
        _ => value.clone(),
    };
    Ok(Some(number(Some(&n), &format!("{path}.frame.{key}"), 0.1, available, false)?))
}

/// Fixed sizes and percentages are allocated first. The remaining siblings share the free space; a
/// longer reading never moves a neighbouring column.
fn arrange(node: &Map, rect: Rect, alignment: &str, visit: &mut dyn FnMut(&Value, Rect) -> Result<()>) -> Result<()> {
    let path = path_of(node);
    let kind = node.get("type").and_then(Value::as_str).unwrap_or_default();
    let children = node.get("children").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let spacing = number(Some(given(node, "spacing").unwrap_or(&json!(0))), &format!("{path}.spacing"), 0.0, 200.0, false)?;
    let (horizontal, vertical, grid) = (kind == "HStack", kind == "VStack", kind == "Grid");
    let cols = if grid { number(node.get("columns"), &format!("{path}.columns"), 1.0, 16.0, true)? } else { 1.0 };
    if children.is_empty() {
        return Ok(());
    }
    let rows = (children.len() as f64 / cols).ceil();
    let col_w = if grid { (rect.w - spacing * (cols - 1.0)) / cols } else { rect.w };
    let row_h = if grid { (rect.h - spacing * (rows - 1.0)) / rows } else { rect.h };
    let mut sizes = Vec::new();
    for child in children {
        let map = child.as_object().ok_or_else(|| bk_base::Error::new("A node is an object."))?;
        sizes.push((requested(map, "width", col_w)?, requested(map, "height", row_h)?));
    }
    let (mut space, mut cursor) = (0.0, 0.0);
    if horizontal || vertical {
        let extents: Vec<Option<f64>> = sizes.iter().map(|s| if horizontal { s.0 } else { s.1 }).collect();
        let free = (if horizontal { rect.w } else { rect.h }) - spacing * (sizes.len() as f64 - 1.0) - extents.iter().fold(0.0, |n, s| n + s.unwrap_or(0.0));
        let flexible = extents.iter().filter(|v| v.is_none()).count() as f64;
        if free < -0.001 || (flexible > 0.0 && free < 0.1 * flexible) {
            return fail(path, &format!("children do not fit; reduce {} or spacing", if horizontal { "widths" } else { "heights" }));
        }
        if flexible > 0.0 {
            space = free / flexible;
        } else {
            cursor = free * if vertical { 0.5 } else { fraction(alignment) };
        }
    }
    for (i, child) in children.iter().enumerate() {
        let w = sizes[i].0.unwrap_or(if horizontal { space } else { col_w });
        let h = sizes[i].1.unwrap_or(if vertical { space } else { row_h });
        if w <= 0.0 || h <= 0.0 {
            return fail(child.at("path").as_str().unwrap_or_default(), "no space left in the grid");
        }
        let x = rect.x + if horizontal { cursor } else { (if grid { (i as f64 % cols) * (col_w + spacing) } else { 0.0 }) + (col_w - w) * fraction(alignment) };
        let y = rect.y + if vertical { cursor } else { (if grid { (i as f64 / cols).floor() * (row_h + spacing) } else { 0.0 }) + (row_h - h) / 2.0 };
        visit(child, Rect { x, y, w, h })?;
        cursor += (if horizontal { w } else { h }) + spacing;
    }
    Ok(())
}

fn bounds(r: Rect, degrees: f64) -> Rect {
    if degrees == 0.0 {
        return r;
    }
    let (c, s) = ((degrees * std::f64::consts::PI / 180.0).cos().abs(), (degrees * std::f64::consts::PI / 180.0).sin().abs());
    let (width, height) = (r.w * c + r.h * s, r.w * s + r.h * c);
    Rect { x: r.x + (r.w - width) / 2.0, y: r.y + (r.h - height) / 2.0, w: width, h: height }
}

fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w - 0.01 && b.x < a.x + a.w - 0.01 && a.y < b.y + b.h - 0.01 && b.y < a.y + a.h - 0.01
}

fn rect_of(layer: &Value) -> Rect {
    Rect { x: layer.number("x").unwrap_or(0.0), y: layer.number("y").unwrap_or(0.0), w: layer.number("w").unwrap_or(0.0), h: layer.number("h").unwrap_or(0.0) }
}

/// Checks static modifiers even when a repeat is empty or show is false. A binding inside an empty
/// repeat can only be value-checked once it has an item.
fn check_static(raw: &Map, path: &str) -> Result<()> {
    let mut node = raw.clone();
    node.insert("path".into(), json!(path));
    let rect = Rect { x: 0.0, y: 0.0, w: 700.0, h: 700.0 };
    content_box(rect, &node)?;
    requested(&node, "width", 700.0)?;
    requested(&node, "height", 700.0)?;
    if let Some(background) = node.get("background") {
        paint(background, &format!("{path}.background"))?;
    }
    if let Some(foreground) = node.get("foreground") {
        color(foreground, &format!("{path}.foreground"))?;
    }
    if let Some(offset) = node.get("offset") {
        let map = object(Some(offset), &format!("{path}.offset"), Some(&["x", "y"]))?;
        for key in ["x", "y"] {
            number(Some(given(map, key).unwrap_or(&json!(0))), &format!("{path}.offset.{key}"), -700.0, 700.0, false)?;
        }
    }
    if let Some(opacity) = node.get("opacity") {
        number(Some(opacity), &format!("{path}.opacity"), 0.0, 1.0, false)?;
    }
    if let Some(rotation) = node.get("rotation") {
        number(Some(rotation), &format!("{path}.rotation"), -360.0, 360.0, false)?;
    }
    if let Some(radius) = node.get("cornerRadius") {
        number(Some(radius), &format!("{path}.cornerRadius"), 0.0, 700.0, false)?;
    }
    if let Some(accent) = node.get("accent") {
        choose_flag(Some(accent), &format!("{path}.accent"))?;
    }
    if let Some(alignment) = node.get("alignment") {
        choose_text(Some(alignment), &format!("{path}.alignment"), &ALIGNMENTS)?;
    }
    if let Some(spacing) = node.get("spacing") {
        number(Some(spacing), &format!("{path}.spacing"), 0.0, 200.0, false)?;
    }
    match node.get("type").and_then(Value::as_str).unwrap_or_default() {
        "Text" => {
            text_style(&node)?;
        }
        "Grid" => {
            number(node.get("columns"), &format!("{path}.columns"), 1.0, 16.0, true)?;
        }
        kind @ ("Link" | "Button") => {
            if kind == "Link" {
                choose_text(node.get("target"), &format!("{path}.target"), &["chat", "usage"])?;
            } else {
                choose_text(node.get("intent"), &format!("{path}.intent"), &["openChat", "openUsage"])?;
            }
            accessible_label(node.get("label"), path)?;
        }
        "HStack" | "VStack" | "ZStack" => {}
        _ => {
            static BINDING: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\{\{[\w.]+\}\}$", false));
            for (key, example) in [("value", json!(1)), ("max", json!(100)), ("values", json!([0, 1])), ("name", json!("sun"))] {
                if node.get(key).and_then(Value::as_str).is_some_and(|s| BINDING.is_match(s)) {
                    node.insert(key.into(), example);
                }
            }
            lower(&node, rect, &ink(), false)?;
        }
    }
    Ok(())
}

/// A line of text and where it sits, which the contrast check looks at.
#[derive(Clone, Debug)]
pub struct Label {
    pub path: String,
    pub layer: Value,
    pub bounds: Rect,
}

/// A size's face and what it says.
pub struct Composed {
    pub face: Value,
    pub labels: Vec<Label>,
    /// Where each layer of the face came from, for a diagnostic.
    pub sources: Vec<Option<String>>,
}

#[derive(Clone)]
struct Inherit {
    opacity: f64,
    accent: bool,
    foreground: Value,
    alignment: String,
    kind: Option<String>,
    action: bool,
}

struct Compose {
    family: String,
    width: f64,
    height: f64,
    layers: Vec<Value>,
    sources: Vec<Option<String>>,
    labels: Vec<Label>,
    actions: Vec<Rect>,
}

impl Compose {
    fn check_bounds(&self, b: Rect, path: &str) -> Result<()> {
        if b.x < -0.01 || b.y < -0.01 || b.x + b.w > self.width + 0.01 || b.y + b.h > self.height + 0.01 {
            return fail(path, &format!("outside {}×{} bounds; check frame, offset and rotation", js::number(self.width), js::number(self.height)));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn emit(&mut self, mut layer: Map, source: String, path: &str, frame: Rect, rotation: f64, opacity: f64, accent: bool) -> Result<()> {
        if self.layers.len() >= 160 {
            return fail(path, "reduce the drawing to 160 layers per family");
        }
        let get = |layer: &Map, key: &str| layer.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        if rotation != 0.0 {
            // Clients rotate each layer about its own center. Orbit that center about the node pivot
            // first so compound marks stay joined.
            let angle = rotation * std::f64::consts::PI / 180.0;
            let (c, s) = (angle.cos(), angle.sin());
            let dx = get(&layer, "x") + get(&layer, "w") / 2.0 - (frame.x + frame.w / 2.0);
            let dy = get(&layer, "y") + get(&layer, "h") / 2.0 - (frame.y + frame.h / 2.0);
            layer.insert("x".into(), num(get(&layer, "x") + dx * (c - 1.0) - dy * s));
            layer.insert("y".into(), num(get(&layer, "y") + dy * (c - 1.0) + dx * s));
        }
        let b = bounds(rect_of(&Value::Object(layer.clone())), rotation);
        self.check_bounds(b, path)?;
        let text = layer.get("type").and_then(Value::as_str) == Some("text");
        if text {
            if self.labels.iter().any(|t| overlaps(b, t.bounds)) {
                return fail(path, "text would overlap another line");
            }
            let dx = f64::max(0.0, 21.0 - b.x.min(self.width - b.x - b.w));
            let dy = f64::max(0.0, 21.0 - b.y.min(self.height - b.y - b.h));
            if dx.hypot(dy) > 22.0 {
                return fail(path, "add padding to avoid the rounded corners");
            }
        }
        let alpha = layer.get("opacity").and_then(Value::as_f64).unwrap_or(1.0) * opacity;
        if alpha != 1.0 {
            layer.insert("opacity".into(), num(alpha));
        }
        if accent {
            layer.insert("accent".into(), json!(true));
        }
        if rotation != 0.0 {
            layer.insert("rotation".into(), num(rotation));
        }
        for key in ["x", "y", "w", "h", "fontSize", "opacity"] {
            if let Some(n) = layer.get(key).and_then(Value::as_f64) {
                layer.insert(key.into(), num(round3(n)));
            }
        }
        let kind = layer.get("type").and_then(Value::as_str).unwrap_or_default().to_owned();
        let layer = Value::Object(layer);
        if text {
            self.labels.push(Label { path: path.to_owned(), layer: layer.clone(), bounds: b });
        }
        self.sources.push((kind != "text" && kind != "action").then_some(source));
        self.layers.push(layer);
        Ok(())
    }

    fn visit(&mut self, node: &Value, mut frame: Rect, parent: &Inherit, root: bool) -> Result<()> {
        let Some(map) = node.as_object() else { return fail(&self.family, "expected a plain object") };
        let path = path_of(map).to_owned();
        let kind = map.get("type").and_then(Value::as_str).unwrap_or_default().to_owned();
        let rotation = number(Some(given(map, "rotation").unwrap_or(&json!(0))), &format!("{path}.rotation"), -360.0, 360.0, false)?;
        let opacity = parent.opacity * number(Some(given(map, "opacity").unwrap_or(&json!(1))), &format!("{path}.opacity"), 0.0, 1.0, false)?;
        let accent = choose_flag(Some(&given(map, "accent").cloned().unwrap_or(Value::Bool(parent.accent))), &format!("{path}.accent"))?;
        let alignment =
            choose_text(Some(&given(map, "alignment").cloned().unwrap_or(json!(parent.alignment))), &format!("{path}.alignment"), &ALIGNMENTS)?.to_owned();
        let foreground = color(&given(map, "foreground").cloned().unwrap_or_else(|| parent.foreground.clone()), &format!("{path}.foreground"))?;
        let none = json!({});
        let offset = object(Some(given(map, "offset").unwrap_or(&none)), &format!("{path}.offset"), Some(&["x", "y"]))?;
        frame.x += number(Some(given(offset, "x").unwrap_or(&json!(0))), &format!("{path}.offset.x"), -self.width, self.width, false)?;
        frame.y += number(Some(given(offset, "y").unwrap_or(&json!(0))), &format!("{path}.offset.y"), -self.height, self.height, false)?;
        self.check_bounds(frame, &path)?;
        let radius = number(Some(given(map, "cornerRadius").unwrap_or(&json!(0))), &format!("{path}.cornerRadius"), 0.0, 700.0, false)?;
        let own = format!("{} ({path})", if kind == "Shape" { map.get("shape").map_or_else(|| "undefined".to_owned(), js::string) } else { kind.clone() });
        if !root && let Some(background) = map.get("background") {
            let mut layer = frame.layer();
            layer.insert("type".into(), json!("rect"));
            layer.insert("radius".into(), num(radius));
            layer.insert("fill".into(), paint(background, &format!("{path}.background"))?);
            self.emit(layer, format!("{path}.background"), &path, frame, rotation, opacity, accent)?;
        }
        let inner = content_box(frame, map)?;
        if map.contains_key("children") {
            let action = kind == "Button" || kind == "Link";
            let count = map.get("children").and_then(Value::as_array).map_or(0, Vec::len);
            if action && (count != 1 || parent.action) {
                return fail(&path, "give each action one child and do not nest actions");
            }
            let first = self.layers.len();
            let again = Inherit {
                opacity,
                accent,
                foreground: foreground.clone(),
                alignment: alignment.clone(),
                kind: Some(kind.clone()),
                action: parent.action || action,
            };
            arrange(map, inner, &alignment, &mut |child, rect| self.visit(child, rect, &again, false))?;
            if action {
                let target = if kind == "Link" {
                    choose_text(map.get("target"), &format!("{path}.target"), &["chat", "usage"])?
                } else if choose_text(map.get("intent"), &format!("{path}.intent"), &["openChat", "openUsage"])? == "openUsage" {
                    "usage"
                } else {
                    "chat"
                };
                if self.family == "small" && !self.actions.is_empty() {
                    return fail(&path, "use only one action in a small widget");
                }
                if self.actions.len() >= 12 {
                    return fail(&path, "use up to 12 action targets per size");
                }
                if !self.layers[first..].iter().any(|l| l.number("opacity").unwrap_or(1.0) > 0.1 && overlaps(rect_of(l), frame)) {
                    return fail(&path, "give the target visible content");
                }
                if opacity < 0.5 || frame.w < 44.0 || frame.h < 44.0 || self.actions.iter().any(|other| overlaps(*other, frame)) {
                    return fail(&path, "give each action a separate visible 44×44 target");
                }
                self.actions.push(frame);
                let mut layer = frame.layer();
                layer.insert("type".into(), json!("action"));
                layer.insert("target".into(), json!(target));
                layer.insert("label".into(), json!(accessible_label(map.get("label"), &path)?));
                self.emit(layer, own, &path, frame, rotation, opacity, accent)?;
            }
        } else if kind == "Text" {
            for layer in typeset(map, inner, &foreground, &alignment)? {
                self.emit(layer.as_object().cloned().unwrap_or_default(), own.clone(), &path, frame, rotation, opacity, accent)?;
            }
        } else {
            for layer in lower(map, inner, &foreground, parent.kind.as_deref() == Some("HStack"))? {
                self.emit(layer.as_object().cloned().unwrap_or_default(), own.clone(), &path, frame, rotation, opacity, accent)?;
            }
        }
        Ok(())
    }
}

fn compose(family: &str, root: &Value, data: &Value) -> Result<Composed> {
    let (width, height) = widget_box(family);
    let tree = bind_tree(root, data, family, &check_static)?;
    let tree_map = tree.as_object().ok_or_else(|| bk_base::Error::new("A node is an object."))?;
    let background = paint(given(tree_map, "background").unwrap_or(&paper()), &format!("{family}.background"))?;
    let mut compose = Compose { family: family.to_owned(), width, height, layers: Vec::new(), sources: Vec::new(), labels: Vec::new(), actions: Vec::new() };
    let w = requested(tree_map, "width", width)?.unwrap_or(width);
    let h = requested(tree_map, "height", height)?.unwrap_or(height);
    if w != width || h != height {
        return fail(family, "the root must fill its size; move the frame onto a child");
    }
    let start = Inherit { opacity: 1.0, accent: false, foreground: ink(), alignment: "leading".into(), kind: None, action: false };
    compose.visit(&tree, Rect { x: 0.0, y: 0.0, w, h }, &start, true)?;
    if compose.labels.is_empty() {
        return fail(family, "include readable text, even if the device hides artwork");
    }
    // Keep readings above decoration. Order is stable inside each plane, so the surface used for
    // contrast is also the one behind the text on every device.
    let plane = |layer: &Value| match layer.text("type") {
        Some("action") => 2,
        Some("text") => 1,
        _ => 0,
    };
    let mut order: Vec<usize> = (0..compose.layers.len()).collect();
    order.sort_by_key(|i| plane(&compose.layers[*i]));
    let layers: Vec<Value> = order.iter().map(|i| compose.layers[*i].clone()).collect();
    let sources = order.iter().map(|i| compose.sources[*i].clone()).collect();
    Ok(Composed { face: json!({ "width": num(width), "height": num(height), "background": background, "layers": layers }), labels: compose.labels, sources })
}

/// What a layout and its data compile to.
pub struct Compiled {
    pub drawing: Value,
    pub items: Vec<Value>,
}

/// The drawing for every size the layout has, a fallback list of what it says, refused when a
/// reading cannot be read.
#[allow(clippy::result_large_err)] // the refusal is the whole answer, with the faces it can show
pub fn compile_widget(layout: &Value, data: &Value) -> std::result::Result<Compiled, Unreadable> {
    let mut faces = Map::new();
    let mut text: HashMap<&str, Vec<Label>> = HashMap::new();
    let mut sources: HashMap<&str, Vec<Option<String>>> = HashMap::new();
    let mut fallback: Vec<String> = Vec::new();
    for (family, ..) in BOXES {
        let Some(root) = layout.get(family) else { continue };
        let Composed { face, labels, sources: from } = compose(family, root, data)?;
        faces.insert(family.into(), face);
        let earlier = fallback.clone();
        for label in &labels {
            let words: String = label.layer.text("text").unwrap_or_default().chars().take(120).collect();
            if !earlier.contains(&words) && fallback.len() < 8 {
                fallback.push(words);
            }
        }
        text.insert(family, labels);
        sources.insert(family, from);
    }
    let drawing = json!({ "version": 1, "faces": faces });
    if js::stringify(&drawing).len() > 96 * 1024 {
        return Err(fail::<()>("layout", "keep the expanded drawings under 96 KiB; reduce repeats, icons or paths").unwrap_err().into());
    }
    check_contrast(&drawing, &text, &sources)?;
    Ok(Compiled { drawing, items: fallback.into_iter().map(|label| json!({ "label": label })).collect() })
}

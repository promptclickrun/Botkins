//! Pure drawing math the host checks and the phone serializes (`widget-geometry.mjs`): the size of
//! each widget, how a scene fits it, and where an icon sits among the artwork.

use bk_base::{Json, Map, Value, js, json::number as num_value};
use serde_json::json;

use crate::widget::round2;

/// The design box of each widget size, in the order the phone lists them.
pub const BOXES: [(&str, f64, f64); 5] =
    [("small", 160.0, 160.0), ("medium", 340.0, 160.0), ("large", 340.0, 340.0), ("extraLarge", 700.0, 340.0), ("tall", 340.0, 700.0)];

/// The sizes, in order.
pub fn families() -> impl Iterator<Item = &'static str> {
    BOXES.iter().map(|(name, ..)| *name)
}

/// The box of a size, or the medium one for a name no widget has.
pub fn widget_box(family: &str) -> (f64, f64) {
    BOXES.iter().find(|(name, ..)| *name == family).map_or((340.0, 160.0), |(_, w, h)| (*w, *h))
}

/// Whether the name is a size.
pub fn is_family(name: &str) -> bool {
    BOXES.iter().any(|(family, ..)| *family == name)
}

/// Where a scene lands in a box.
#[derive(Clone, Copy, Debug)]
pub struct Placement {
    pub scale: f64,
    pub x: f64,
    pub y: f64,
}

fn side_of(art: &Value) -> Option<&str> {
    art.at("reserve").text("side")
}

/// How a scene fits a box. A reserved subject must not grow into the text column when the launcher
/// changes aspect ratio.
pub fn art_layout(art: &Value, w: f64, h: f64) -> Placement {
    let (bw, bh) =
        art.at("box").as_array().map_or((0.0, 0.0), |b| (b.first().and_then(Value::as_f64).unwrap_or(0.0), b.get(1).and_then(Value::as_f64).unwrap_or(0.0)));
    let (sx, sy) = (w / bw, h / bh);
    let side = side_of(art);
    let protect = match side {
        Some("left" | "right") => sy > sx,
        Some("top" | "bottom") => sx > sy,
        _ => false,
    };
    let scale = if art.text("fit") == Some("contain") || protect { sx.min(sy) } else { sx.max(sy) };
    let anchor = if protect { side } else { art.text("anchor") };
    let (sw, sh) = (bw * scale, bh * scale);
    let x = match anchor {
        Some("left") => 0.0,
        Some("right") => w - sw,
        _ => (w - sw) / 2.0,
    };
    let y = match anchor {
        Some("top") => 0.0,
        Some("bottom") => h - sh,
        _ => (h - sh) / 2.0,
    };
    Placement { scale, x, y }
}

/// The scene drawn at a size: the size's own, else the base one, and nothing when that is empty.
pub fn scene_for_size(art: Option<&Value>, family: &str) -> Option<Value> {
    let art = art?.as_object()?;
    let selected = match art.get(family).filter(|_| is_family(family)).filter(|value| !value.is_null()) {
        Some(own) => own.clone(),
        None => Value::Object(art.iter().filter(|(key, _)| !is_family(key)).map(|(key, value)| (key.clone(), value.clone())).collect()),
    };
    let layers = !selected.at("layers").as_array().is_none_or(Vec::is_empty);
    (layers || selected.truthy("background") || selected.truthy("palette")).then_some(selected)
}

/// The scene with an icon placed among its layers, as the phone will draw it.
pub fn placed_artwork(art: Option<&Value>, icon: &Value, icon_paths: &[Value], family: &str, accent: &str) -> Value {
    let art = scene_for_size(art, family);
    let (w, h) = widget_box(family);
    let position = icon.text("position");
    let side = match position {
        Some("left") => "left",
        Some("right") => "right",
        _ => art.as_ref().and_then(side_of).unwrap_or("right"),
    };
    let vertical = side == "top" || side == "bottom";
    let ring = if position == Some("ring") { art.as_ref().and_then(|a| a.list("layers").iter().find(|l| l.text("type") == Some("ring"))) } else { None };
    // Fit the full scene before placing a glyph. Cover on a wide box clips side artwork on squares.
    let mut scene = match &art {
        Some(art) => {
            let anchor = art
                .at("reserve")
                .text("side")
                .map(str::to_owned)
                .or_else(|| if ring.is_some() { art.text("anchor").map(str::to_owned) } else { Some(side.to_owned()) });
            let mut scene = art.as_object().cloned().unwrap_or_default();
            scene.insert("fit".into(), json!("contain"));
            scene.insert("anchor".into(), anchor.map_or(Value::Null, Value::String));
            Value::Object(scene)
        }
        None => json!({ "box": [w, h], "anchor": side, "fit": "contain", "layers": [] }),
    };
    let Placement { x, y, scale } = art_layout(&scene, w, h);
    let extent = if vertical { h } else { w };
    let size_of = |fallback: f64| icon.number("size").unwrap_or(fallback);
    let width = size_of(64.0).min(extent * 0.25).min(if family == "small" { 40.0 } else { 96.0 });
    let inset = width / 2.0 + 10.0;
    let ring_at = |key: &str| ring.map_or(0.0, |r| r.number(key).unwrap_or(0.0));
    let cx = if ring.is_some() {
        ring_at("cx")
    } else {
        ((if vertical {
            w / 2.0
        } else if side == "left" {
            inset
        } else {
            w - inset
        }) - x)
            / scale
    };
    let cy = if ring.is_some() {
        ring_at("cy")
    } else {
        ((if !vertical {
            h / 2.0
        } else if side == "top" {
            inset
        } else {
            h - inset
        }) - y)
            / scale
    };
    let size = if ring.is_some() { (size_of(48.0) / scale).min(ring_at("r") * 1.2) } else { width / scale };
    let fill = icon.text("color").or_else(|| art.as_ref().and_then(|a| a.at("palette").text("accent"))).unwrap_or(accent);
    // Absolute MLQCZ commands alternate x and y in a 256-unit square.
    let paths = icon_paths.iter().map(|part| {
        let mut i = 0usize;
        let d = part.text("d").unwrap_or_default().split(' ').map(|token| {
            let n = js::parse_number(token);
            if !n.is_finite() {
                return token.to_owned();
            }
            let centre = if i % 2 == 1 { cy } else { cx };
            i += 1;
            js::number(round2(centre + (n - 128.0) * size / 256.0))
        });
        let mut layer = Map::new();
        layer.insert("type".into(), json!("path"));
        layer.insert("d".into(), Value::String(d.collect::<Vec<_>>().join(" ")));
        layer.insert("fill".into(), json!(fill));
        if let Some(opacity) = part.get("opacity") {
            layer.insert("opacity".into(), opacity.clone());
        }
        Value::Object(layer)
    });
    let reserve = if ring.is_some() {
        scene
            .get("reserve")
            .filter(|r| !r.is_null())
            .cloned()
            .unwrap_or_else(|| json!({ "side": if x + cx * scale < w / 2.0 { "left" } else { "right" }, "fraction": 0.4 }))
    } else {
        let kept = if side_of(&scene) == Some(side) { scene.at("reserve").number("fraction").unwrap_or(0.0) } else { 0.0 };
        json!({ "side": side, "fraction": num_value(((width + 14.0) / extent).max(kept)) })
    };
    let layers: Vec<Value> = scene.list("layers").iter().cloned().chain(paths).collect();
    let map = scene.as_object_mut().expect("a scene is an object");
    map.insert("reserve".into(), reserve);
    map.insert("layers".into(), Value::Array(layers));
    scene
}

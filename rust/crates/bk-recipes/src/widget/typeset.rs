//! Measures and sets a widget's text with the same local fonts the PNG proof uses (`widget-type.mjs`).
//! No browser, native dependency or access to the person's font library, including on Terminal Host.

use std::collections::HashMap;
use std::sync::OnceLock;

use bk_base::{Map, Result, Value, js};
use rustybuzz::{Face, Feature, UnicodeBuffer, ttf_parser::Tag};
use serde_json::json;

use crate::widget::marks::Rect;
use crate::widget::{choose, choose_flag, fail, num, number, object};

/// The four faces, in the order the measuring picks them: Open Sans regular and bold, Lora regular
/// and bold.
pub const FONTS: [&[u8]; 4] = [
    include_bytes!("../../data/fonts/OpenSans-Regular.ttf"),
    include_bytes!("../../data/fonts/OpenSans-Bold.ttf"),
    include_bytes!("../../data/fonts/Lora-Regular.ttf"),
    include_bytes!("../../data/fonts/Lora-Bold.ttf"),
];

fn faces() -> &'static [Face<'static>] {
    static FACES: OnceLock<Vec<Face<'static>>> = OnceLock::new();
    FACES.get_or_init(|| FONTS.iter().map(|bytes| Face::from_slice(bytes, 0).expect("the bundled fonts are valid")).collect())
}

/// What a text node asks for, checked.
pub struct Style {
    pub weight: i64,
    pub design: String,
    pub digits: bool,
    pub size: f64,
    pub line_limit: usize,
    pub minimum_scale: f64,
}

/// The font, lines and scale of a text node.
pub fn text_style(node: &Map) -> Result<Style> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let text = node.get("text").and_then(Value::as_str);
    if text.is_none_or(|t| js::trim(t).is_empty() || js::len(t) > 320) {
        return fail(&format!("{path}.text"), "use 1 to 320 visible characters");
    }
    let none = json!({});
    let font = object(
        Some(node.get("font").filter(|f| !f.is_null()).unwrap_or(&none)),
        &format!("{path}.font"),
        Some(&["size", "weight", "monospacedDigits", "design"]),
    )?;
    let or = |key: &str, default: Value| font.get(key).filter(|v| !v.is_null()).cloned().unwrap_or(default);
    let weight =
        choose(Some(&or("weight", json!(400))), &format!("{path}.font.weight"), &[json!(400), json!(500), json!(600), json!(700), json!(800), json!(900)])?
            .as_f64()
            .unwrap_or(400.0);
    let design = choose(
        Some(&or("design", json!("default"))),
        &format!("{path}.font.design"),
        &[json!("default"), json!("rounded"), json!("serif"), json!("monospaced")],
    )?
    .as_str()
    .unwrap_or("default")
    .to_owned();
    let digits = choose_flag(Some(&or("monospacedDigits", json!(false))), &format!("{path}.font.monospacedDigits"))?;
    let size = number(Some(&or("size", json!(14))), &format!("{path}.font.size"), 9.0, 160.0, false)?;
    let minimum_scale = number(Some(node.get("minimumScale").unwrap_or(&json!(0.8))), &format!("{path}.minimumScale"), 0.5, 1.0, false)?;
    let line_limit = number(Some(node.get("lineLimit").unwrap_or(&json!(1))), &format!("{path}.lineLimit"), 1.0, 6.0, true)?;
    Ok(Style { weight: weight as i64, design, digits, size, line_limit: line_limit as usize, minimum_scale })
}

/// The width of a text in ems, with room kept for native system-font differences and missing glyphs.
fn em(face: &Face<'_>, word: &str, digits: bool, monospaced: bool) -> f64 {
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(word);
    buffer.guess_segment_properties();
    let features: &[Feature] = if digits { &[Feature::new(Tag::from_bytes(b"tnum"), 1, ..)] } else { &[] };
    let shaped = rustybuzz::shape(face, features, buffer);
    let upem = f64::from(face.units_per_em());
    let advance: f64 =
        shaped.glyph_infos().iter().zip(shaped.glyph_positions()).map(|(info, at)| if info.glyph_id != 0 { f64::from(at.x_advance) / upem } else { 1.0 }).sum();
    1.035 * advance.max(if monospaced { word.chars().count() as f64 * 0.63 } else { 0.0 })
}

/// A text node set into its box: its lines, at the largest size that fits, as text layers.
pub fn typeset(node: &Map, rect: Rect, foreground: &Value, alignment: &str) -> Result<Vec<Value>> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let Style { weight, design, digits, size, line_limit, minimum_scale } = text_style(node)?;
    let face = &faces()[(if design == "serif" { 2 } else { 0 }) + usize::from(weight >= 600)];
    let monospaced = design == "monospaced";
    let mut widths: HashMap<String, f64> = HashMap::new();
    let mut width_of = |word: &str| *widths.entry(word.to_owned()).or_insert_with(|| em(face, word, digits, monospaced));
    let text = node.get("text").and_then(Value::as_str).unwrap_or_default();
    let words: Vec<&str> = js::trim(text).split(js::is_space).filter(|w| !w.is_empty()).collect();
    let share = match alignment {
        "center" => 0.5,
        "trailing" => 1.0,
        _ => 0.0,
    };
    let mut try_size = |pt: f64| -> Option<Vec<Value>> {
        let mut lines: Vec<String> = Vec::new();
        let mut used = 0.0;
        for word in &words {
            let width = width_of(word) * pt;
            if width > rect.w {
                return None;
            }
            let gap = width_of(" ") * pt;
            if lines.is_empty() || used + gap + width > rect.w {
                if lines.len() == line_limit {
                    return None;
                }
                lines.push((*word).to_owned());
                used = width;
            } else {
                let last = lines.last_mut()?;
                last.push(' ');
                last.push_str(word);
                used += gap + width;
            }
        }
        let h = pt * 1.2;
        if h * lines.len() as f64 > rect.h + 0.001 {
            return None;
        }
        let count = lines.len() as f64;
        Some(
            lines
                .iter()
                .enumerate()
                .map(|(i, line)| {
                    let w = width_of(line) * pt;
                    let mut layer = Map::new();
                    layer.insert("type".into(), json!("text"));
                    layer.insert("x".into(), num(rect.x + (rect.w - w) * share));
                    layer.insert("y".into(), num(rect.y + (rect.h - h * count) / 2.0 + i as f64 * h));
                    layer.insert("w".into(), num(w));
                    layer.insert("h".into(), num(h));
                    layer.insert("text".into(), json!(line));
                    layer.insert("fill".into(), foreground.clone());
                    layer.insert("fontSize".into(), num(pt));
                    layer.insert("weight".into(), json!(weight));
                    layer.insert("design".into(), json!(design));
                    layer.insert("align".into(), json!(alignment));
                    if digits {
                        layer.insert("monospacedDigits".into(), json!(true));
                    }
                    Value::Object(layer)
                })
                .collect(),
        )
    };
    if let Some(full) = try_size(size) {
        return Ok(full);
    }
    let (mut lo, mut hi) = (9f64.max(size * minimum_scale), size);
    let Some(mut best) = try_size(lo) else {
        return fail(
            path,
            &format!(
                "text cannot fit {}×{} at {} pt; shorten text, enlarge the frame or allow more lines",
                js::number(js::round(rect.w)),
                js::number(js::round(rect.h)),
                js::fixed(lo, 1)
            ),
        );
    };
    while hi - lo > 0.1 {
        let mid = (lo + hi) / 2.0;
        match try_size(mid) {
            Some(lines) => {
                best = lines;
                lo = mid;
            }
            None => hi = mid,
        }
    }
    Ok(best)
}

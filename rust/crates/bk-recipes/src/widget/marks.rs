//! Lowers charts, progress and icons to the same small path vocabulary as widget artwork, so a new
//! composition needs no new native branch for the subject matter (`widget-marks.mjs`).

use std::f64::consts::PI;
use std::io::Read;
use std::sync::LazyLock;

use base64::Engine as _;
use bk_base::{Json, Map, Result, Value, js};
use regex::Regex;
use serde_json::json;

use crate::util::js_regex;
use crate::widget::art::normalize_path_value;
use crate::widget::icons::Catalog;
use crate::widget::{choose_text, fail, given, num, number, object, round2};

/// The ways a color can differ.
pub const MODES: [&str; 3] = ["light", "dark", "tinted"];

const SAFE: f64 = 9_007_199_254_740_991.0;

/// A place on a face.
#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    /// The fields of a layer drawn there, in the order a layer lists them.
    pub fn layer(&self) -> Map {
        let mut layer = Map::new();
        for (key, value) in [("x", self.x), ("y", self.y), ("w", self.w), ("h", self.h)] {
            layer.insert(key.into(), num(value));
        }
        layer
    }
}

fn solid(color: Option<&Value>, path: &str) -> Result<()> {
    static SOLID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#[0-9a-fA-F]{6}$").expect("a fixed pattern"));
    if color.and_then(Value::as_str).is_some_and(|c| SOLID.is_match(c)) {
        return Ok(());
    }
    fail(path, "use a #rrggbb color or {light, dark, tinted} colors")
}

/// A `#rrggbb` color, or one for each of light, dark and tinted.
pub fn color(value: &Value, path: &str) -> Result<Value> {
    if value.is_string() {
        solid(Some(value), path)?;
    } else {
        let map = object(Some(value), path, Some(&MODES))?;
        for mode in MODES {
            solid(map.get(mode), path)?;
        }
    }
    Ok(value.clone())
}

/// A color, or a gradient of two to four of them.
pub fn paint(value: &Value, path: &str) -> Result<Value> {
    let Some(colors) = value.at("colors").as_array().filter(|_| value.is_object()) else { return color(value, path) };
    let map = object(Some(value), path, Some(&["colors", "angle"]))?;
    if colors.len() < 2 || colors.len() > 4 {
        return fail(path, "use two to four gradient colors");
    }
    let colors = colors.iter().map(|c| color(c, path)).collect::<Result<Vec<_>>>()?;
    let angle = number(Some(given(map, "angle").unwrap_or(&json!(90))), &format!("{path}.angle"), 0.0, 360.0, false)?;
    Ok(json!({ "colors": colors, "angle": num(angle) }))
}

/// Path data with every coordinate scaled from a square of `unit` to a width and a height.
fn scaled(d: &str, w: f64, h: f64, unit: f64) -> String {
    let mut i = 0usize;
    d.split(' ')
        .map(|token| {
            let n = js::parse_number(token);
            if !n.is_finite() {
                return token.to_owned();
            }
            let extent = if i % 2 == 1 { h } else { w };
            i += 1;
            js::number(round2(n / unit * extent))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn with(mut layer: Map, fields: impl IntoIterator<Item = (&'static str, Value)>) -> Value {
    for (key, value) in fields {
        layer.insert(key.into(), value);
    }
    Value::Object(layer)
}

fn path_mark(node: &Map, rect: Rect, ink: &Value) -> Result<Value> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let shape = choose_text(node.get("shape"), &format!("{path}.shape"), &["circle", "rect", "roundedRect", "capsule", "path"])?;
    let stroke = given(node, "stroke");
    let fill = if given(node, "fill").is_none() && stroke.is_some() { None } else { Some(paint(given(node, "fill").unwrap_or(ink), &format!("{path}.fill"))?) };
    let radius = if shape == "capsule" {
        rect.w.min(rect.h) / 2.0
    } else {
        given(node, "cornerRadius").and_then(Value::as_f64).unwrap_or(if shape == "roundedRect" { 8.0 } else { 0.0 })
    };
    if shape != "path" {
        if stroke.is_some() || given(node, "strokeWidth").is_some() || given(node, "d").is_some() {
            return fail(path, "use d and stroke only with shape path");
        }
        return Ok(with(
            rect.layer(),
            [("type", json!(if shape == "circle" { "circle" } else { "rect" })), ("radius", num(radius)), ("fill", fill.unwrap_or(Value::Null))],
        ));
    }
    let normalized = normalize_path_value(node.get("d"), &format!("{path}.d"))?;
    // Command letters read as NaN and must pass, as `Number(t) < 0 || Number(t) > 100` lets them; a range test would refuse them.
    #[allow(clippy::manual_range_contains)]
    let outside = normalized.d.split(' ').any(|t| {
        let n = js::parse_number(t);
        n < 0.0 || n > 100.0
    });
    if outside {
        return fail(&format!("{path}.d"), "keep the path and control points in the 0 to 100 box");
    }
    if !normalized.d.contains(['L', 'C', 'Q']) {
        return fail(&format!("{path}.d"), "draw a line or curve after the initial move");
    }
    let mut fields = vec![("type", json!("path")), ("d", json!(scaled(&normalized.d, rect.w, rect.h, 100.0)))];
    if let Some(fill) = fill {
        fields.push(("fill", fill));
    }
    if let Some(stroke) = stroke {
        fields.push(("stroke", color(stroke, &format!("{path}.stroke"))?));
        fields.push(("strokeWidth", num(number(Some(given(node, "strokeWidth").unwrap_or(&json!(2))), &format!("{path}.strokeWidth"), 0.25, 40.0, false)?)));
    }
    Ok(with(rect.layer(), fields))
}

fn icon(node: &Map, rect: Rect, ink: &Value) -> Result<Vec<Value>> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let catalog = Catalog::get();
    let weight_name = given(node, "weight").cloned().unwrap_or_else(|| json!("regular"));
    let weights: Vec<&str> = catalog.weights.iter().map(String::as_str).collect();
    let weight = choose_text(Some(&weight_name), &format!("{path}.weight"), &weights)?;
    static SYMBOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9.]{1,80}$").expect("a fixed pattern"));
    let symbol = given(node, "symbol");
    if symbol.is_some_and(|s| !s.as_str().is_some_and(|s| SYMBOL.is_match(s))) {
        return fail(&format!("{path}.symbol"), "use an SF Symbol name");
    }
    let parts = match node.get("name").and_then(Value::as_str) {
        Some(name) => catalog.paths(name, weight)?,
        None => Vec::new(),
    };
    if parts.is_empty() {
        return fail(&format!("{path}.name"), "choose a Phosphor icon name, including as a fallback for SF Symbols");
    }
    let side = rect.w.min(rect.h);
    let square = Rect { x: rect.x + (rect.w - side) / 2.0, y: rect.y + (rect.h - side) / 2.0, w: side, h: side };
    let layers: Vec<(String, Option<Value>)> = parts
        .iter()
        .map(|p| (scaled(p.text("d").unwrap_or_default(), side, side, 256.0), p.get("opacity").filter(|o| bk_base::json::truthy(o)).cloned()))
        .collect();
    if let Some(symbol) = symbol {
        let d = layers.iter().map(|(d, _)| d.as_str()).collect::<Vec<_>>().join(" ");
        return Ok(vec![with(square.layer(), [("type", json!("path")), ("fill", ink.clone()), ("symbol", symbol.clone()), ("d", json!(d))])]);
    }
    Ok(layers
        .into_iter()
        .map(|(d, opacity)| {
            let mut fields = vec![("type", json!("path")), ("fill", ink.clone()), ("d", json!(d))];
            fields.extend(opacity.map(|o| ("opacity", o)));
            with(square.layer(), fields)
        })
        .collect())
}

fn gauge(node: &Map, rect: Rect, ink: &Value) -> Result<Vec<Value>> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let bar = node.get("type").and_then(Value::as_str) == Some("Bar");
    let max = number(Some(given(node, "max").unwrap_or(&json!(100))), &format!("{path}.max"), 0.001, SAFE, false)?;
    let share = (number(node.get("value"), &format!("{path}.value"), 0.0, SAFE, false)? / max).min(1.0);
    let span = rect.w.min(rect.h);
    let default = if bar { 9f64.min(span) } else { span * 0.095 };
    let thickness =
        number(Some(given(node, "thickness").unwrap_or(&num(default))), &format!("{path}.thickness"), 0.25, if bar { span } else { span / 2.0 }, false)?;
    let fill = paint(given(node, "fill").unwrap_or(ink), &format!("{path}.fill"))?;
    let track = match given(node, "track") {
        None => vec![("fill", fill.clone()), ("opacity", json!(0.16))],
        Some(track) => vec![("fill", color(track, &format!("{path}.track"))?)],
    };
    if bar {
        let mut base = rect.layer();
        base.insert("type".into(), json!("rect"));
        base.insert("radius".into(), num(thickness / 2.0));
        base.insert("y".into(), num(rect.y + (rect.h - thickness) / 2.0));
        base.insert("h".into(), num(thickness));
        let mut out = vec![with(base.clone(), track)];
        if share != 0.0 {
            out.push(with(base, [("fill", fill), ("w", num(rect.w * share))]));
        }
        return Ok(out);
    }
    // A filled annular sector also supports a gradient. Do not synthesize an epsilon arc for zero,
    // or let the coincident endpoints erase a full ring.
    let ring = |fraction: f64| -> Map {
        let r = span / 2.0;
        let inner = r - thickness;
        let point = |a: f64, radius: f64| format!("{} {}", js::number(round2(r + radius * a.sin())), js::number(round2(r - radius * a.cos())));
        let a = fraction * PI * 2.0;
        let mut stops = vec![0.0];
        stops.extend([0.5, 1.0, 1.5].iter().map(|n| n * PI).filter(|n| *n < a));
        stops.push(a);
        let arc = |radius: f64, angles: &[f64]| -> String {
            angles[1..]
                .iter()
                .enumerate()
                .map(|(i, end)| {
                    let start = angles[i];
                    let k = 4.0 / 3.0 * ((end - start) / 4.0).tan();
                    let control = |t: f64, sign: f64| {
                        format!(
                            "{} {}",
                            js::number(round2(r + radius * (t.sin() + sign * k * t.cos()))),
                            js::number(round2(r - radius * (t.cos() - sign * k * t.sin())))
                        )
                    };
                    format!("C {} {} {}", control(start, 1.0), control(*end, -1.0), point(*end, radius))
                })
                .collect::<Vec<_>>()
                .join(" ")
        };
        let outer = arc(r, &stops);
        stops.reverse();
        let back = if inner != 0.0 { format!(" {}", arc(inner, &stops)) } else { String::new() };
        let d = format!("M {} {outer} L {}{back} Z", point(0.0, r), point(a, inner));
        let mut layer = Map::new();
        for (key, value) in [("x", rect.x + (rect.w - span) / 2.0), ("y", rect.y + (rect.h - span) / 2.0), ("w", span), ("h", span)] {
            layer.insert(key.into(), num(value));
        }
        layer.insert("type".into(), json!("path"));
        layer.insert("d".into(), json!(d));
        layer
    };
    let mut out = vec![with(ring(1.0), track)];
    if share != 0.0 {
        out.push(with(ring(share), [("fill", fill)]));
    }
    Ok(out)
}

fn plot(node: &Map, rect: Rect, ink: &Value) -> Result<Vec<Value>> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let style = choose_text(node.get("style"), &format!("{path}.style"), &["line", "area", "bar"])?;
    let values: Option<Vec<f64>> = node
        .get("values")
        .and_then(Value::as_array)
        .filter(|v| (2..=40).contains(&v.len()))
        .and_then(|v| v.iter().map(|n| n.as_f64().filter(|n| n.is_finite() && n.abs() <= SAFE)).collect());
    let Some(values) = values else { return fail(&format!("{path}.values"), "use 2 to 40 finite numbers") };
    let fill = color(given(node, "fill").unwrap_or(ink), &format!("{path}.fill"))?;
    let stroke_width = number(Some(given(node, "thickness").unwrap_or(&json!(2))), &format!("{path}.thickness"), 0.25, 24f64.min(rect.w).min(rect.h), false)?;
    let bar = style == "bar";
    let low = values.iter().copied().fold(if bar { 0.0 } else { f64::INFINITY }, f64::min);
    let high = values.iter().copied().fold(if bar { 0.0 } else { f64::NEG_INFINITY }, f64::max);
    let y = |v: f64| if high == low { rect.h / 2.0 } else { stroke_width / 2.0 + (rect.h - stroke_width) * (high - v) / (high - low) };
    if bar {
        let pitch = rect.w / values.len() as f64;
        return Ok(values
            .iter()
            .enumerate()
            .map(|(i, v)| {
                let mut layer = Map::new();
                layer.insert("type".into(), json!("rect"));
                layer.insert("fill".into(), fill.clone());
                layer.insert("radius".into(), num((pitch * 0.2).min(2.0)));
                layer.insert("x".into(), num(rect.x + (i as f64 + 0.12) * pitch));
                layer.insert("w".into(), num(pitch * 0.76));
                layer.insert("y".into(), num(rect.y + y(0.0).min(y(*v))));
                layer.insert("h".into(), num(0.1f64.max((y(0.0) - y(*v)).abs())));
                Value::Object(layer)
            })
            .collect());
    }
    let d = values
        .iter()
        .enumerate()
        .map(|(i, v)| {
            format!(
                "{} {} {}",
                if i > 0 { 'L' } else { 'M' },
                js::number(round2(stroke_width / 2.0 + i as f64 * (rect.w - stroke_width) / (values.len() as f64 - 1.0))),
                js::number(round2(y(*v)))
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    let line = with(rect.layer(), [("type", json!("path")), ("d", json!(d)), ("stroke", fill.clone()), ("strokeWidth", num(stroke_width))]);
    if style == "area" {
        let closed = format!(
            "{d} L {} {} L {} {} Z",
            js::number(round2(rect.w - stroke_width / 2.0)),
            js::number(rect.h),
            js::number(round2(stroke_width / 2.0)),
            js::number(rect.h)
        );
        return Ok(vec![with(rect.layer(), [("type", json!("path")), ("fill", fill), ("opacity", json!(0.2)), ("d", json!(closed))]), line]);
    }
    Ok(vec![line])
}

/// Only small, self-contained PNGs. Check dimensions and bound inflation before any of the system
/// codecs sees a picture. No animated frames or embedded profiles.
fn image(node: &Map, rect: Rect) -> Result<Value> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    let bad = || fail::<()>(&format!("{path}.src"), "use a static PNG data URI up to 12 KiB and 256×256").unwrap_err();
    static DATA: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^data:image/png;base64,[\w+/]+={0,2}$", false));
    let src = match node.get("src").and_then(Value::as_str) {
        Some(src) if DATA.is_match(src) => src,
        _ => return Err(bad()),
    };
    let encoded = &src[22..];
    let engine = base64::engine::general_purpose::STANDARD;
    let bytes = engine.decode(encoded).map_err(|_| bad())?;
    if engine.encode(&bytes) != encoded || bytes.len() > 12288 || bytes.len() < 45 || bytes[..8] != [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] {
        return Err(bad());
    }
    let be = |at: usize| u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let (width, height) = (be(16), be(20));
    let channels = match bytes[25] {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => 0,
    };
    let depths: &[u8] = match bytes[25] {
        3 => &[1, 2, 4, 8],
        0 => &[1, 2, 4, 8, 16],
        _ => &[8, 16],
    };
    if width == 0
        || height == 0
        || width > 256
        || height > 256
        || bytes[26] != 0
        || bytes[27] != 0
        || bytes[28] != 0
        || channels == 0
        || !depths.contains(&bytes[24])
    {
        return Err(bad());
    }
    let mut parts: Vec<&[u8]> = Vec::new();
    let mut end = false;
    let mut i = 8;
    while i < bytes.len() {
        if end || i + 12 > bytes.len() {
            return Err(bad());
        }
        let length = be(i) as usize;
        let next = i + 12 + length;
        let kind = &bytes[i + 4..i + 8];
        if next > bytes.len() || crc32fast::hash(&bytes[i + 4..next - 4]) != be(next - 4) {
            return Err(bad());
        }
        let allowed = if i == 8 {
            kind == b"IHDR" && length == 13
        } else {
            [&b"PLTE"[..], b"tRNS", b"IDAT", b"IEND", b"sRGB", b"gAMA", b"pHYs", b"cHRM"].contains(&kind)
        };
        if !allowed {
            return Err(bad());
        }
        if kind == b"IDAT" {
            parts.push(&bytes[i + 8..next - 4]);
        }
        end = kind == b"IEND" && length == 0;
        i = next;
    }
    if !end || parts.is_empty() {
        return Err(bad());
    }
    let stride = (width as usize * channels * usize::from(bytes[24])).div_ceil(8) + 1;
    let limit = stride * height as usize;
    let mut pixels = Vec::with_capacity(limit + 1);
    let joined = parts.concat();
    if flate2::read::ZlibDecoder::new(joined.as_slice()).take(limit as u64 + 1).read_to_end(&mut pixels).is_err() || pixels.len() != limit {
        return Err(bad());
    }
    if (0..height as usize).any(|row| pixels[row * stride] > 4) {
        return Err(bad());
    }
    let label = accessible_label(node.get("label"), path)?;
    Ok(with(rect.layer(), [("type", json!("image")), ("src", json!(src)), ("label", json!(label))]))
}

/// A short label a screen reader says.
pub fn accessible_label(label: Option<&Value>, path: &str) -> Result<String> {
    match label.and_then(Value::as_str) {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= 80 => Ok(text.to_owned()),
        _ => fail(&format!("{path}.label"), "supply a short accessible label"),
    }
}

/// The layers a leaf node draws in its box.
pub fn marks(node: &Map, rect: Rect, ink: &Value, horizontal_parent: bool) -> Result<Vec<Value>> {
    let path = node.get("path").and_then(Value::as_str).unwrap_or_default();
    match node.get("type").and_then(Value::as_str).unwrap_or_default() {
        "Icon" => icon(node, rect, ink),
        "Image" => Ok(vec![image(node, rect)?]),
        "Shape" => Ok(vec![path_mark(node, rect, ink)?]),
        "Ring" | "Gauge" | "Bar" => gauge(node, rect, ink),
        "Chart" => plot(node, rect, ink),
        "Divider" => {
            let t = number(
                Some(given(node, "thickness").unwrap_or(&json!(1))),
                &format!("{path}.thickness"),
                0.1,
                if horizontal_parent { rect.w } else { rect.h },
                false,
            )?;
            let mut layer = rect.layer();
            layer.insert("type".into(), json!("rect"));
            layer.insert("fill".into(), ink.clone());
            if horizontal_parent {
                layer.insert("x".into(), num(rect.x + (rect.w - t) / 2.0));
                layer.insert("w".into(), num(t));
            } else {
                layer.insert("y".into(), num(rect.y + (rect.h - t) / 2.0));
                layer.insert("h".into(), num(t));
            }
            Ok(vec![Value::Object(layer)])
        }
        "Spacer" => Ok(Vec::new()),
        _ => fail(path, "expected a drawing primitive"),
    }
}

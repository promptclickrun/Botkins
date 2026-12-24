//! Custom artwork for a saved Home Screen widget (`widget-art.mjs`). A bot describes a vector scene
//! as data: a palette, a background and up to 48 layers (rect, circle, path, text, ring). The host
//! checks every field and rewrites each path into five absolute commands (M L C Q Z), so the phone
//! renderers and the chat previews parse one small grammar and draw the same picture. Nothing in
//! it runs code or loads a URL.

use std::f64::consts::PI;
use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js, json};
use regex::Regex;

use crate::widget::geometry::{self, BOXES};
use crate::widget::{num, round2};

const LAYERS: usize = 48;
const SEGMENTS: usize = 600;
const PATH_SEGMENTS: usize = 300;
const PATH_CHARS: usize = 6000;
const BYTES: usize = 12_288;
const GLYPHS: usize = 8;
const BOX_MAX: f64 = 2000.0;
const BOX_MIN: f64 = 64.0;
const COORD: f64 = 4000.0;
const BLUR: f64 = 24.0;
const RADIUS: f64 = 4000.0;
const SAFE: f64 = 9_007_199_254_740_991.0;

const SIDES: [&str; 4] = ["left", "right", "top", "bottom"];
const ANCHORS: [&str; 5] = ["center", "left", "right", "top", "bottom"];
const COMMON: [&str; 6] = ["type", "fill", "stroke", "width", "opacity", "blur"];

fn keys_of(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "rect" => &["x", "y", "w", "h", "r"],
        "circle" => &["cx", "cy", "r"],
        "path" => &["d"],
        "text" => &["text", "x", "y", "size", "weight"],
        "ring" => &["cx", "cy", "r", "value", "max", "bind", "track"],
        _ => return None,
    })
}

fn fail<T>(message: &str) -> Result<T> {
    Err(Error::new(format!("Widget art: {message}")))
}

fn number(value: Option<&Value>, field: &str, min: f64, max: f64) -> Result<f64> {
    match value {
        Some(Value::Number(n)) if n.as_f64().is_some_and(|n| n.is_finite() && n >= min && n <= max) => Ok(round2(n.as_f64().unwrap_or(0.0))),
        _ => fail(&format!("{field} must be a number from {} to {}.", js::number(min), js::number(max))),
    }
}

fn coord(value: Option<&Value>, field: &str) -> Result<f64> {
    number(value, field, -COORD, COORD)
}

fn color(value: Option<&Value>, field: &str, solid: bool) -> Result<String> {
    static HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$").expect("a fixed pattern"));
    static SOLID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#[0-9a-fA-F]{6}$").expect("a fixed pattern"));
    match value.and_then(Value::as_str) {
        Some(text) if (if solid { &SOLID } else { &HEX }).is_match(text) => Ok(text.to_ascii_lowercase()),
        _ => fail(&format!("{field} must be a {} color.", if solid { "#rrggbb" } else { "#rrggbb or #rrggbbaa" })),
    }
}

/// A color, or a linear gradient of 2 to 4 colors across the shape's bounds (0° left to right, 90°
/// top to bottom).
fn paint(value: Option<&Value>, field: &str) -> Result<Value> {
    if let Some(Value::String(_)) = value {
        return Ok(Value::String(color(value, field, false)?));
    }
    let Some(map) = value.and_then(Value::as_object).filter(|m| m.keys().all(|k| k == "colors" || k == "angle")) else {
        return fail(&format!("{field} must be a color or {{ colors, angle }}."));
    };
    let Some(colors) = map.get("colors").and_then(Value::as_array).filter(|c| (2..=4).contains(&c.len())) else {
        return fail(&format!("{field} gradient needs 2 to 4 colors."));
    };
    let colors =
        colors.iter().enumerate().map(|(i, c)| color(Some(c), &format!("{field}.colors[{i}]"), false).map(Value::String)).collect::<Result<Vec<_>>>()?;
    let angle = match map.get("angle").filter(|a| !a.is_null()) {
        Some(angle) => number(Some(angle), &format!("{field}.angle"), 0.0, 360.0)?,
        None => 90.0,
    };
    Ok(json!({ "colors": colors, "angle": num(angle) }))
}

/// Reads SVG path data (every command, relative or absolute) one token at a time, so arc flags
/// written without separators ("a5 5 0 0110 10") read as the single digits SVG says they are.
struct Scanner<'a> {
    d: Vec<char>,
    pos: usize,
    field: &'a str,
}

impl Scanner<'_> {
    fn space(&mut self) {
        while self.pos < self.d.len() && (js::is_space(self.d[self.pos]) || self.d[self.pos] == ',') {
            self.pos += 1;
        }
    }

    fn done(&mut self) -> bool {
        self.space();
        self.pos >= self.d.len()
    }

    fn command(&mut self) -> Result<Option<char>> {
        self.space();
        match self.d.get(self.pos) {
            Some(c) if "MmLlHhVvCcSsQqTtAaZz".contains(*c) => {
                self.pos += 1;
                Ok(Some(*c))
            }
            Some(c) if !(c.is_ascii_digit() || matches!(c, '-' | '+' | '.')) => fail(&format!("{} has an unknown character.", self.field)),
            _ => Ok(None),
        }
    }

    fn number(&mut self) -> Result<f64> {
        self.space();
        let window: Vec<char> = self.d[self.pos.min(self.d.len())..].iter().take(64).copied().collect();
        let digits = |from: usize| window[from..].iter().take_while(|c| c.is_ascii_digit()).count();
        let mut at = usize::from(matches!(window.first(), Some('-' | '+')));
        if digits(at) > 0 {
            at += digits(at);
            if window.get(at) == Some(&'.') {
                at += 1;
                at += digits(at);
            }
        } else if window.get(at) == Some(&'.') && digits(at + 1) > 0 {
            at += 1 + digits(at + 1);
        } else {
            return fail(&format!("{} has a command with missing numbers.", self.field));
        }
        if matches!(window.get(at), Some('e' | 'E')) {
            let sign = usize::from(matches!(window.get(at + 1), Some('-' | '+')));
            if digits(at + 1 + sign) > 0 {
                at += 1 + sign + digits(at + 1 + sign);
            }
        }
        self.pos += at;
        let n = js::parse_number(&window[..at].iter().collect::<String>());
        if !n.is_finite() {
            return fail(&format!("{} goes out of range.", self.field));
        }
        Ok(n)
    }

    fn flag(&mut self) -> Result<f64> {
        self.space();
        match self.d.get(self.pos) {
            Some('0') => {
                self.pos += 1;
                Ok(0.0)
            }
            Some('1') => {
                self.pos += 1;
                Ok(1.0)
            }
            _ => fail(&format!("{} arc flags must be 0 or 1.", self.field)),
        }
    }
}

type Segment = (char, Vec<f64>);

/// An SVG arc as cubic Béziers (SVG 1.1 implementation notes, F.6.5). The arguments are the ones the
/// `A` command has, so they stay apart.
#[allow(clippy::too_many_arguments)]
fn arc(x1: f64, y1: f64, rx: f64, ry: f64, phi: f64, large: bool, sweep: bool, x2: f64, y2: f64) -> Vec<Segment> {
    if x1 == x2 && y1 == y2 {
        return Vec::new();
    }
    let (mut rx, mut ry) = (rx.abs().min(RADIUS), ry.abs().min(RADIUS));
    if rx == 0.0 || ry == 0.0 {
        return vec![('L', vec![x2, y2])];
    }
    let r = phi * PI / 180.0;
    let (cos, sin) = (r.cos(), r.sin());
    let (dx, dy) = ((x1 - x2) / 2.0, (y1 - y2) / 2.0);
    let (px, py) = (cos * dx + sin * dy, -sin * dx + cos * dy);
    let lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
    if lambda > 1.0 {
        rx *= lambda.sqrt();
        ry *= lambda.sqrt();
    }
    let sign = if large == sweep { -1.0 } else { 1.0 };
    let top = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
    let co = sign * (top / (rx * rx * py * py + ry * ry * px * px)).max(0.0).sqrt();
    let (cxp, cyp) = ((co * rx * py) / ry, (-co * ry * px) / rx);
    let (cx, cy) = (cos * cxp - sin * cyp + (x1 + x2) / 2.0, sin * cxp + cos * cyp + (y1 + y2) / 2.0);
    let angle = |ux: f64, uy: f64, vx: f64, vy: f64| (ux * vy - uy * vx).atan2(ux * vx + uy * vy);
    let t1 = angle(1.0, 0.0, (px - cxp) / rx, (py - cyp) / ry);
    let mut dt = angle((px - cxp) / rx, (py - cyp) / ry, (-px - cxp) / rx, (-py - cyp) / ry);
    if !sweep && dt > 0.0 {
        dt -= 2.0 * PI;
    }
    if sweep && dt < 0.0 {
        dt += 2.0 * PI;
    }
    let n = (dt.abs() / (PI / 2.0)).ceil();
    // Degenerate geometry (tiny radii against a long chord) can leave no usable angle: draw a line.
    if !n.is_finite() || !(1.0..=4.0).contains(&n) || ![cx, cy, t1, dt].iter().all(|v| v.is_finite()) {
        return vec![('L', vec![x2, y2])];
    }
    let step = dt / n;
    let k = (4.0 / 3.0) * (step / 4.0).tan();
    let point = |t: f64| (cx + rx * t.cos() * cos - ry * t.sin() * sin, cy + rx * t.cos() * sin + ry * t.sin() * cos);
    let deriv = |t: f64| (-rx * t.sin() * cos - ry * t.cos() * sin, -rx * t.sin() * sin + ry * t.cos() * cos);
    (0..n as usize)
        .map(|i| {
            let a = t1 + i as f64 * step;
            let b = a + step;
            let ((ax, ay), (bx, by), (dax, day), (dbx, dby)) = (point(a), point(b), deriv(a), deriv(b));
            ('C', vec![ax + k * dax, ay + k * day, bx - k * dbx, by - k * dby, bx, by])
        })
        .collect()
}

/// Path data in the small grammar: absolute M, L, C, Q and Z, numbers rounded and space-separated.
pub struct Path {
    pub d: String,
    pub segments: usize,
}

/// A path as the value of a field: text, up to 6000 characters.
pub fn normalize_path_value(d: Option<&Value>, field: &str) -> Result<Path> {
    match d.and_then(Value::as_str) {
        Some(text) => normalize_path(text, field),
        None => fail(&format!("{field} must be SVG path data up to {PATH_CHARS} characters.")),
    }
}

/// Path data rewritten into the small grammar, with its number of segments.
pub fn normalize_path(d: &str, field: &str) -> Result<Path> {
    if js::trim(d).is_empty() || js::len(d) > PATH_CHARS {
        return fail(&format!("{field} must be SVG path data up to {PATH_CHARS} characters."));
    }
    let mut read = Scanner { d: d.chars().collect(), pos: 0, field };
    let mut out: Vec<Segment> = Vec::new();
    let mut cmd: Option<char> = None;
    let (mut x, mut y, mut sx, mut sy, mut cx, mut cy, mut qx, mut qy) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    let mut last = ' ';
    while !read.done() {
        match read.command()? {
            Some(next) => cmd = Some(next),
            None if matches!(cmd, None | Some('Z' | 'z')) => return fail(&format!("{field} must start with M.")),
            None => {}
        }
        let c = cmd.unwrap_or('M');
        if out.is_empty() && !matches!(c, 'M' | 'm') {
            return fail(&format!("{field} must start with M."));
        }
        let rel = c.is_ascii_lowercase();
        let (ox, oy) = if rel { (x, y) } else { (0.0, 0.0) };
        match c.to_ascii_uppercase() {
            'M' => {
                let (a, b) = (read.number()?, read.number()?);
                (x, y) = (ox + a, oy + b);
                (sx, sy) = (x, y);
                out.push(('M', vec![x, y]));
                cmd = Some(if rel { 'l' } else { 'L' });
                last = 'M';
            }
            'L' => {
                let (a, b) = (read.number()?, read.number()?);
                (x, y) = (ox + a, oy + b);
                out.push(('L', vec![x, y]));
                last = ' ';
            }
            'H' => {
                x = (if rel { x } else { 0.0 }) + read.number()?;
                out.push(('L', vec![x, y]));
                last = ' ';
            }
            'V' => {
                y = (if rel { y } else { 0.0 }) + read.number()?;
                out.push(('L', vec![x, y]));
                last = ' ';
            }
            'C' => {
                let n: Vec<f64> = (0..6).map(|_| read.number()).collect::<Result<_>>()?;
                out.push(('C', vec![ox + n[0], oy + n[1], ox + n[2], oy + n[3], ox + n[4], oy + n[5]]));
                (cx, cy, x, y) = (ox + n[2], oy + n[3], ox + n[4], oy + n[5]);
                last = 'C';
            }
            'S' => {
                let n: Vec<f64> = (0..4).map(|_| read.number()).collect::<Result<_>>()?;
                let (a, b) = if last == 'C' { (2.0 * x - cx, 2.0 * y - cy) } else { (x, y) };
                out.push(('C', vec![a, b, ox + n[0], oy + n[1], ox + n[2], oy + n[3]]));
                (cx, cy, x, y) = (ox + n[0], oy + n[1], ox + n[2], oy + n[3]);
                last = 'C';
            }
            'Q' => {
                let n: Vec<f64> = (0..4).map(|_| read.number()).collect::<Result<_>>()?;
                out.push(('Q', vec![ox + n[0], oy + n[1], ox + n[2], oy + n[3]]));
                (qx, qy, x, y) = (ox + n[0], oy + n[1], ox + n[2], oy + n[3]);
                last = 'Q';
            }
            'T' => {
                let (f, g) = (read.number()?, read.number()?);
                (qx, qy) = if last == 'Q' { (2.0 * x - qx, 2.0 * y - qy) } else { (x, y) };
                out.push(('Q', vec![qx, qy, ox + f, oy + g]));
                (x, y) = (ox + f, oy + g);
                last = 'Q';
            }
            'A' => {
                let (rx, ry, phi) = (read.number()?, read.number()?, read.number()?);
                let (large, sweep) = (read.flag()?, read.flag()?);
                let (f, g) = (read.number()?, read.number()?);
                out.extend(arc(x, y, rx, ry, phi, large != 0.0, sweep != 0.0, ox + f, oy + g));
                (x, y) = (ox + f, oy + g);
                last = ' ';
            }
            _ => {
                out.push(('Z', Vec::new()));
                (x, y) = (sx, sy);
                cmd = None;
                last = ' ';
            }
        }
        if out.len() > PATH_SEGMENTS {
            return fail(&format!("{field} has more than {PATH_SEGMENTS} segments."));
        }
    }
    if out.iter().any(|(_, values)| values.iter().any(|n| !n.is_finite() || n.abs() > COORD)) {
        return fail(&format!("{field} goes out of range."));
    }
    let d = out
        .iter()
        .map(|(c, values)| std::iter::once(c.to_string()).chain(values.iter().map(|n| js::number(round2(*n)))).collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(Path { d, segments: out.len() })
}

fn keys_in<'a>(raw: &'a Map, allowed: &[&str]) -> Option<&'a str> {
    crate::util::entries(raw).into_iter().map(|(k, _)| k.as_str()).find(|k| !allowed.contains(k))
}

fn given<'a>(raw: &'a Map, key: &str) -> Option<&'a Value> {
    raw.get(key).filter(|v| !v.is_null())
}

fn layer(raw: &Value, index: usize, kind: &str) -> Result<(Value, usize)> {
    let field = format!("layers[{index}]");
    let (Some(map), Some(own)) = (raw.as_object(), raw.text("type").and_then(keys_of)) else {
        return fail(&format!("{field}.type must be rect, circle, path, text or ring."));
    };
    let allowed: Vec<&str> = COMMON.iter().chain(own).copied().collect();
    if let Some(extra) = keys_in(map, &allowed) {
        return fail(&format!("{field} has an unknown field \"{extra}\"."));
    }
    let kind_of = raw.text("type").unwrap_or_default();
    let mut out = Map::new();
    out.insert("type".into(), Value::String(kind_of.into()));
    let mut segments = 1;
    let put = |out: &mut Map, key: &str, n: f64| {
        out.insert(key.into(), num(n));
    };
    let at = |key: &str| format!("{field}.{key}");
    match kind_of {
        "rect" => {
            put(&mut out, "x", coord(map.get("x"), &at("x"))?);
            put(&mut out, "y", coord(map.get("y"), &at("y"))?);
            put(&mut out, "w", number(map.get("w"), &at("w"), 0.0, COORD)?);
            put(&mut out, "h", number(map.get("h"), &at("h"), 0.0, COORD)?);
            if let Some(r) = given(map, "r") {
                put(&mut out, "r", number(Some(r), &at("r"), 0.0, COORD)?);
            }
        }
        "circle" => {
            put(&mut out, "cx", coord(map.get("cx"), &at("cx"))?);
            put(&mut out, "cy", coord(map.get("cy"), &at("cy"))?);
            put(&mut out, "r", number(map.get("r"), &at("r"), 0.0, COORD)?);
        }
        "path" => {
            let path = normalize_path_value(map.get("d"), &at("d"))?;
            out.insert("d".into(), Value::String(path.d));
            segments = path.segments;
        }
        "text" => {
            let text = raw.text("text").map(js::trim).unwrap_or_default();
            static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").expect("a fixed pattern"));
            let joined = text.replace(['\u{200d}', '\u{fe0f}'], "");
            if text.is_empty() || text.contains(['\u{fffe}', '\u{ffff}']) || text.chars().count() > GLYPHS || HIDDEN.is_match(&joined) {
                return fail(&format!("{field}.text must be 1 to {GLYPHS} visible characters, such as an emoji."));
            }
            out.insert("text".into(), Value::String(text.into()));
            put(&mut out, "x", coord(map.get("x"), &at("x"))?);
            put(&mut out, "y", coord(map.get("y"), &at("y"))?);
            put(&mut out, "size", number(map.get("size"), &at("size"), 1.0, 1000.0)?);
            if let Some(weight) = given(map, "weight") {
                if !matches!(weight.as_str(), Some("regular" | "bold")) {
                    return fail(&format!("{field}.weight must be regular or bold."));
                }
                out.insert("weight".into(), weight.clone());
            }
        }
        _ => {
            put(&mut out, "cx", coord(map.get("cx"), &at("cx"))?);
            put(&mut out, "cy", coord(map.get("cy"), &at("cy"))?);
            put(&mut out, "r", number(map.get("r"), &at("r"), 0.0, COORD)?);
            let max = match given(map, "max") {
                Some(max) => number(Some(max), &at("max"), 0.01, SAFE)?,
                None => 100.0,
            };
            put(&mut out, "max", max);
            if let Some(bind) = given(map, "bind") {
                if bind.as_str() != Some("first") {
                    return fail(&format!("{field}.bind must be \"first\" (the first item's value)."));
                }
                if kind != "metric" && kind != "list" {
                    return fail(&format!("{field}.bind needs a metric or list widget."));
                }
                out.insert("bind".into(), Value::String("first".into()));
            }
            if let Some(value) = given(map, "value") {
                put(&mut out, "value", number(Some(value), &at("value"), -SAFE, SAFE)?);
            }
            if !out.contains_key("bind") && !out.contains_key("value") {
                return fail(&format!("{field} needs a value or bind \"first\"."));
            }
            if let Some(track) = given(map, "track") {
                out.insert("track".into(), Value::String(color(Some(track), &at("track"), false)?));
            }
            if given(map, "fill").is_none() && given(map, "stroke").is_none() {
                return fail(&format!("{field} needs a fill for its arc."));
            }
        }
    }
    if let Some(fill) = given(map, "fill") {
        out.insert("fill".into(), paint(Some(fill), &at("fill"))?);
    }
    if let Some(stroke) = given(map, "stroke") {
        out.insert("stroke".into(), paint(Some(stroke), &at("stroke"))?);
    }
    if let Some(width) = given(map, "width") {
        put(&mut out, "width", number(Some(width), &at("width"), 0.0, 500.0)?);
    }
    if let Some(opacity) = given(map, "opacity") {
        put(&mut out, "opacity", number(Some(opacity), &at("opacity"), 0.0, 1.0)?);
    }
    if let Some(blur) = given(map, "blur") {
        put(&mut out, "blur", number(Some(blur), &at("blur"), 0.0, BLUR)?);
    }
    if kind_of == "ring" && !out.contains_key("width") {
        let r = out.get("r").and_then(Value::as_f64).unwrap_or(0.0);
        put(&mut out, "width", round2(1f64.max(r * 0.18)));
    }
    if kind_of != "text" && kind_of != "ring" && !out.contains_key("fill") && !out.contains_key("stroke") {
        return fail(&format!("{field} needs a fill or a stroke."));
    }
    if kind_of == "text" && out.get("fill").is_some_and(|f| !f.is_string()) {
        return fail(&format!("{field}.fill must be one color."));
    }
    Ok((Value::Object(out), segments))
}

#[derive(Default)]
struct Budget {
    layers: usize,
    segments: usize,
    blurs: usize,
}

fn scene(raw: &Value, kind: &str, budget: &mut Budget, family: Option<&str>) -> Result<Value> {
    let Some(raw) = raw.as_object() else { return fail("art must be an object.") };
    if let Some(extra) = keys_in(raw, &["palette", "background", "box", "fit", "anchor", "reserve", "layers"]) {
        return fail(&format!("unknown field \"{extra}\"."));
    }
    let mut art = Map::new();
    if let Some(p) = given(raw, "palette") {
        let Some(p) = p.as_object().filter(|p| p.keys().all(|k| matches!(k.as_str(), "bg" | "fg" | "accent"))) else {
            return fail("palette takes bg, fg and accent.");
        };
        let bg = color(p.get("bg"), "palette.bg", true)?;
        let fg = color(p.get("fg"), "palette.fg", true)?;
        let accent = color(given(p, "accent").or(p.get("fg")), "palette.accent", true)?;
        if contrast(&fg, &bg) < 4.5 {
            return fail("palette.fg needs a contrast of at least 4.5:1 against palette.bg.");
        }
        art.insert("palette".into(), json!({ "bg": bg, "fg": fg, "accent": accent }));
    }
    if let Some(background) = given(raw, "background") {
        art.insert("background".into(), paint(Some(background), "background")?);
    }
    let (default_w, default_h) = geometry::widget_box(family.unwrap_or("medium"));
    let default_box = json!([default_w, default_h]);
    let size = given(raw, "box").unwrap_or(&default_box);
    let Some([w, h]) = size.as_array().map(Vec::as_slice).filter(|b| b.len() == 2).map(|b| [&b[0], &b[1]]) else { return fail("box must be [width, height].") };
    art.insert("box".into(), json!([num(number(Some(w), "box[0]", BOX_MIN, BOX_MAX)?), num(number(Some(h), "box[1]", BOX_MIN, BOX_MAX)?)]));
    let fit = given(raw, "fit").cloned().unwrap_or_else(|| Value::String(if family.is_some() { "contain" } else { "cover" }.into()));
    if !matches!(fit.as_str(), Some("cover" | "contain")) {
        return fail("fit must be cover or contain.");
    }
    art.insert("fit".into(), fit);
    let anchor = given(raw, "anchor").cloned().unwrap_or_else(|| Value::String("center".into()));
    if !anchor.as_str().is_some_and(|a| ANCHORS.contains(&a)) {
        return fail("anchor must be center, left, right, top or bottom.");
    }
    art.insert("anchor".into(), anchor);
    if let Some(r) = given(raw, "reserve") {
        let ok = r.as_object().is_some_and(|m| r.text("side").is_some_and(|s| SIDES.contains(&s)) && m.keys().all(|k| k == "side" || k == "fraction"));
        if !ok {
            return fail("reserve takes side (left, right, top, bottom) and fraction.");
        }
        let fraction = match given(r.as_object().unwrap_or(&Map::new()), "fraction") {
            Some(f) => number(Some(f), "reserve.fraction", 0.0, 0.6)?,
            None => 0.4,
        };
        art.insert("reserve".into(), json!({ "side": r.text("side"), "fraction": num(fraction) }));
    }
    let empty = Value::Array(Vec::new());
    let layers = given(raw, "layers").unwrap_or(&empty);
    let Some(layers) = layers.as_array().filter(|l| l.len() <= LAYERS) else { return fail(&format!("layers must be a list of at most {LAYERS}.")) };
    budget.layers += layers.len();
    if budget.layers > LAYERS {
        return fail(&format!("use at most {LAYERS} layers across sizes."));
    }
    let mut made = Vec::new();
    for (i, l) in layers.iter().enumerate() {
        let (out, segments) = layer(l, i, kind)?;
        budget.segments += segments;
        if out.number("blur").is_some_and(|b| b != 0.0) {
            budget.blurs += 1;
        }
        made.push(out);
    }
    if budget.blurs > 8 {
        return fail("blur at most 8 layers.");
    }
    if budget.segments > SEGMENTS {
        return fail(&format!("use at most {SEGMENTS} path segments in all."));
    }
    if let Some(family) = family
        && !art.contains_key("palette")
        && !art.contains_key("background")
        && made.is_empty()
    {
        return fail(&format!("the {family} scene is empty."));
    }
    art.insert("layers".into(), Value::Array(made));
    Ok(Value::Object(art))
}

/// A bot's art, checked and rewritten, or nothing when it sent none. A size replaces the entire
/// base scene, including its reserve. One budget covers the whole payload.
pub fn normalize_art(raw: Option<&Value>, kind: &str) -> Result<Option<Value>> {
    let Some(raw) = raw.filter(|r| !r.is_null()) else { return Ok(None) };
    let Some(map) = raw.as_object() else { return fail("art must be an object.") };
    let base: Map = map.iter().filter(|(key, _)| !geometry::is_family(key)).map(|(k, v)| (k.clone(), v.clone())).collect();
    let mut budget = Budget::default();
    let mut art = scene(&Value::Object(base), kind, &mut budget, None)?;
    for (family, ..) in BOXES {
        if let Some(variant) = map.get(family) {
            let made = scene(variant, kind, &mut budget, Some(family))?;
            art.as_object_mut().expect("a scene is an object").insert(family.into(), made);
        }
    }
    let plain = art.truthy("palette") || art.truthy("background") || !art.list("layers").is_empty() || BOXES.iter().any(|(size, ..)| art.truthy(size));
    if !plain {
        return fail("give a palette, a background or at least one layer.");
    }
    if js::stringify(&art).len() > BYTES {
        return fail(&format!("keep the art under {} KB.", BYTES / 1024));
    }
    Ok(Some(art))
}

fn luminance(hex: &str) -> f64 {
    let channel = |at: usize| {
        let c = f64::from(u8::from_str_radix(hex.get(at..at + 2).unwrap_or("00"), 16).unwrap_or(0)) / 255.0;
        if c <= 0.03928 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/// The contrast ratio of two #rrggbb colors.
pub fn contrast(a: &str, b: &str) -> f64 {
    let (x, y) = (luminance(a), luminance(b));
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

/// The stock style an app without art support shows instead: dark art gets ink, light art lilac.
pub fn fallback_style(art: &Value) -> &'static str {
    let background = art.at("background");
    let bg = art.at("palette").text("bg").or_else(|| match background {
        Value::String(text) => Some(text.as_str()),
        other => other.at("colors").as_array().and_then(|c| c.first()).and_then(Value::as_str),
    });
    match bg {
        Some(bg) if luminance(js::head(bg, 7)) >= 0.18 => "lilac",
        _ => "ink",
    }
}

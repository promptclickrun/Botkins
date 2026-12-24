//! Paints a host-compiled widget drawing as one standalone SVG document (`widget-drawing.mjs`).
//! Pure: the host renders it to PNG for the bot's review, and both chats draw it. Every value is
//! re-checked before it is written, so a malformed drawing is refused instead of reaching the
//! markup. Text is always character data, never markup.

use std::fmt::Write as _;
use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js};
use regex::Regex;
use serde_json::json;

use crate::util::js_regex;
use crate::widget::geometry;

const LAYERS: usize = 160;
const IMAGE_BYTES: usize = 12 * 1024;
const IMAGE_PIXELS: u32 = 256;
const COORD: f64 = 4000.0;
const PATH_SEGMENTS: usize = 600;
/// The sizes a drawing may hold a face for; the first three are required.
pub const FAMILIES: [&str; 5] = ["small", "medium", "large", "extraLarge", "tall"];
const KINDS: [&str; 6] = ["rect", "circle", "path", "text", "image", "action"];
const WEIGHTS: [i64; 6] = [400, 500, 600, 700, 800, 900];
const DESIGNS: [&str; 4] = ["default", "rounded", "serif", "monospaced"];
const ALIGNS: [&str; 3] = ["leading", "center", "trailing"];
const TARGETS: [&str; 2] = ["chat", "usage"];
const MODES: [&str; 3] = ["light", "dark", "tinted"];

fn bad<T>(path: &str, message: &str) -> Result<T> {
    Err(Error::new(format!("Widget drawing {path}: {message}.")))
}

fn finite(value: Option<&Value>, path: &str, min: f64, max: f64) -> Result<f64> {
    match value.and_then(Value::as_f64) {
        Some(n) if value.is_some_and(Value::is_number) && n >= min && n <= max => Ok(n),
        _ => bad(path, &format!("expected a number from {} to {}", js::number(min), js::number(max))),
    }
}

fn coord(value: Option<&Value>, path: &str) -> Result<f64> {
    finite(value, path, -COORD, COORD)
}

fn color(value: Option<&Value>, path: &str) -> Result<Value> {
    static HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#[0-9a-fA-F]{6}$").expect("a fixed pattern"));
    match value {
        Some(Value::String(text)) => {
            if !HEX.is_match(text) {
                return bad(path, "expected #rrggbb");
            }
            Ok(Value::String(text.to_ascii_lowercase()))
        }
        Some(Value::Object(map)) => {
            let mut out = Map::new();
            for mode in MODES {
                out.insert(mode.into(), color(map.get(mode), &format!("{path}.{mode}"))?);
            }
            Ok(Value::Object(out))
        }
        _ => bad(path, "expected a color"),
    }
}

fn paint(value: Option<&Value>, path: &str) -> Result<Value> {
    if let Some(map) = value.and_then(Value::as_object)
        && let Some(colors) = map.get("colors")
    {
        let Some(colors) = colors.as_array().filter(|c| (2..=4).contains(&c.len())) else { return bad(&format!("{path}.colors"), "use 2 to 4 colors") };
        let colors = colors.iter().enumerate().map(|(i, c)| color(Some(c), &format!("{path}.colors[{i}]"))).collect::<Result<Vec<_>>>()?;
        return Ok(json!({ "colors": colors, "angle": crate::widget::num(finite(map.get("angle"), &format!("{path}.angle"), -3600.0, 3600.0)?) }));
    }
    color(value, path)
}

fn rounded(n: f64) -> f64 {
    let r = js::round(n * 1000.0) / 1000.0;
    if r == 0.0 { 0.0 } else { r }
}

fn text_of(n: f64) -> String {
    js::number(rounded(n))
}

/// Normalized path data: absolute M, L, Q, C and Z only, space-separated.
fn path_data(d: Option<&Value>, path: &str) -> Result<String> {
    let Some(d) = d.and_then(Value::as_str).filter(|d| !js::trim(d).is_empty() && js::len(d) <= 24_000) else { return bad(path, "expected path data") };
    static SPLIT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"[\s,]+", false));
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$", true));
    let tokens: Vec<&str> = SPLIT.split(js::trim(d)).collect();
    let mut out: Vec<(String, Vec<f64>)> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let cmd = tokens[i];
        i += 1;
        let count = match cmd {
            "M" | "L" => 2,
            "Q" => 4,
            "C" => 6,
            "Z" => 0,
            _ => return bad(path, "use absolute M, L, Q, C and Z, starting with M"),
        };
        if out.is_empty() && cmd != "M" {
            return bad(path, "use absolute M, L, Q, C and Z, starting with M");
        }
        let mut args = Vec::new();
        for _ in 0..count {
            let token = tokens.get(i).copied();
            i += 1;
            let Some(token) = token.filter(|t| NUMBER.is_match(t)) else { return bad(path, "has a malformed number") };
            args.push(coord(Some(&json!(js::parse_number(token))), path)?);
        }
        out.push((cmd.to_owned(), args));
        if out.len() > PATH_SEGMENTS {
            return bad(path, &format!("use at most {PATH_SEGMENTS} segments"));
        }
    }
    Ok(out.iter().map(|(cmd, n)| std::iter::once(cmd.clone()).chain(n.iter().map(|v| text_of(*v))).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>().join(" "))
}

/// The width and height a PNG says it has, read from the first bytes of its base64 without
/// decoding, so the phone and the host agree.
fn png_header(b64: &str) -> Option<(f64, f64)> {
    const ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let chars: Vec<char> = b64.chars().collect();
    let mut bytes: Vec<i32> = Vec::new();
    let mut i = 0;
    while i + 4 <= chars.len().min(32) {
        let [a, b, c, d] = [0, 1, 2, 3].map(|k| ALPHABET.find(chars[i + k]).map_or(-1, |at| at as i32));
        bytes.extend([(a << 2) | (b >> 4), ((b & 15) << 4) | (c >> 2), ((c & 3) << 6) | d]);
        i += 4;
    }
    let sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < 24 || sig.iter().enumerate().any(|(k, n)| bytes[k] != *n) {
        return None;
    }
    let be = |at: usize| f64::from((bytes[at] << 24) as u32) + f64::from(bytes[at + 1] << 16) + f64::from(bytes[at + 2] << 8) + f64::from(bytes[at + 3]);
    Some((be(16), be(20)))
}

fn image(src: Option<&Value>, path: &str) -> Result<String> {
    static PNG: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^data:image/png;base64,([A-Za-z0-9+/]+={0,2})$", false));
    let Some(text) = src.and_then(Value::as_str) else { return bad(path, "expected a data:image/png;base64 source") };
    let Some(found) = PNG.captures(text) else { return bad(path, "expected a data:image/png;base64 source") };
    let b64 = &found[1];
    let pad = if b64.ends_with("==") { 2 } else { usize::from(b64.ends_with('=')) };
    let bytes = b64.len() * 3 / 4 - pad;
    if b64.len() % 4 != 0 || bytes > IMAGE_BYTES {
        return bad(path, "use a PNG up to 12 KiB");
    }
    let limit = f64::from(IMAGE_PIXELS);
    match png_header(b64) {
        Some((w, h)) if w != 0.0 && h != 0.0 && w <= limit && h <= limit => Ok(text.to_owned()),
        _ => bad(path, "use a PNG up to 256 by 256 pixels"),
    }
}

fn words(value: Option<&Value>, path: &str, max: usize) -> Result<String> {
    match value.and_then(Value::as_str) {
        Some(text) if js::len(text) <= max => Ok(text.to_owned()),
        _ => bad(path, &format!("expected text up to {max} characters")),
    }
}

fn boolean(value: &Value, path: &str) -> Result<bool> {
    value.as_bool().map_or_else(|| bad(path, "expected true or false"), Ok)
}

fn layer(raw: &Value, path: &str, width: f64, height: f64) -> Result<Value> {
    let Some(map) = raw.as_object() else { return bad(&format!("{path}.type"), &format!("choose {}", KINDS.join(", "))) };
    let Some(kind) = map.get("type").and_then(Value::as_str).filter(|k| KINDS.contains(k)) else {
        return bad(&format!("{path}.type"), &format!("choose {}", KINDS.join(", ")));
    };
    let mut out = Map::new();
    out.insert("type".into(), json!(kind));
    for key in ["x", "y"] {
        out.insert(key.into(), crate::widget::num(coord(map.get(key), &format!("{path}.{key}"))?));
    }
    for key in ["w", "h"] {
        out.insert(key.into(), crate::widget::num(finite(map.get(key), &format!("{path}.{key}"), 0.0, COORD)?));
    }
    if let Some(rotation) = map.get("rotation") {
        let rotation = finite(Some(rotation), &format!("{path}.rotation"), -3600.0, 3600.0)?;
        if rotation != 0.0 {
            out.insert("rotation".into(), crate::widget::num(rotation));
        }
    }
    if let Some(opacity) = map.get("opacity") {
        out.insert("opacity".into(), crate::widget::num(finite(Some(opacity), &format!("{path}.opacity"), 0.0, 1.0)?));
    }
    if let Some(accent) = map.get("accent")
        && boolean(accent, &format!("{path}.accent"))?
    {
        out.insert("accent".into(), json!(true));
    }
    if kind != "text"
        && let Some(fill) = map.get("fill")
    {
        out.insert("fill".into(), paint(Some(fill), &format!("{path}.fill"))?);
    }
    match kind {
        "rect" => {
            if let Some(radius) = map.get("radius") {
                out.insert("radius".into(), crate::widget::num(finite(Some(radius), &format!("{path}.radius"), 0.0, COORD)?));
            }
        }
        "path" => {
            out.insert("d".into(), json!(path_data(map.get("d"), &format!("{path}.d"))?));
            if let Some(stroke) = map.get("stroke") {
                out.insert("stroke".into(), color(Some(stroke), &format!("{path}.stroke"))?);
            }
            if let Some(width) = map.get("strokeWidth") {
                out.insert("strokeWidth".into(), crate::widget::num(finite(Some(width), &format!("{path}.strokeWidth"), 0.0, 400.0)?));
            }
            if let Some(symbol) = map.get("symbol") {
                static SYMBOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9.]{1,80}$").expect("a fixed pattern"));
                if !symbol.as_str().is_some_and(|s| SYMBOL.is_match(s)) {
                    return bad(&format!("{path}.symbol"), "expected an SF Symbol name");
                }
                out.insert("symbol".into(), symbol.clone());
            }
        }
        "text" => {
            out.insert("text".into(), json!(words(map.get("text"), &format!("{path}.text"), 400)?));
            out.insert("fontSize".into(), crate::widget::num(finite(map.get("fontSize"), &format!("{path}.fontSize"), 1.0, 400.0)?));
            let weight = map.get("weight").and_then(Value::as_f64).filter(|w| WEIGHTS.iter().any(|k| *k as f64 == *w));
            let Some(weight) = weight else { return bad(&format!("{path}.weight"), &format!("choose {}", WEIGHTS.map(|w| w.to_string()).join(", "))) };
            let design = map.get("design").and_then(Value::as_str).filter(|d| DESIGNS.contains(d));
            let Some(design) = design else { return bad(&format!("{path}.design"), &format!("choose {}", DESIGNS.join(", "))) };
            let align = map.get("align").and_then(Value::as_str).filter(|a| ALIGNS.contains(a));
            let Some(align) = align else { return bad(&format!("{path}.align"), &format!("choose {}", ALIGNS.join(", "))) };
            out.insert("weight".into(), crate::widget::num(weight));
            out.insert("design".into(), json!(design));
            out.insert("align".into(), json!(align));
            out.insert("fill".into(), color(map.get("fill"), &format!("{path}.fill"))?);
            if let Some(digits) = map.get("monospacedDigits")
                && boolean(digits, &format!("{path}.monospacedDigits"))?
            {
                out.insert("monospacedDigits".into(), json!(true));
            }
        }
        "image" => {
            out.insert("src".into(), json!(image(map.get("src"), &format!("{path}.src"))?));
            out.insert("label".into(), json!(words(map.get("label"), &format!("{path}.label"), 200)?));
        }
        _ => {
            let Some(target) = map.get("target").and_then(Value::as_str).filter(|t| TARGETS.contains(t)) else {
                return bad(&format!("{path}.target"), &format!("choose {}", TARGETS.join(", ")));
            };
            out.insert("target".into(), json!(target));
            out.insert("label".into(), json!(words(map.get("label"), &format!("{path}.label"), 200)?));
        }
    }
    let at = |key: &str| out.number(key).unwrap_or(0.0);
    if kind == "action" && (at("x") < -1.0 || at("y") < -1.0 || at("x") + at("w") > width + 1.0 || at("y") + at("h") > height + 1.0) {
        return bad(path, "keep actions inside the face");
    }
    Ok(Value::Object(out))
}

/// The face, checked and copied with only the fields this version draws. Refused when malformed.
pub fn check_face(raw: Option<&Value>, path: &str) -> Result<Value> {
    let Some(map) = raw.and_then(Value::as_object) else { return bad(path, "expected an object") };
    let width = finite(map.get("width"), &format!("{path}.width"), 1.0, 2000.0)?;
    let height = finite(map.get("height"), &format!("{path}.height"), 1.0, 2000.0)?;
    let Some(layers) = map.get("layers").and_then(Value::as_array).filter(|l| l.len() <= LAYERS) else {
        return bad(&format!("{path}.layers"), &format!("use up to {LAYERS} layers"));
    };
    let background = paint(map.get("background"), &format!("{path}.background"))?;
    let layers = layers.iter().enumerate().map(|(i, l)| layer(l, &format!("{path}.layers[{i}]"), width, height)).collect::<Result<Vec<_>>>()?;
    Ok(json!({ "width": crate::widget::num(width), "height": crate::widget::num(height), "background": background, "layers": layers }))
}

/// The drawing when this version can paint it, checked and copied, else nothing: show the legacy
/// fields instead. A newer version or one malformed face falls back as a whole.
pub fn read_drawing(raw: &Value) -> Option<Value> {
    if raw.at("version").as_f64() != Some(1.0) || !raw.at("faces").is_object() {
        return None;
    }
    let mut faces = Map::new();
    for family in FAMILIES {
        let face = raw.at("faces").get(family);
        if face.is_none() && !["small", "medium", "large"].contains(&family) {
            continue;
        }
        let checked = check_face(face, &format!("faces.{family}")).ok()?;
        let (w, h) = geometry::widget_box(family);
        if checked.number("width") != Some(w) || checked.number("height") != Some(h) {
            return None;
        }
        faces.insert(family.into(), checked);
    }
    Some(json!({ "version": 1, "faces": faces }))
}

/// The face for a size. An iPad size without its own face shows the large one, centered.
pub fn drawing_face<'a>(drawing: &'a Value, family: &str) -> Option<&'a Value> {
    let faces = drawing.at("faces").as_object()?;
    faces.get(family).or_else(|| faces.get(if family == "extraLarge" || family == "tall" { "large" } else { "medium" }))
}

/// One color for a mode. A plain color is the same in every mode.
pub fn mode_color<'a>(c: &'a Value, mode: &str) -> &'a str {
    match c {
        Value::String(text) => text,
        other => other.text(if MODES.contains(&mode) { mode } else { "light" }).unwrap_or_default(),
    }
}

/// The words a person would read on the face, in order, for an accessibility label.
pub fn drawing_words(face: &Value) -> Vec<String> {
    face.list("layers")
        .iter()
        .filter_map(|l| match l.text("type") {
            Some("text") => l.text("text").map(str::to_owned),
            Some("image") => l.filled("label").map(str::to_owned),
            _ => None,
        })
        .collect()
}

/// How a face is placed in its canvas.
#[derive(Clone, Debug, Default)]
pub struct SvgOptions {
    pub width: Option<f64>,
    pub height: Option<f64>,
    /// Keeps gradient ids unique when several drawings share one document.
    pub id_prefix: Option<String>,
    /// Names a family Android resolves for monospaced text.
    pub android: bool,
    /// Writes width and height as 100% for a document inlined in a box that sizes it.
    pub fluid: bool,
    /// Leaves out the background for the host's artwork coverage mask.
    pub transparent: bool,
}

/// A line box is centered in the layer, as SwiftUI and Compose center one line: half of the font's
/// ascent plus descent below the middle. Open Sans: (2189 − 600) / 2048 / 2. Lora: (1006 − 274) / 1000 / 2.
fn baseline(design: &str) -> f64 {
    match design {
        "serif" => 0.366,
        "monospaced" => 0.36,
        _ => 0.388,
    }
}

fn families(design: &str, android: bool) -> &'static str {
    match design {
        "serif" => "Lora, Georgia, 'Times New Roman', serif",
        "monospaced" if android => "monospace",
        "monospaced" => "Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace",
        _ => "'Open Sans', -apple-system, system-ui, 'Segoe UI', sans-serif",
    }
}

/// Character data the browser, SvgXml (which decodes no entities) and resvg all read literally. XML
/// cannot carry C0 controls or U+FFFE/FFFF at all.
fn characters(text: &str) -> String {
    let clean: String = text
        .chars()
        .map(|c| match c {
            '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}' | '\u{fffe}' | '\u{ffff}' => '\u{fffd}',
            '\t' | '\n' | '\r' => ' ',
            other => other,
        })
        .collect();
    if clean.contains(['&', '<', '>', ']']) { format!("<![CDATA[{}]]>", clean.replace("]]>", "]]]]><![CDATA[>")) } else { clean }
}

/// The face as a complete SVG document. `mode` picks each color's variant. The width and height
/// size the canvas (default: the design box); the face is fitted uniformly and centered, and the
/// background fills the whole canvas.
pub fn drawing_svg(face: &Value, mode: &str, options: &SvgOptions) -> Result<String> {
    let face = check_face(Some(face), "face")?;
    let mode = if MODES.contains(&mode) { mode } else { "light" };
    let (fw, fh) = (face.number("width").unwrap_or(0.0), face.number("height").unwrap_or(0.0));
    let w = finite(Some(&json!(options.width.unwrap_or(fw))), "width", 1.0, 4000.0)?;
    let h = finite(Some(&json!(options.height.unwrap_or(fh))), "height", 1.0, 4000.0)?;
    let prefix: String = options.id_prefix.as_deref().unwrap_or("wd").chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect();
    let prefix = if prefix.is_empty() { "wd".to_owned() } else { prefix };
    let scale = (w / fw).min(h / fh);
    let (tx, ty) = ((w - fw * scale) / 2.0, (h - fh * scale) / 2.0);
    let mut defs: Vec<String> = Vec::new();
    let mut fill = |p: Option<&Value>, attr: &str, (x, y, bw, bh): (f64, f64, f64, f64)| -> String {
        let Some(p) = p else { return format!("{attr}=\"none\"") };
        if p.at("colors").as_array().is_none() {
            return format!("{attr}=\"{}\"", mode_color(p, mode));
        }
        // Ends as fractions of the layer box, like the native apps.
        let r = p.number("angle").unwrap_or(0.0) * std::f64::consts::PI / 180.0;
        let (c, s) = (r.cos() / 2.0, r.sin() / 2.0);
        let id = format!("{prefix}g{}", defs.len());
        let colors = p.list("colors");
        let stops: String = colors
            .iter()
            .enumerate()
            .map(|(i, col)| format!("<stop offset=\"{}\" stop-color=\"{}\"/>", text_of(i as f64 / (colors.len() as f64 - 1.0)), mode_color(col, mode)))
            .collect();
        defs.push(format!(
            "<linearGradient id=\"{id}\" gradientUnits=\"userSpaceOnUse\" x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\">{stops}</linearGradient>",
            text_of(x + bw * (0.5 - c)),
            text_of(y + bh * (0.5 - s)),
            text_of(x + bw * (0.5 + c)),
            text_of(y + bh * (0.5 + s))
        ));
        format!("{attr}=\"url(#{id})\"")
    };
    let mut shapes = String::new();
    for l in face.list("layers") {
        let g = |key: &str| l.number(key).unwrap_or(0.0);
        let (x, y, lw, lh) = (g("x"), g("y"), g("w"), g("h"));
        let (cx, cy) = (x + lw / 2.0, y + lh / 2.0);
        let opacity = l.number("opacity").filter(|o| *o < 1.0).map(|o| format!(" opacity=\"{}\"", text_of(o))).unwrap_or_default();
        let rotation = l.number("rotation").filter(|r| *r != 0.0);
        let common =
            format!("{opacity}{}", rotation.map(|r| format!(" transform=\"rotate({} {} {})\"", text_of(r), text_of(cx), text_of(cy))).unwrap_or_default());
        match l.text("type").unwrap_or_default() {
            "rect" => {
                let r = l.number("radius").unwrap_or(0.0).min(lw / 2.0).min(lh / 2.0);
                let round = if r > 0.0 { format!(" rx=\"{}\" ry=\"{}\"", text_of(r), text_of(r)) } else { String::new() };
                let f = fill(l.get("fill"), "fill", (x, y, lw, lh));
                let _ =
                    write!(shapes, "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"{round} {f}{common}/>", text_of(x), text_of(y), text_of(lw), text_of(lh));
            }
            "circle" => {
                let f = fill(l.get("fill"), "fill", (x, y, lw, lh));
                let _ = write!(shapes, "<circle cx=\"{}\" cy=\"{}\" r=\"{}\" {f}{common}/>", text_of(cx), text_of(cy), text_of(lw.min(lh) / 2.0));
            }
            "path" => {
                let stroke = l.get("stroke").map(|s| {
                    format!(
                        " stroke=\"{}\" stroke-width=\"{}\" stroke-linecap=\"round\" stroke-linejoin=\"round\"",
                        mode_color(s, mode),
                        text_of(l.number("strokeWidth").unwrap_or(1.0))
                    )
                });
                let turn = rotation.map(|r| format!(" rotate({} {} {})", text_of(r), text_of(lw / 2.0), text_of(lh / 2.0))).unwrap_or_default();
                let f = fill(l.get("fill"), "fill", (0.0, 0.0, lw, lh));
                let _ = write!(
                    shapes,
                    "<path transform=\"translate({} {}){turn}\" d=\"{}\" {f}{}{opacity}/>",
                    text_of(x),
                    text_of(y),
                    l.text("d").unwrap_or_default(),
                    stroke.unwrap_or_default()
                );
            }
            "text" => {
                let align = l.text("align").unwrap_or("leading");
                let tx = match align {
                    "center" => cx,
                    "trailing" => x + lw,
                    _ => x,
                };
                let anchor = match align {
                    "center" => "middle",
                    "trailing" => "end",
                    _ => "start",
                };
                let design = l.text("design").unwrap_or("default");
                let size = g("fontSize");
                let digits = if l.yes("monospacedDigits") { " font-feature-settings=\"'tnum'\" style=\"font-variant-numeric:tabular-nums\"" } else { "" };
                let _ = write!(
                    shapes,
                    "<text x=\"{}\" y=\"{}\" font-family=\"{}\" font-size=\"{}\" font-weight=\"{}\" text-anchor=\"{anchor}\" fill=\"{}\"{digits}{common}>{}</text>",
                    text_of(tx),
                    text_of(cy + size * baseline(design)),
                    families(design, options.android),
                    text_of(size),
                    js::number(g("weight")),
                    mode_color(l.at("fill"), mode),
                    characters(l.text("text").unwrap_or_default())
                );
            }
            "image" => {
                let _ = write!(
                    shapes,
                    "<image x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" preserveAspectRatio=\"xMidYMid meet\" href=\"{}\"{common}/>",
                    text_of(x),
                    text_of(y),
                    text_of(lw),
                    text_of(lh),
                    l.text("src").unwrap_or_default()
                );
            }
            // An action is a tap target. Links are not live in a drawing.
            _ => {}
        }
    }
    let background = fill(if options.transparent { None } else { Some(face.at("background")) }, "fill", (0.0, 0.0, w, h));
    let size = if options.fluid { "width=\"100%\" height=\"100%\"".to_owned() } else { format!("width=\"{}\" height=\"{}\"", text_of(w), text_of(h)) };
    let defs = if defs.is_empty() { String::new() } else { format!("<defs>{}</defs>", defs.join("")) };
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" {size} viewBox=\"0 0 {} {}\">{defs}<rect x=\"0\" y=\"0\" width=\"{}\" height=\"{}\" {background}/><g transform=\"translate({} {}) scale({})\">{shapes}</g></svg>",
        text_of(w),
        text_of(h),
        text_of(w),
        text_of(h),
        text_of(tx),
        text_of(ty),
        text_of(scale)
    ))
}

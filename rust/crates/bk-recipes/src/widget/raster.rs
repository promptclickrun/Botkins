//! Draws a widget's SVG with the bundled fonts, and checks that its text can be read against what
//! is behind it (`widget-raster.mjs`). Only the review uses this. The same rasterizer makes the PNG
//! sheets and the pixel checks.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use bk_base::{Error, Json, Result, Value, js};
use resvg::{tiny_skia, usvg};

use crate::widget::drawing::{SvgOptions, drawing_svg, mode_color};
use crate::widget::fail;
use crate::widget::geometry::BOXES;
use crate::widget::marks::MODES;
use crate::widget::tree::Label;
use crate::widget::typeset::FONTS;

/// A widget that cannot be shown: what is wrong, and when the cause is an unreadable face, the
/// drawing of every size, so its designer can see the problem.
#[derive(Debug)]
pub struct Unreadable {
    pub error: Error,
    pub faces: Option<Value>,
}

impl From<Error> for Unreadable {
    fn from(error: Error) -> Self {
        Self { error, faces: None }
    }
}

fn fonts() -> Arc<usvg::fontdb::Database> {
    static DATABASE: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
    DATABASE
        .get_or_init(|| {
            let mut db = usvg::fontdb::Database::new();
            for bytes in FONTS {
                db.load_font_data(bytes.to_vec());
            }
            db.set_serif_family("Lora");
            db.set_sans_serif_family("Open Sans");
            db.set_monospace_family("Open Sans");
            Arc::new(db)
        })
        .clone()
}

fn draw(svg: &str, with_fonts: bool) -> Result<tiny_skia::Pixmap> {
    let mut options = usvg::Options::default();
    if with_fonts {
        options.fontdb = fonts();
        options.font_family = "Open Sans".into();
    }
    let tree = usvg::Tree::from_str(svg, &options).map_err(|e| Error::new(format!("Could not draw the widget: {e}")))?;
    let size = tree.size().to_int_size();
    let mut pixmap = tiny_skia::Pixmap::new(size.width(), size.height()).ok_or_else(|| Error::new("Could not draw the widget: it has no size."))?;
    resvg::render(&tree, tiny_skia::Transform::default(), &mut pixmap.as_mut());
    Ok(pixmap)
}

/// The picture of a drawing as a PNG, in base64.
pub fn render_png(svg: &str) -> Result<String> {
    let png = draw(svg, true)?.encode_png().map_err(|e| Error::new(format!("Could not draw the widget: {e}")))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// The picture of a drawing without text as RGBA pixels. Pixel passes never contain text, so the
/// fonts are not loaded for them.
pub fn render_pixels(svg: &str) -> Result<Vec<u8>> {
    Ok(draw(svg, false)?.data().to_vec())
}

fn linear(n: u8) -> f64 {
    if n <= 10 { f64::from(n) / 3294.6 } else { ((f64::from(n) / 255.0 + 0.055) / 1.055).powf(2.4) }
}

fn luminance(r: u8, g: u8, b: u8) -> f64 {
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

struct Weakest {
    ratio: f64,
    px: usize,
    py: usize,
    k: usize,
}

/// Finds the top mark that really paints this pixel. Suffix alpha is monotonic: once we pass that
/// mark, every remaining layer is transparent here. At most eight extra passes on failure, none on
/// success, even with 160 layers.
fn painted_layer(surface: &[(usize, &Value)], face: &Value, mode: &str, (width, height): (f64, f64), k: usize) -> Result<Option<usize>> {
    let (mut lo, mut hi) = (0, surface.len());
    while lo < hi {
        let mid = (lo + hi) >> 1;
        let suffix = serde_json::json!({ "width": face.at("width"), "height": face.at("height"), "background": face.at("background"), "layers": surface[mid..].iter().map(|(_, l)| (*l).clone()).collect::<Vec<_>>() });
        let svg = drawing_svg(&suffix, mode, &SvgOptions { width: Some(width), height: Some(height), transparent: true, ..SvgOptions::default() })?;
        let mask = render_pixels(&svg)?;
        if mask.get(k + 3).is_some_and(|a| *a != 0) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    Ok(lo.checked_sub(1).map(|i| surface[i].0))
}

/// Tests pixel centers inside the full typeset line, including the margin for native fonts, not the
/// larger axis-aligned box of a rotated label. Mixes the specified ink, not antialiased glyph edges.
fn weakest_pixel(bg: &[u8], width: usize, height: usize, label: &Label, mode: &str, dx: f64, dy: f64) -> Option<Weakest> {
    let layer = &label.layer;
    let g = |key: &str| layer.number(key).unwrap_or(0.0);
    let (x, y, w, h) = (g("x"), g("y"), g("w"), g("h"));
    let opacity = layer.number("opacity").unwrap_or(1.0);
    let hex = mode_color(layer.at("fill"), mode);
    let rgb: Vec<u8> = (0..3).map(|i| hex.get(1 + 2 * i..3 + 2 * i).and_then(|c| u8::from_str_radix(c, 16).ok()).unwrap_or(0)).collect();
    let angle = g("rotation") * std::f64::consts::PI / 180.0;
    let (cos, sin) = (angle.cos(), angle.sin());
    let b = label.bounds;
    let left = (b.x + dx).floor().max(0.0) as usize;
    let top = (b.y + dy).floor().max(0.0) as usize;
    let right = (width as f64).min(b.x + dx + b.w);
    let bottom = (height as f64).min(b.y + dy + b.h);
    let mut worst: Option<Weakest> = None;
    let mut py = top;
    while (py as f64) < bottom {
        let mut px = left;
        while (px as f64) < right {
            let (u, v) = (px as f64 + 0.5 - dx - x - w / 2.0, py as f64 + 0.5 - dy - y - h / 2.0);
            if (u * cos + v * sin).abs() <= w / 2.0 && (v * cos - u * sin).abs() <= h / 2.0 {
                let k = (py * width + px) * 4;
                let mixed = |c: usize| js::round(f64::from(bg[k + c]) * (1.0 - opacity) + f64::from(rgb[c]) * opacity).clamp(0.0, 255.0) as u8;
                let a = luminance(bg[k], bg[k + 1], bg[k + 2]);
                let c = luminance(mixed(0), mixed(1), mixed(2));
                let ratio = (a.max(c) + 0.05) / (a.min(c) + 0.05);
                if worst.as_ref().is_none_or(|w| ratio < w.ratio) {
                    worst = Some(Weakest { ratio, px, py, k });
                }
            }
            px += 1;
        }
        py += 1;
    }
    worst
}

/// Refuses a face whose text cannot be read against what is behind it, in any mode. A structurally
/// valid but unreadable face can be shown privately to its designer; it never reaches a drawing or
/// a refresh.
#[allow(clippy::result_large_err)] // the refusal is the whole answer, with the faces it can show
pub fn check_contrast(drawing: &Value, text: &HashMap<&str, Vec<Label>>, sources: &HashMap<&str, Vec<Option<String>>>) -> std::result::Result<(), Unreadable> {
    let faces = drawing.at("faces");
    for (family, w, h) in BOXES {
        let own = faces.get(family);
        let fallback = own.is_none();
        // Omitted iPad faces center the 340-square large drawing at 1:1. Only a gradient on the
        // full canvas changes the backdrop when it is letterboxed.
        if fallback && (!(family == "extraLarge" || family == "tall") || faces.at("large").at("background").at("colors").as_array().is_none()) {
            continue;
        }
        let source = if fallback { "large" } else { family };
        let Some(face) = faces.get(source) else { continue };
        let (dx, dy) = ((w - face.number("width").unwrap_or(0.0)) / 2.0, (h - face.number("height").unwrap_or(0.0)) / 2.0);
        // compose() places all decoration below every line and forbids overlapping text. The same
        // single composite is therefore valid for all lines here.
        let surface: Vec<(usize, &Value)> =
            face.list("layers").iter().enumerate().filter(|(_, l)| !matches!(l.text("type"), Some("text" | "action"))).collect();
        let flat = serde_json::json!({ "width": face.at("width"), "height": face.at("height"), "background": face.at("background"), "layers": surface.iter().map(|(_, l)| (*l).clone()).collect::<Vec<_>>() });
        for mode in MODES {
            let svg = drawing_svg(&flat, mode, &SvgOptions { width: Some(w), height: Some(h), ..SvgOptions::default() })?;
            let bg = render_pixels(&svg)?;
            if bg.len() != (w * h) as usize * 4 {
                return Err(fail::<()>("preview", "unexpected drawing dimensions").unwrap_err().into());
            }
            for label in text.get(source).map_or(&[][..], Vec::as_slice) {
                let layer = &label.layer;
                let (size, weight) = (layer.number("fontSize").unwrap_or(0.0), layer.number("weight").unwrap_or(0.0));
                let minimum = if size >= 18.0 || (size >= 14.0 && weight >= 700.0) { 3.0 } else { 4.5 };
                let Some(pixel) = weakest_pixel(&bg, w as usize, h as usize, label, mode, dx, dy) else {
                    return Err(fail::<()>(&label.path, "use visible text with a measurable width").unwrap_err().into());
                };
                if pixel.ratio >= minimum {
                    continue;
                }
                let mark = painted_layer(&surface, &flat, mode, (w, h), pixel.k)?;
                let behind = mark.and_then(|i| sources.get(source).and_then(|s| s.get(i)).cloned().flatten()).unwrap_or_else(|| format!("{source}.background"));
                let name = js::quoted(&layer.text("text").unwrap_or_default().chars().take(60).collect::<String>());
                // Never round a near miss up to the required ratio in the diagnostic.
                let ratio = js::fixed((pixel.ratio * 100.0).floor() / 100.0, 2);
                let color: String = bg[pixel.k..pixel.k + 3].iter().map(|b| format!("{b:02x}")).collect();
                let which = if fallback { format!(" ({family} fallback)") } else { String::new() };
                return Err(Unreadable {
                    error: Error::new(format!(
                        "Widget {}{which}: {mode} contrast {ratio}:1 for {name} over {behind}, #{color} at {},{}. Use at least {}:1. Change the foreground or background, or move the artwork clear of the text.",
                        label.path,
                        pixel.px,
                        pixel.py,
                        js::number(minimum)
                    )),
                    faces: Some(faces.clone()),
                });
            }
        }
    }
    Ok(())
}

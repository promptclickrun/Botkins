//! Renders a checked drawing and compiles it into the pieces a downloaded face carries: placement, eye
//! anchors, colors, a preview with the kit's eyes, an eyeless original, and the custom-color layers.
//! It follows `avatar-drawing.mjs` (`compileAvatarDrawing` and what it calls) and `avatar-raster.mjs`;
//! resvg draws and `image-webp` writes the lossless WebP, in place of the WebAssembly the JavaScript
//! loads. The work is heavy, so `compile` runs it off the threads that answer calls.

use base64::Engine;
use bk_base::{Map, Value, js, json};
use resvg::{tiny_skia, usvg};

use super::drawing::{AVATAR_LIMITS, Drawing, Role, format, validate};

/// The eye color the kit's renderer gives every character in its own colors.
pub const KIT_INK: &str = "#593515";
/// What the kit gives a role with no paths: Terracotta's accent.
const NO_ROLE_COLOR: &str = "#788449";
const ORIGINAL_SIZE: u32 = 512;
const LAYER_SIZE: u32 = 384;
const PREVIEW_SIZE: u32 = 256;
const CHECK_SIZE: u32 = 512;
const MIN_EYE_CONTRAST: f64 = 3.0;
const LAYERS: [&str; 5] = ["shell", "accent", "paper", "shade", "rest"];

/// Why a drawing was not compiled.
#[derive(Clone, Debug, PartialEq)]
pub enum Fault {
    /// The drawing, which the model can change: what to change, in words.
    Drawing(String),
    /// This computer couldn't draw it.
    Broken(String),
}

impl Fault {
    pub fn message(&self) -> &str {
        match self {
            Fault::Drawing(text) | Fault::Broken(text) => text,
        }
    }
}

impl From<String> for Fault {
    fn from(problem: String) -> Self {
        Fault::Drawing(problem)
    }
}

fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Premultiplied RGBA, in resvg's own order.
pub struct Raster {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

fn draw(svg: &str) -> Result<tiny_skia::Pixmap, Fault> {
    let broken = |text: String| Fault::Broken(text);
    let tree = usvg::Tree::from_str(svg, &usvg::Options::default()).map_err(|error| broken(format!("The drawing couldn't be read: {error}")))?;
    let size = tree.size().to_int_size();
    let mut pixmap = tiny_skia::Pixmap::new(size.width(), size.height()).ok_or_else(|| broken("The drawing has no size.".into()))?;
    resvg::render(&tree, tiny_skia::Transform::default(), &mut pixmap.as_mut());
    Ok(pixmap)
}

/// An SVG as premultiplied pixels on a clear background.
pub fn rasterize(svg: &str) -> Result<Raster, Fault> {
    let pixmap = draw(svg)?;
    Ok(Raster { width: pixmap.width(), height: pixmap.height(), pixels: pixmap.data().to_vec() })
}

/// An SVG as a PNG.
pub fn rasterize_png(svg: &str) -> Result<Vec<u8>, Fault> {
    draw(svg)?.encode_png().map_err(|error| Fault::Broken(format!("The preview couldn't be written: {error}")))
}

/// Lossless WebP from straight (not premultiplied) RGBA bytes.
pub fn encode_webp(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, Fault> {
    let mut out = Vec::new();
    image_webp::WebPEncoder::new(&mut out)
        .encode(rgba, width, height, image_webp::ColorType::Rgba8)
        .map_err(|_| Fault::Broken("Could not encode the avatar image.".into()))?;
    Ok(out)
}

// ── Colors ──────────────────────────────────────────────────────────────────────────────────

fn rgb_of(hex: &str) -> [f64; 3] {
    let channel = |at: usize| f64::from(u8::from_str_radix(hex.get(at..at + 2).unwrap_or("00"), 16).unwrap_or(0));
    [channel(1), channel(3), channel(5)]
}

fn byte(unit: f64) -> u8 {
    js::round(unit * 255.0).clamp(0.0, 255.0) as u8
}

fn hex_of(rgb: [f64; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", byte(rgb[0]), byte(rgb[1]), byte(rgb[2]))
}

fn channel(role: Role, unit: f64) -> String {
    let at = |other: Role| if other == role { unit } else { 0.0 };
    hex_of([at(Role::Shell), at(Role::Accent), at(Role::Paper)])
}

/// The kit's tint, taken apart (`build-botkins.mjs` `shading`): whether it darkens, and by how much.
fn shading(hex: &str, role: Role) -> (bool, f64) {
    let [r, g, b] = rgb_of(hex);
    let value = (r.max(g).max(b) + r.min(g).min(b)) / 510.0;
    let pivot = if role == Role::Paper { 0.86 } else { 0.49 };
    let shade = value < pivot;
    (shade, if shade { value / pivot } else { (value - pivot) / (1.0 - pivot) })
}

/// The coded pictures: each part's color in each, by role and own color.
#[derive(Clone, Copy)]
enum Code {
    Weights,
    Cover,
    White,
    Rest,
    Own,
}

const CODES: [Code; 5] = [Code::Weights, Code::Cover, Code::White, Code::Rest, Code::Own];

fn paint_code(code: Code, role: Role, color: &str) -> String {
    match code {
        Code::Weights => {
            let (shade, amount) = shading(color, role);
            channel(role, if shade { amount } else { 1.0 - amount })
        }
        Code::Cover => channel(role, 1.0),
        Code::White => {
            let (shade, amount) = shading(color, role);
            if shade { "#000000".into() } else { hex_of([amount, amount, amount]) }
        }
        Code::Rest => "#000000".into(),
        Code::Own => color.to_owned(),
    }
}

fn svg_open(size: u32) -> String {
    format!("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 256 256\" width=\"{size}\" height=\"{size}\">")
}

fn path_tags(drawing: &Drawing, paint: &dyn Fn(Role, &str) -> String) -> String {
    drawing.parts.iter().map(|part| format!("<path data-role=\"{}\" fill=\"{}\" d=\"{}\"/>", part.role.name(), paint(part.role, &part.fill), part.d)).collect()
}

/// The kit's open eyes (`customize.js` `render`, Oval), in the head's own units.
fn eye_layer(drawing: &Drawing, ink: &str) -> String {
    let (left, right, y) = (drawing.eyes.left, drawing.eyes.right, drawing.eyes.y);
    let ellipse = |x: f64| format!("<ellipse cx=\"{}\" cy=\"{}\" rx=\"8.5\" ry=\"17\"/>", format(x), format(y));
    format!("<g data-layer=\"eyes\" data-anchors=\"{},{},{}\" fill=\"{ink}\">{}{}</g>", format(left), format(right), format(y), ellipse(left), ellipse(right))
}

/// The head's SVG as the kit and the installed renderers read it.
pub fn head_svg(drawing: &Drawing, ink: &str) -> String {
    let tags: String =
        drawing.parts.iter().map(|part| format!("  <path data-role=\"{}\" fill=\"{}\" d=\"{}\"/>\n", part.role.name(), part.fill, part.d)).collect();
    format!("{}<title>{}</title>\n<g transform=\"translate(0 0) scale(1)\">\n{tags}  {}\n</g></svg>", svg_open(256), drawing.name, eye_layer(drawing, ink))
}

fn body(drawing: &Drawing, size: u32, paint: &dyn Fn(Role, &str) -> String) -> String {
    format!("{}{}</svg>", svg_open(size), path_tags(drawing, paint))
}

fn own_fill(_: Role, fill: &str) -> String {
    fill.to_owned()
}

/// Each eye in every eye style the app may draw (`BotAvatar.tsx` `eyeMarks`).
fn eye_marks(drawing: &Drawing) -> [(&'static str, String); 2] {
    let y = js::number(drawing.eyes.y);
    let eye = |x: f64, first: bool| {
        let (cx, up) = (js::number(x), js::number(drawing.eyes.y - 3.0));
        let from = js::number(x - 9.0);
        let at = js::number(drawing.eyes.y + 3.0);
        format!(
            "<ellipse cx=\"{cx}\" cy=\"{y}\" rx=\"8.5\" ry=\"17\"/>{}<path d=\"M{from} {at}q9 -11 18 0\" stroke=\"#fff\" stroke-width=\"5.5\" stroke-linecap=\"round\" fill=\"none\"/><path d=\"M{from} {at}q9 7 18 0\" stroke=\"#fff\" stroke-width=\"5.5\" stroke-linecap=\"round\" fill=\"none\"/>",
            if first { format!("<ellipse cx=\"{cx}\" cy=\"{up}\" rx=\"8.5\" ry=\"17\"/>") } else { String::new() }
        )
    };
    [("left eye", eye(drawing.eyes.left, true)), ("right eye", eye(drawing.eyes.right, false))]
}

fn linear(c: f64) -> f64 {
    let c = c / 255.0;
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn luminance([r, g, b]: [f64; 3]) -> f64 {
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

fn contrast(a: [f64; 3], b: [f64; 3]) -> f64 {
    let (x, y) = (luminance(a), luminance(b));
    let (hi, lo) = if x >= y { (x, y) } else { (y, x) };
    (hi + 0.05) / (lo + 0.05)
}

/// Every pixel an eye may cover, in any eye style, must show the faceplate that is left visible after
/// all parts are drawn, and that faceplate must be light enough for the kit's ink.
fn check_face(drawing: &Drawing, ink: &str) -> Result<(), Fault> {
    let paper_only = |role: Role, _: &str| if role == Role::Paper { "#ffffff".to_owned() } else { "#000000".to_owned() };
    let visible_paper = rasterize(&body(drawing, CHECK_SIZE, &paper_only))?.pixels;
    let colors = rasterize(&body(drawing, CHECK_SIZE, &own_fill))?.pixels;
    let ink_rgb = rgb_of(ink);
    for (name, marks) in eye_marks(drawing) {
        let mask = rasterize(&format!("{}<g fill=\"#fff\">{marks}</g></svg>", svg_open(CHECK_SIZE)))?.pixels;
        let (mut off, mut covered, mut worst) = (0, 0, f64::INFINITY);
        for k in (0..mask.len()).step_by(4) {
            if mask[k + 3] < 128 {
                continue;
            }
            covered += 1;
            // White over black: red is how much visible paper there is, alpha how much of anything.
            if visible_paper[k] < 230 || visible_paper[k + 3] < 250 {
                off += 1;
                continue;
            }
            let a = f64::from(colors[k + 3]) / 255.0;
            let rgb = [0, 1, 2].map(|c| f64::from(colors[k + c]) / a);
            worst = worst.min(contrast(rgb, ink_rgb));
        }
        if covered == 0 {
            return Err(Fault::Drawing(format!("The {name} would not be visible. Place the eyes inside the drawing.")));
        }
        if off > 0 {
            return Err(Fault::Drawing(format!(
                "The faceplate (a visible \"paper\" part) must cover the {name}: 20 units above and 17 below eyes.y, 9 to each side. Move the eyes or enlarge the paper, and keep shell and accent parts off it."
            )));
        }
        if worst < MIN_EYE_CONTRAST {
            return Err(Fault::Drawing(format!(
                "The faceplate under the {name} is too dark for the eyes (contrast {}:1, at least {}:1 needed). Use a lighter \"paper\" fill.",
                js::fixed(worst, 2),
                js::number(MIN_EYE_CONTRAST)
            )));
        }
    }
    Ok(())
}

// Quality checks for new drawings only. Generous on purpose: organic and lopsided heads pass, and only
// a head that is clearly too small, cut off, off-center, without a shell, with a faceplate that melts
// into the shell, or with eyes crammed or pushed to one side is sent back.
const QUALITY_SIZE: usize = 256;
const MIN_SPAN: usize = 140;
const MIN_AREA: f64 = 0.12;
const MAX_EDGE: usize = 8;
const MAX_OFFSET: (f64, f64) = (32.0, 36.0);
const MIN_SHELL: f64 = 0.1;
const MIN_SHELL_CONTRAST: f64 = 1.2;
const MIN_SHELL_DISTANCE: f64 = 48.0;
const MIN_GAP: f64 = 0.2;
const MAX_GAP: f64 = 0.75;
const MIN_BALANCE: f64 = 0.35;
const MAX_IMBALANCE: f64 = 24.0;
const EYE_BAND: (f64, f64) = (0.2, 0.88);

fn role_code(role: Role, _: &str) -> String {
    match role {
        Role::Shell => "#ff0000",
        Role::Accent => "#00ff00",
        Role::Paper => "#0000ff",
    }
    .to_owned()
}

struct Measure {
    box_: Option<[usize; 4]>,
    area: f64,
    edge: [usize; 4],
    shell: f64,
    shell_color: Option<[f64; 3]>,
    paper_color: Option<[f64; 3]>,
    plate: Option<(usize, usize)>,
}

/// Measures the drawn head on one role-coded and one colored raster.
fn measure(drawing: &Drawing) -> Result<Measure, Fault> {
    let s = QUALITY_SIZE;
    let size = s as u32;
    let roles = rasterize(&body(drawing, size, &role_code))?.pixels;
    let colors = rasterize(&body(drawing, size, &own_fill))?.pixels;
    let (mut x0, mut x1, mut y0, mut y1, mut area) = (s, -1_i64, s, -1_i64, 0_usize);
    let mut edge = [0_usize; 4];
    let mut sum = [[0.0_f64; 4]; 2];
    for y in 0..s {
        for x in 0..s {
            let k = (y * s + x) * 4;
            if roles[k + 3] < 128 {
                continue;
            }
            area += 1;
            x0 = x0.min(x);
            x1 = x1.max(x as i64);
            y0 = y0.min(y);
            y1 = y1.max(y as i64);
            if x == 0 {
                edge[0] += 1;
            }
            if x == s - 1 {
                edge[1] += 1;
            }
            if y == 0 {
                edge[2] += 1;
            }
            if y == s - 1 {
                edge[3] += 1;
            }
            if roles[k + 3] < 250 {
                continue;
            }
            let which = if roles[k] > 200 {
                0
            } else if roles[k + 2] > 200 {
                1
            } else {
                continue;
            };
            for c in 0..3 {
                sum[which][c] += f64::from(colors[k + c]);
            }
            sum[which][3] += 1.0;
        }
    }
    let mean = |s: &[f64; 4]| (s[3] > 0.0).then(|| [s[0] / s[3], s[1] / s[3], s[2] / s[3]]);
    // The faceplate on the eyes' row: from the left eye leftward and the right eye rightward, as far as
    // visible paper runs, so a separate paper patch elsewhere on the row does not count.
    let row = (s - 1).min(js::round(drawing.eyes.y) as usize);
    let paper_at = |x: i64| x >= 0 && (x as usize) < s && roles[(row * s + x as usize) * 4 + 2] > 200 && roles[(row * s + x as usize) * 4 + 3] > 250;
    let (mut pl, mut pr) = (js::round(drawing.eyes.left) as i64, js::round(drawing.eyes.right) as i64);
    let plate = paper_at(pl) && paper_at(pr);
    while paper_at(pl - 1) {
        pl -= 1;
    }
    while paper_at(pr + 1) {
        pr += 1;
    }
    Ok(Measure {
        box_: (area > 0).then_some([x0, y0, (x1 + 1) as usize, (y1 + 1) as usize]),
        area: area as f64 / (s * s) as f64,
        edge,
        shell: sum[0][3] / (area.max(1) as f64),
        shell_color: mean(&sum[0]),
        paper_color: mean(&sum[1]),
        plate: plate.then_some((pl as usize, (pr + 1) as usize)),
    })
}

/// Fails with a fixable sentence when a new head is badly framed, has no clear shell, or misplaced eyes.
fn check_quality(drawing: &Drawing) -> Result<(), Fault> {
    let m = measure(drawing)?;
    let say = |text: String| Err(Fault::Drawing(text));
    let Some([x0, y0, x1, y1]) = m.box_ else { return say("The drawing is empty. Draw a head that fills most of the 256-unit box.".into()) };
    for (side, n) in ["left", "right", "top", "bottom"].into_iter().zip(m.edge) {
        if n > MAX_EDGE {
            return say(format!("The head is cut off at the {side} edge. Keep the whole outline inside the box, a few units from each edge."));
        }
    }
    if (x1 - x0).max(y1 - y0) < MIN_SPAN || m.area < MIN_AREA {
        return say(format!("The head is too small ({} by {} units). Make it span about 200 of the 256 units.", x1 - x0, y1 - y0));
    }
    let dx = (x0 + x1) as f64 / 2.0 - 128.0;
    let dy = (y0 + y1) as f64 / 2.0 - 128.0;
    if dx.abs() > MAX_OFFSET.0 || dy.abs() > MAX_OFFSET.1 {
        let sideways = dx.abs() > MAX_OFFSET.0;
        let way = if sideways {
            if dx < 0.0 { "left" } else { "right" }
        } else if dy < 0.0 {
            "up"
        } else {
            "down"
        };
        return say(format!(
            "The head is off-center (its middle is {} units {way}). Center it near 128, 128.",
            js::number(js::round(if sideways { dx.abs() } else { dy.abs() }))
        ));
    }
    let Some(shell) = m.shell_color.filter(|_| m.shell >= MIN_SHELL) else {
        return say(format!(
            "Too little shell shows ({}% of the head). Leave a visible \"shell\" around the faceplate.",
            js::number(js::round(m.shell * 100.0))
        ));
    };
    if let Some(paper) = m.paper_color {
        let ratio = contrast(shell, paper);
        let distance = ((shell[0] - paper[0]).powi(2) + (shell[1] - paper[1]).powi(2) + (shell[2] - paper[2]).powi(2)).sqrt();
        if ratio < MIN_SHELL_CONTRAST && distance < MIN_SHELL_DISTANCE {
            return say(format!(
                "The faceplate blends into the shell (contrast {}:1). Make the \"shell\" clearly darker or a different color than the \"paper\".",
                js::fixed(ratio, 2)
            ));
        }
    }
    let (left, right, y) = (drawing.eyes.left, drawing.eyes.right, drawing.eyes.y);
    let height = (y - y0 as f64) / ((y1 - y0) as f64).max(1.0);
    if height < EYE_BAND.0 || height > EYE_BAND.1 {
        return say(format!(
            "The eyes sit too {} on the head. Put eyes.y in the middle of the faceplate, around the middle of the head.",
            if height < EYE_BAND.0 { "high" } else { "low" }
        ));
    }
    if let Some((pl, pr)) = m.plate {
        let width = (pr - pl) as f64;
        let gap = (right - left) / width;
        let said = js::number(js::round(right - left));
        if gap < MIN_GAP {
            return say(format!(
                "The eyes are too close together for the faceplate ({said} of {} units). Spread them to about 40% of its width.",
                js::number(width)
            ));
        }
        if gap > MAX_GAP {
            return say(format!("The eyes are too far apart for the faceplate ({said} of {} units). Bring them to about 40% of its width.", js::number(width)));
        }
        let (ml, mr) = (left - pl as f64, pr as f64 - right);
        if ml.min(mr) < MIN_BALANCE * ml.max(mr) && (ml - mr).abs() > MAX_IMBALANCE {
            return say(format!(
                "The eyes are off to the {} of the faceplate ({} units of faceplate to the left, {} to the right). Center them on the faceplate.",
                if ml < mr { "left" } else { "right" },
                js::number(js::round(ml)),
                js::number(js::round(mr))
            ));
        }
    }
    Ok(())
}

fn clip(x: f64) -> f64 {
    x.clamp(0.0, 1.0)
}

fn safe(num: f64, den: f64) -> f64 {
    if den > 1e-4 { num / den } else { 0.0 }
}

struct Split {
    planes: Vec<Vec<u8>>,
    kept: Vec<&'static str>,
    own: Vec<String>,
}

/// `botkins-layers.py` for one head: the five layers as straight RGBA, and the fitted own colors.
fn split_layers(pics: &[Vec<u8>; 5], count: usize) -> Result<Split, Fault> {
    let [weights, cover, white, rest, own_pic] = pics;
    let mut planes: Vec<Vec<u8>> = LAYERS.iter().map(|_| vec![0_u8; count * 4]).collect();
    let mut peak = [0.0_f64; 5];
    struct Fit {
        num: [f64; 3],
        den: f64,
        sample: Option<usize>,
    }
    let mut fit = [(); 3].map(|()| Fit { num: [0.0; 3], den: 0.0, sample: None });
    let mut put = |layer: usize, n: usize, rgb: [f64; 3], alpha: f64| {
        for (c, value) in rgb.into_iter().enumerate() {
            planes[layer][n * 4 + c] = byte(clip(value));
        }
        planes[layer][n * 4 + 3] = byte(clip(alpha));
        peak[layer] = peak[layer].max(alpha);
    };
    let premul = |pixels: &[u8], n: usize, c: usize| f64::from(pixels[n * 4 + c]) / 255.0;
    for n in 0..count {
        let a = [0, 1, 2].map(|c| premul(weights, n, c));
        let m = [0, 1, 2].map(|c| premul(cover, n, c));
        let w = premul(white, n, 0);
        let alpha = premul(weights, n, 3);
        let roles = clip(m[0] + m[1] + m[2]);
        let m_rest = clip(alpha - roles);
        let d = 1.0 - m_rest;
        let sa = clip(safe(roles - a[0] - a[1] - a[2], d));
        let sc = safe(w, d).max(0.0);
        let den = d * (1.0 - sa);
        let b = a.map(|a| clip(safe(a, den)));
        let x_paper = b[2];
        let x_accent = clip(safe(b[1], 1.0 - x_paper));
        let x_shell = clip(safe(b[0], 1.0 - b[2] - b[1]));
        put(0, n, [1.0; 3], x_shell);
        put(1, n, [1.0; 3], x_accent);
        put(2, n, [1.0; 3], x_paper);
        let gray = clip(safe(sc, sa));
        put(3, n, [gray; 3], sa);
        put(4, n, [0, 1, 2].map(|c| safe(premul(rest, n, c), m_rest)), m_rest);
        for r in 0..3 {
            if m[r] <= 0.99 {
                continue;
            }
            let (k, off) = (a[r] / m[r], w / m[r]);
            let f = &mut fit[r];
            f.sample.get_or_insert(n);
            f.den += k * k;
            for (c, num) in f.num.iter_mut().enumerate() {
                *num += k * (premul(own_pic, n, c) / m[r] - off);
            }
        }
    }
    // Black and white live entirely in shade. Check coverage, not tint, and keep both phone masks.
    if fit[0].sample.is_none() {
        return Err(Fault::Drawing("The drawing must have a visible shell around the faceplate.".into()));
    }
    let kept: Vec<&'static str> = LAYERS
        .iter()
        .enumerate()
        .filter(|(at, layer)| matches!(**layer, "shade" | "shell" | "paper") || peak[*at] > 0.5 / 255.0)
        .map(|(_, layer)| *layer)
        .collect();
    let own = fit
        .iter()
        .map(|f| match f.sample {
            None => NO_ROLE_COLOR.to_owned(),
            Some(sample) if f.den == 0.0 => hex_of([0, 1, 2].map(|c| premul(own_pic, sample, c))),
            Some(_) => hex_of(f.num.map(|v| v / f.den.max(1e-4))),
        })
        .collect();
    Ok(Split { planes, kept, own })
}

/// Straight RGBA from resvg's premultiplied pixels.
fn unpremultiply(pixels: &[u8]) -> Vec<u8> {
    let mut out = vec![0_u8; pixels.len()];
    for k in (0..pixels.len()).step_by(4) {
        let a = pixels[k + 3];
        if a == 0 {
            continue;
        }
        for c in 0..3 {
            out[k + c] = js::round(f64::from(pixels[k + c]) * 255.0 / f64::from(a)).min(255.0) as u8;
        }
        out[k + 3] = a;
    }
    out
}

fn bounded(images: &[(&str, &str)]) -> Result<(), Fault> {
    let mut total = 0;
    for (name, data) in images {
        if data.len() > AVATAR_LIMITS.image_chars {
            return Err(Fault::Drawing(format!("The drawing's {name} image is too detailed to send. Use fewer, simpler parts.")));
        }
        total += data.len();
    }
    if total > AVATAR_LIMITS.total_image_chars {
        return Err(Fault::Drawing("The drawing's images are too detailed to send. Use fewer, simpler parts.".into()));
    }
    Ok(())
}

/// A compiled face: what a downloaded one carries.
#[derive(Clone, Debug, PartialEq)]
pub struct Face {
    pub drawing: Drawing,
    pub source: String,
    pub shell: String,
    pub ink: String,
    pub own: Vec<String>,
    /// A PNG with the kit's eyes, as base64.
    pub preview: String,
    /// Lossless WebP without eyes, as base64.
    pub original: String,
    /// Lossless WebP for each layer, as base64, by name.
    pub layers: Vec<(String, String)>,
}

impl Face {
    /// The face as the JavaScript hands it on.
    pub fn to_value(&self) -> Value {
        let number = bk_base::json::number;
        let mut layers = Map::new();
        for (name, data) in &self.layers {
            layers.insert(name.clone(), json!(data));
        }
        json!({
            "drawing": self.drawing.to_value(),
            "source": self.source,
            "geometry": {"tx": 0, "ty": 0, "scale": 1, "left": number(self.drawing.eyes.left), "right": number(self.drawing.eyes.right), "y": number(self.drawing.eyes.y)},
            "colors": {"shell": self.shell, "ink": self.ink, "own": self.own},
            "preview": self.preview,
            "original": self.original,
            "layers": layers,
        })
    }
}

fn build(drawing: Drawing, quality: bool) -> Result<Face, Fault> {
    let ink = KIT_INK;
    check_face(&drawing, ink)?;
    if quality {
        check_quality(&drawing)?;
    }
    let source = head_svg(&drawing, ink);
    let preview = base64(&rasterize_png(&source.replacen("width=\"256\" height=\"256\"", &format!("width=\"{PREVIEW_SIZE}\" height=\"{PREVIEW_SIZE}\""), 1))?);
    let original_pixels = rasterize(&body(&drawing, ORIGINAL_SIZE, &own_fill))?.pixels;
    let original = base64(&encode_webp(&unpremultiply(&original_pixels), ORIGINAL_SIZE, ORIGINAL_SIZE)?);
    let mut pics = Vec::new();
    for code in CODES {
        pics.push(rasterize(&body(&drawing, LAYER_SIZE, &|role, fill| paint_code(code, role, fill)))?.pixels);
    }
    let Ok(pics) = <[Vec<u8>; 5]>::try_from(pics) else { return Err(Fault::Broken("The layers couldn't be drawn.".into())) };
    let Split { planes, kept, own } = split_layers(&pics, (LAYER_SIZE * LAYER_SIZE) as usize)?;
    let mut layers = Vec::new();
    for name in kept {
        let at = LAYERS.iter().position(|layer| *layer == name).unwrap_or(0);
        layers.push((name.to_owned(), base64(&encode_webp(&planes[at], LAYER_SIZE, LAYER_SIZE)?)));
    }
    let mut images: Vec<(&str, &str)> = vec![("preview", preview.as_str()), ("original", original.as_str())];
    images.extend(layers.iter().map(|(name, data)| (name.as_str(), data.as_str())));
    bounded(&images)?;
    let shell = drawing.parts.iter().find(|part| part.role == Role::Shell).map(|part| part.fill.clone()).unwrap_or_default();
    let mut own = own;
    own.push(ink.to_owned());
    Ok(Face { drawing, source, shell, ink: ink.to_owned(), own, preview, original, layers })
}

/// Validates and compiles a drawing. Set `quality` for a newly generated drawing, to also refuse poor
/// framing, a hidden or indistinct shell and misplaced eyes; saved drawings compile without it. The
/// drawing is rendered on a thread of its own, off the ones that answer calls.
pub async fn compile(value: &Value, quality: bool) -> Result<Face, Fault> {
    let drawing = validate(value)?;
    tokio::task::spawn_blocking(move || build(drawing, quality)).await.unwrap_or_else(|_| Err(Fault::Broken("The avatar could not be drawn.".into())))
}

#[cfg(test)]
mod tests {
    use bk_base::Json;

    use super::*;
    use crate::avatar::examples::examples;

    fn drawing_of(example: &Value) -> Value {
        let mut drawing = Map::new();
        for key in ["name", "parts", "eyes"] {
            drawing.insert(key.into(), example.at(key).clone());
        }
        Value::Object(drawing)
    }

    #[tokio::test]
    async fn the_released_heads_compile_with_every_check() {
        for example in examples() {
            let face = compile(&drawing_of(example), true).await.unwrap_or_else(|fault| panic!("{}: {}", example.text("name").unwrap_or(""), fault.message()));
            assert!(face.layers.iter().any(|(name, _)| name == "shell"), "{:?}", face.layers.iter().map(|(name, _)| name).collect::<Vec<_>>());
            assert_eq!(face.own.len(), 4);
            assert!(face.source.starts_with("<svg xmlns"));
        }
    }

    #[tokio::test]
    async fn eyes_off_the_faceplate_are_sent_back() {
        let mut drawing = drawing_of(&examples()[0]);
        drawing["eyes"]["left"] = serde_json::json!(30);
        drawing["eyes"]["right"] = serde_json::json!(60);
        let fault = compile(&drawing, false).await.unwrap_err();
        assert!(fault.message().starts_with("The faceplate (a visible \"paper\" part) must cover the left eye"), "{}", fault.message());
    }
}

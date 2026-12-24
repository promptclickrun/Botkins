//! A bot's Botkin as a gadget draws it: one SVG for each pose, made by the design kit's renderer from
//! the bot's look, with nothing that moves (`link/botkin-svg.mjs`, with `customize.js` and
//! `motion/render.js` of `design/botkins-kit`). The JavaScript runs the kit's scripts in a context of
//! their own; they are plain string work, so this does the same string work without a script engine.
//! The kit's files (`motion/catalog.js`, `avatars/*.svg`) are read from the folder it is given, and
//! the renderer always draws for reduced motion, as the host does: no blink and no pose stylesheet,
//! so the output is the same text the gadget gets after the host strips titles and styles.

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Arc,
};

use base64::Engine;
use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::heads::{HEADS, kept_look};
use parking_lot::Mutex;
use regex::{Captures, Regex};
use sha2::{Digest, Sha256};

use super::market::is_face_id;

const PALETTES: [(&str, [&str; 4]); 6] = [
    ("Terracotta", ["#c75e35", "#788449", "#ffe5b7", "#502e1e"]),
    ("Honey", ["#dfa12e", "#a65c39", "#ffebc5", "#553819"]),
    ("Fern", ["#748848", "#dfae52", "#f4e8c4", "#373722"]),
    ("Tidepool", ["#518477", "#dfad58", "#f6e7c7", "#303b30"]),
    ("Bluebell", ["#738da4", "#bf8061", "#f8e5cf", "#32303c"]),
    ("Fig", ["#946079", "#b99655", "#f7e1cf", "#482d39"]),
];
const EYE_STYLES: [&str; 6] = ["Oval", "Button", "Smile", "Sleepy", "Wink", "Curious"];
const KEPT: usize = 64;

/// Each pose a gadget shows, as the kit's state and, where it differs, eyes.
pub fn pose(name: &str) -> Option<(&'static str, Option<&'static str>)> {
    Some(match name {
        "ready" => ("Idle", None),
        "listening" => ("Listening", None),
        "working" => ("Thinking", None),
        // The kit has no talking pose: the app shows talking as listening too. Smiling eyes tell them apart.
        "speaking" => ("Listening", Some("Smile")),
        "needs" => ("Needs input", None),
        "waiting" => ("Waiting", None),
        "sleepy" => ("Idle", Some("Sleepy")),
        _ => return None,
    })
}

fn title(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

fn regex(text: &str) -> Regex {
    Regex::new(text).unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}"))
}

fn rgb(hex: &str) -> [f64; 3] {
    let channel = |at: usize| f64::from(u8::from_str_radix(hex.get(at..at + 2).unwrap_or("00"), 16).unwrap_or(0));
    [channel(1), channel(3), channel(5)]
}

/// The kit's tint: the original color's lightness, spread over the target color.
fn tint(original: &str, target: &str, role: &str) -> String {
    let [r, g, b] = rgb(original);
    let value = (r.max(g).max(b) + r.min(g).min(b)) / 510.0;
    let pivot = if role == "paper" { 0.86 } else { 0.49 };
    let amount = if value < pivot { value / pivot } else { (value - pivot) / (1.0 - pivot) };
    let result = rgb(target).map(|c| js::round(if value < pivot { c * amount } else { c + (255.0 - c) * amount }));
    format!("#{}", result.map(|c| format!("{:02x}", c as i64)).join(""))
}

/// What a look asks for, with the kit's defaults filled in.
struct Parts {
    id: String,
    /// A palette's name, or four colors.
    palette: Value,
    eyes: Option<&'static str>,
}

/// The kit's states, badges and colors (`motion/catalog.js`).
struct Catalog(Value);

fn read_catalog(dir: &Path) -> Result<Catalog> {
    let text = std::fs::read_to_string(dir.join("motion/catalog.js")).map_err(|error| Error::new(format!("The design kit has no catalog: {error}")))?;
    let (start, end) = (text.find('{'), text.rfind('}'));
    let (Some(start), Some(end)) = (start, end) else { return Err(Error::new("The design kit's catalog can't be read.")) };
    let value: Value = serde_json::from_str(&text[start..=end]).map_err(|_| Error::new("The design kit's catalog can't be read."))?;
    Ok(Catalog(value))
}

/// Gives a downloaded or generated face's source by its id.
pub type Installed = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// The renderer of the kit in a folder.
pub struct Botkin {
    dir: PathBuf,
    catalog: Catalog,
    version: String,
    installed: Installed,
    heads: Mutex<std::collections::HashMap<String, Option<String>>>,
    made: Mutex<VecDeque<(String, String)>>,
}

impl Botkin {
    /// The renderer for the kit in `dir`, or nothing when there is no kit there. `installed` gives a
    /// downloaded or generated face's source by its id.
    pub fn open(dir: &Path, installed: Installed) -> Option<Self> {
        let render = std::fs::read(dir.join("motion/render.js")).ok()?;
        let customize = std::fs::read(dir.join("customize.js")).ok()?;
        let catalog = read_catalog(dir).ok()?;
        // The kit's own files go into the id, so a new kit gives every gadget its faces again.
        let digest = Sha256::digest([render, customize].concat());
        let version: String = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest).chars().take(8).collect();
        Some(Self { dir: dir.to_path_buf(), catalog, version, installed, heads: Mutex::new(Default::default()), made: Mutex::new(VecDeque::new()) })
    }

    fn head(&self, id: &str) -> Option<String> {
        if is_face_id(id) {
            return (self.installed)(id);
        }
        let mut heads = self.heads.lock();
        heads
            .entry(id.to_owned())
            .or_insert_with(|| {
                let file = self.dir.join("avatars").join(format!("{id}.svg"));
                (!id.is_empty() && id.chars().all(|c| c.is_ascii_lowercase()) && file.exists()).then(|| std::fs::read_to_string(file).ok()).flatten()
            })
            .clone()
    }

    fn parts(&self, look: &Value) -> Parts {
        let look = kept_look(look);
        let head = look.text("head").filter(|head| self.head(head).is_some()).unwrap_or(HEADS[0]).to_owned();
        let colors = look.list("colors");
        let palette = if look.text("palette") == Some("custom") && colors.len() == 4 {
            Value::Array(colors.iter().map(|color| json!(js::string(color))).collect())
        } else {
            match look.text("palette").map(title) {
                Some(name) if name == "Original" || PALETTES.iter().any(|(known, _)| *known == name) => json!(name),
                _ => json!("Original"),
            }
        };
        let eyes = look.text("eyes").map(title).and_then(|name| EYE_STYLES.iter().find(|style| **style == name).copied());
        Parts { id: head, palette, eyes }
    }

    /// Names a look's set of faces.
    pub fn look_id(&self, look: &Value) -> String {
        let Parts { id, palette, eyes } = self.parts(look);
        let text = js::stringify(&json!([self.version, id, palette, eyes]));
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(text.as_bytes())).chars().take(16).collect()
    }

    /// The SVG of a look in a pose, or nothing for a pose that isn't one.
    pub fn svg(&self, look: &Value, pose_name: &str) -> Result<Option<String>> {
        let Some((state, pose_eyes)) = pose(pose_name) else { return Ok(None) };
        let Parts { id, palette, eyes } = self.parts(look);
        // The look's own eyes stand for the bot at rest; the other poses have the kit's expressions.
        let chosen = pose_eyes.or(if pose_name == "ready" { eyes } else { None });
        let key = js::stringify(&json!([id, palette, chosen, state]));
        if let Some((_, svg)) = self.made.lock().iter().find(|(made, _)| *made == key) {
            return Ok(Some(svg.clone()));
        }
        let Some(source) = self.head(&id) else { return Err(Error::new("The head has no artwork.")) };
        let svg = self.render_state(&source, state, &palette, chosen)?;
        // A title and the blink's stylesheet mean nothing to a gadget.
        let svg = regex(r"<title>[\s\S]*?</title>").replace_all(&svg, "").into_owned();
        let svg = regex(r"<style[\s\S]*?</style>").replace_all(&svg, "").into_owned();
        let mut made = self.made.lock();
        made.push_back((key, svg.clone()));
        while made.len() > KEPT {
            made.pop_front();
        }
        Ok(Some(svg))
    }

    /// `BotkinsMotion.render(source, state, { palette, reducedMotion: true, eyes })`.
    fn render_state(&self, source: &str, state_name: &str, palette: &Value, eyes: Option<&str>) -> Result<String> {
        let state = self.catalog.0.at("states").at(state_name);
        if !state.is_object() {
            return Err(Error::new(format!("Unknown Botkins state: {state_name}")));
        }
        let styled = render_eyes(source, eyes.or(state.text("eyes")).unwrap_or("Oval"), palette)?;
        let mouth = match state.text("mouth") {
            Some("smile") => Some("m-6 0q6 7 12 0"),
            Some("laugh") => Some("m-8 0q8 4 16 0-1 14-9 12-6-1-7-12z"),
            Some("sad") => Some("m-6 3q6-8 12 0"),
            _ => None,
        };
        let from = styled.find("</title>").map_or(0, |at| at + 8);
        let to = styled.rfind("</svg>").unwrap_or(styled.len());
        let mut head = styled.get(from..to.max(from)).unwrap_or("").to_owned();
        if let Some(mouth) = mouth {
            let anchored = regex(r#"(?i)(<g data-layer="eyes" data-anchors="([\d.,]+)" fill="(#[\da-f]+)">)"#);
            head = anchored
                .replace(&head, |found: &Captures| {
                    let numbers: Vec<f64> = found[2].split(',').map(js::parse_number).collect();
                    let (a, b, y) = (
                        numbers.first().copied().unwrap_or(f64::NAN),
                        numbers.get(1).copied().unwrap_or(f64::NAN),
                        numbers.get(2).copied().unwrap_or(f64::NAN),
                    );
                    let ink = &found[3];
                    let fill = if state.text("mouth") == Some("laugh") { ink } else { "none" };
                    format!(
                        "{}<path transform=\"translate({} {})\" d=\"{mouth}\" fill=\"{fill}\" stroke=\"{ink}\" stroke-width=\"3\" stroke-linecap=\"round\"/>",
                        &found[1],
                        js::number((a + b) / 2.0),
                        js::number(y + 17.0)
                    )
                })
                .into_owned();
        }
        let name = state_name.to_lowercase().replace(' ', "-");
        let badge_name = state.text("badge").unwrap_or("");
        let badge = match self.catalog.0.at("icons").text(badge_name).filter(|icon| !icon.is_empty()) {
            Some(icon) => {
                let filled = ["heart", "spark", "drop"].contains(&badge_name);
                let color = self.catalog.0.at("colors").text(state.text("color").unwrap_or("")).unwrap_or("undefined");
                format!(
                    "<g transform=\"translate(191 181)\"><circle cx=\"22\" cy=\"22\" r=\"24\" fill=\"#fff1d8\" stroke=\"#644533\" stroke-width=\"2\"/><circle cx=\"22\" cy=\"22\" r=\"20\" fill=\"{color}\"/><path transform=\"translate(8 8) scale(.875)\" d=\"{icon}\" fill=\"{}\" stroke=\"#392a22\" stroke-width=\"{}\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></g>",
                    if filled { "#fff1d8" } else { "none" },
                    if badge_name == "dots" { "5" } else { "2.7" }
                )
            }
            None => String::new(),
        };
        let given = regex(r"<title>([^<]*)").captures(&styled).map(|found| found[1].to_owned()).unwrap_or_default();
        Ok(format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 256 256\" width=\"256\" height=\"256\"><title>{given} · {state_name}</title><g class=\"bk-{name}\">{head}</g>{badge}</svg>"
        ))
    }
}

/// `Botkins.render(source, eyes, palette, { reducedMotion: true })`: the head in a palette, with the
/// eyes drawn in a style.
fn render_eyes(source: &str, eyes: &str, palette: &Value) -> Result<String> {
    let colors: Option<Vec<String>> = match palette {
        Value::Array(list) => Some(list.iter().map(js::string).collect()),
        other => other
            .as_str()
            .and_then(|name| PALETTES.iter().find(|(known, _)| *known == name))
            .map(|(_, colors)| colors.iter().map(|color| (*color).to_owned()).collect()),
    };
    if let Some(colors) = &colors {
        let hex = regex(r"(?i)^#[a-f\d]{6}$");
        if colors.len() != 4 || colors.iter().any(|color| !hex.is_match(color)) {
            return Err(Error::new("Expected four hex colors."));
        }
    }
    let source = regex(r#"<style data-layer="blink">[\s\S]*?</style>"#).replace_all(source, "").into_owned();
    let art = match &colors {
        Some(colors) => regex(r#"<path data-role="(shell|accent|paper)"[^>]*>"#)
            .replace_all(&source, |tag: &Captures| {
                let role = &tag[1];
                let target = &colors[["shell", "accent", "paper"].iter().position(|known| *known == role).unwrap_or(0)];
                regex(r"(?i)#[a-f\d]{6}").replace_all(&tag[0], |color: &Captures| tint(&color[0], target, role)).into_owned()
            })
            .into_owned(),
        None => source,
    };
    let anchored = regex(r#"<g data-layer="eyes" data-anchors="([^"]+)"[^>]*>[\s\S]*?</g>"#);
    Ok(anchored
        .replace(&art, |found: &Captures| {
            let anchors = &found[1];
            let numbers: Vec<f64> = anchors.split(',').map(js::parse_number).collect();
            let at = |i: usize| numbers.get(i).copied().unwrap_or(f64::NAN);
            let (left, right, y) = (at(0), at(1), at(2));
            let ink = colors.as_ref().map_or("#593515".to_owned(), |colors| colors[3].clone());
            let pair: String = [left, right]
                .iter()
                .enumerate()
                .map(|(i, x)| {
                    if eyes == "Smile" || eyes == "Sleepy" || (eyes == "Wink" && i == 1) {
                        let bend = if eyes == "Sleepy" { "7" } else { "-11" };
                        return format!(
                            "<path d=\"M{} {}q9 {bend} 18 0\" stroke=\"{ink}\" stroke-width=\"5.5\" stroke-linecap=\"round\" fill=\"none\"/>",
                            js::number(x - 9.0),
                            js::number(y + 3.0)
                        );
                    }
                    let ry = if eyes == "Button" {
                        "8.5"
                    } else if eyes == "Curious" && i == 1 {
                        "12"
                    } else {
                        "17"
                    };
                    let cy = if eyes == "Curious" && i == 0 { y - 3.0 } else { y };
                    format!("<ellipse cx=\"{}\" cy=\"{}\" rx=\"8.5\" ry=\"{ry}\"/>", js::number(*x), js::number(cy))
                })
                .collect();
            format!("<g data-layer=\"eyes\" data-anchors=\"{anchors}\" fill=\"{ink}\">{pair}</g>")
        })
        .into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kit() -> Option<Botkin> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/design/botkins-kit");
        Botkin::open(&dir, Arc::new(|_| None))
    }

    #[test]
    fn a_look_is_drawn_in_each_pose() {
        let Some(kit) = kit() else { return };
        let look = json!({"head": "luna", "palette": "honey", "eyes": "wink"});
        let ready = kit.svg(&look, "ready").unwrap().unwrap();
        assert!(ready.starts_with("<svg xmlns") && !ready.contains("<title>") && !ready.contains("<style"));
        assert!(ready.contains("#593515") || ready.contains("#553819"));
        assert!(kit.svg(&look, "dancing").unwrap().is_none());
        assert_eq!(kit.look_id(&look).len(), 16);
    }
}

//! The Phosphor catalog widgets draw their icons from, and how an icon is put among a widget's
//! artwork (`widget-icon-catalog.mjs`). The catalog is baked into `data/phosphor.json.gz` by
//! `tests/generate-icons.mjs`, so a fresh install needs no icon package.

use std::collections::HashMap;
use std::io::Read;
use std::sync::OnceLock;

use bk_base::{Error, Json, Map, Result, Value, js};
use serde_json::json;

use crate::widget::art::{normalize_art, normalize_path};
use crate::widget::geometry::{BOXES, placed_artwork};

const BYTES: usize = 12_288;

/// An icon of the catalog.
pub struct Icon {
    pub name: String,
    pub tags: Vec<String>,
}

/// Every icon, its other names, and the path data of each weight.
pub struct Catalog {
    pub icons: Vec<Icon>,
    names: HashMap<String, String>,
    pub weights: Vec<String>,
    paths: HashMap<(String, String), Vec<Layer>>,
}

/// One layer of an icon: its path data and its opacity, when it has one.
type Layer = (String, Option<f64>);

impl Catalog {
    /// The catalog this build carries.
    pub fn get() -> &'static Catalog {
        static CATALOG: OnceLock<Catalog> = OnceLock::new();
        CATALOG.get_or_init(|| Catalog::load(include_bytes!("../../data/phosphor.json.gz")).expect("the baked icon catalog is valid"))
    }

    fn load(bytes: &[u8]) -> Result<Catalog> {
        let mut text = String::new();
        flate2::read::GzDecoder::new(bytes).read_to_string(&mut text)?;
        let raw: Value = serde_json::from_str(&text)?;
        let mut icons = Vec::new();
        let mut names = HashMap::new();
        for entry in raw.list("icons") {
            let [name, alias, tags] = entry.as_array().map(Vec::as_slice).unwrap_or_default() else { continue };
            let Some(name) = name.as_str() else { continue };
            names.insert(name.to_owned(), name.to_owned());
            if let Some(alias) = alias.as_str() {
                names.insert(alias.to_owned(), name.to_owned());
            }
            icons.push(Icon { name: name.to_owned(), tags: tags.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect() });
        }
        let weights: Vec<String> = raw.list("weights").iter().filter_map(Value::as_str).map(str::to_owned).collect();
        let mut paths = HashMap::new();
        for (weight, by_name) in raw.at("paths").as_object().into_iter().flatten() {
            for (name, layers) in by_name.as_object().into_iter().flatten() {
                let layers =
                    layers.as_array().into_iter().flatten().filter_map(|l| Some((l.get(0)?.as_str()?.to_owned(), l.get(1).and_then(Value::as_f64)))).collect();
                paths.insert((weight.clone(), name.clone()), layers);
            }
        }
        Ok(Catalog { icons, names, weights, paths })
    }

    /// The catalog's name for a name or an alias.
    pub fn name_of(&self, key: &str) -> Option<&str> {
        self.names.get(key).map(String::as_str)
    }

    /// The layers of an icon in a weight, as `{ d, opacity? }` with the path data rewritten; none
    /// for a name or weight the catalog does not have.
    pub fn paths(&self, key: &str, weight: &str) -> Result<Vec<Value>> {
        let Some(name) = self.name_of(key) else { return Ok(Vec::new()) };
        if !self.weights.iter().any(|w| w == weight) {
            return Ok(Vec::new());
        }
        let layers = self.paths.get(&(weight.to_owned(), name.to_owned())).map_or(&[][..], Vec::as_slice);
        layers
            .iter()
            .map(|(d, opacity)| {
                let mut layer = Map::new();
                layer.insert("d".into(), Value::String(normalize_path(d, "path d")?.d));
                if let Some(opacity) = opacity {
                    layer.insert("opacity".into(), crate::widget::num(*opacity));
                }
                Ok(Value::Object(layer))
            })
            .collect()
    }
}

/// The icon at every supported size, which a single saved entry can be placed at without another
/// save. Stock accents are all six-digit colors; paths stay apart from the editable art.
pub fn check_placed_icon(art: Option<&Value>, icon: &Value, icon_paths: &[Value], kind: &str) -> Result<()> {
    for (size, ..) in BOXES {
        let scene = placed_artwork(art, icon, icon_paths, size, "#000000");
        normalize_art(Some(&scene), kind)?;
        // normalizeArt rounds reserve.fraction; snapshots serialize the full-precision value.
        if js::stringify(&scene).len() > BYTES {
            return Err(Error::new("Widget art: keep the art and icon under 12 KB."));
        }
    }
    Ok(())
}

/// Puts a chosen icon on a widget, or takes its icon away for `null`.
pub fn apply_widget_icon(widget: &mut Map, choice: &Value) -> Result<()> {
    if choice.is_null() {
        widget.shift_remove("icon");
        widget.shift_remove("iconPaths");
        return Ok(());
    }
    let catalog = Catalog::get();
    let asked = choice.text("name").unwrap_or_default();
    let Some(name) = catalog.name_of(asked) else {
        let matches: Vec<&str> =
            catalog.icons.iter().filter(|i| i.name.contains(asked) || i.tags.iter().any(|t| t == asked)).take(6).map(|i| i.name.as_str()).collect();
        return Err(Error::new(format!(
            "Unknown Phosphor icon.{}",
            if matches.is_empty() { " Choose a catalog name or omit icon.".to_owned() } else { format!(" Try {}.", matches.join(", ")) }
        )));
    };
    let art = widget.get("art");
    let has_ring = |scene: Option<&Value>| scene.is_some_and(|s| s.list("layers").iter().any(|l| l.text("type") == Some("ring")));
    let ring = has_ring(art) || BOXES.iter().any(|(size, ..)| has_ring(art.and_then(|a| a.get(*size))));
    let position = choice.text("position").unwrap_or(if ring { "ring" } else { "right" });
    if position == "ring" && !ring {
        return Err(Error::new("An icon in a ring needs a ring layer in art."));
    }
    let weight = choice.text("weight").unwrap_or("duotone");
    let icon_paths = catalog.paths(name, weight)?;
    let mut icon = choice.as_object().cloned().unwrap_or_default();
    icon.insert("name".into(), json!(name));
    icon.insert("weight".into(), json!(weight));
    icon.insert("position".into(), json!(position));
    let icon = Value::Object(icon);
    check_placed_icon(widget.get("art"), &icon, &icon_paths, widget.at("kind").as_str().unwrap_or_default())?;
    widget.insert("icon".into(), icon);
    widget.insert("iconPaths".into(), Value::Array(icon_paths));
    Ok(())
}

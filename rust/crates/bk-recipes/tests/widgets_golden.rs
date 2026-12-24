//! The widget pipeline, held to what the JavaScript modules answer (`tests/golden/widgets.json.gz`):
//! path and art rewriting, the icon catalog, and a layout compiled, painted and rasterized.

mod common;

use base64::Engine as _;
use bk_base::{Json, Map, Value, js};
use bk_recipes::widget::art::{fallback_style, normalize_art, normalize_path};
use bk_recipes::widget::bindings::check_widget_input;
use bk_recipes::widget::drawing::{SvgOptions, drawing_svg, drawing_words, read_drawing};
use bk_recipes::widget::icons::{Catalog, apply_widget_icon};
use bk_recipes::widget::raster::render_pixels;
use bk_recipes::widget::tree::compile_widget;
use common::{golden, hash};
use serde_json::json;

fn answer(result: Result<Value, String>) -> Value {
    match result {
        Ok(out) => json!({ "out": out }),
        Err(err) => json!({ "err": err }),
    }
}

fn hashed(value: &Value) -> String {
    hash(&js::stringify(value))
}

fn failure(error: bk_base::Error) -> String {
    error.message().to_owned()
}

fn compiled(record: &Value) -> Result<Value, String> {
    let (layout, data) = (record.at("layout"), record.at("data"));
    check_widget_input(layout, data, &["small", "medium", "large", "extraLarge", "tall"], &|s| s.to_owned()).map_err(failure)?;
    let compiled = compile_widget(layout, data).map_err(|e| failure(e.error))?;
    let faces = compiled.drawing.at("faces").as_object().cloned().unwrap_or_default();
    let mut svgs = Vec::new();
    let mut pixels = Vec::new();
    for face in faces.values() {
        for mode in ["light", "dark", "tinted"] {
            svgs.push(Value::String(drawing_svg(face, mode, &SvgOptions::default()).map_err(failure)?));
        }
    }
    for face in faces.values() {
        let layers: Vec<Value> = face.list("layers").iter().filter(|l| !matches!(l.text("type"), Some("text" | "action"))).cloned().collect();
        let flat = json!({ "width": face.at("width"), "height": face.at("height"), "background": face.at("background"), "layers": layers });
        let options = SvgOptions { width: face.number("width"), height: face.number("height"), ..SvgOptions::default() };
        let raw = render_pixels(&drawing_svg(&flat, "dark", &options).map_err(failure)?).map_err(failure)?;
        pixels.push(json!(hash(&base64::engine::general_purpose::STANDARD.encode(raw))));
    }
    let words: Vec<Value> = faces.values().map(|f| json!(drawing_words(f))).collect();
    Ok(json!({
        "drawing": hashed(&compiled.drawing), "items": compiled.items, "svg": hashed(&Value::Array(svgs)),
        "words": hashed(&Value::Array(words)), "pixels": pixels, "read": hashed(&read_drawing(&compiled.drawing).unwrap_or(Value::Null)),
    }))
}

#[test]
fn the_widget_pipeline_answers_as_the_javascript_does() {
    let records = golden("widgets");
    let first_art = records.iter().find(|r| r.text("k") == Some("art")).expect("an art").at("art").clone();
    let mut mismatches = Vec::new();
    for record in &records {
        let kind = record.text("k").unwrap_or_default();
        let got = match kind {
            "path" => answer(normalize_path(record.text("d").unwrap_or_default(), "p").map(|p| json!({ "d": p.d, "segments": p.segments })).map_err(failure)),
            "art" => answer(
                normalize_art(Some(record.at("art")), record.text("kind").unwrap_or_default())
                    .map(|art| {
                        art.map_or(Value::Null, |art| json!({ "h": hashed(&art), "bytes": js::len(&js::stringify(&art)), "style": fallback_style(&art) }))
                    })
                    .map_err(failure),
            ),
            "icon" => answer(
                Catalog::get()
                    .paths(record.text("name").unwrap_or_default(), record.text("weight").unwrap_or_default())
                    .map(|paths| json!(hashed(&Value::Array(paths))))
                    .map_err(failure),
            ),
            "apply" => {
                let mut widget = Map::new();
                widget.insert("kind".into(), json!("list"));
                if record.number("art") == Some(1.0) {
                    widget.insert("art".into(), normalize_art(Some(&first_art), "list").expect("art").expect("art"));
                }
                answer(
                    apply_widget_icon(&mut widget, record.at("choice"))
                        .map(|()| widget.get("icon").map_or(Value::Null, |icon| json!({ "icon": icon, "h": hashed(&widget["iconPaths"]) })))
                        .map_err(failure),
                )
            }
            "compile" => answer(compiled(record)),
            other => panic!("unknown record {other}"),
        };
        let want = if record.has("err") { json!({ "err": record.at("err") }) } else { json!({ "out": record.at("out") }) };
        if got != want {
            let name = record.text("name").or(record.text("d")).or(record.text("kind")).unwrap_or_default();
            mismatches.push(format!("{kind} {name}:\n  want {}\n  got  {}", js::stringify(&want), js::stringify(&got)));
        }
    }
    assert!(mismatches.is_empty(), "{} differ:\n{}", mismatches.len(), mismatches.join("\n"));
}

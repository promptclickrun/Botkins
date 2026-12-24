//! The screen of a node: what displays there are, a picture of one, and pointer and keyboard input
//! (`screen.info`, `screen.capture`, `screen.input`). Follows node-screen.mjs.
//!
//! What draws the screen and posts the input is the shell of the app ([`Screen`], [`Injector`]).

use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_computer::{
    Screen,
    events::clean_events,
    neighbours::{DisplayInfo, Injection, Injector},
};

/// The largest picture that is sent.
pub const MAX_SCREENSHOT_BYTES: usize = 512 * 1024;

fn clamp(value: &Value, low: f64, high: f64, fallback: f64) -> f64 {
    value.as_f64().filter(|number| number.is_finite()).map_or(fallback, |number| js::round(number).clamp(low, high))
}

/// Which display is meant: the one asked for, else the primary, else the first.
fn choose<'a>(displays: &'a [Value], requested: Option<&str>) -> Option<&'a Value> {
    let id = |display: &Value| js::string(display.at("id"));
    requested
        .and_then(|requested| displays.iter().find(|display| id(display) == requested))
        .or_else(|| displays.iter().find(|display| json::truthy(display.at("primary"))))
        .or_else(|| displays.first())
}

fn requested_display(payload: &Value) -> Option<String> {
    payload.text("display").map(js::trim).filter(|display| !display.is_empty()).map(str::to_owned)
}

/// The displays of this node and what the system lets the app do.
pub async fn node_screen_info(screen: Option<&Arc<dyn Screen>>) -> Result<Value> {
    let Some(screen) = screen else { return Ok(json!({"available": false, "displays": [], "permissions": null})) };
    let displays = screen.displays().await?;
    let permissions = match screen.permissions() {
        Some(asked) => asked.await?,
        None => Value::Null,
    };
    Ok(json!({"available": true, "displays": displays, "permissions": permissions}))
}

/// A picture of one display, as base64 of a JPEG that is cut to a size.
pub async fn node_screen_capture(screen: Option<&Arc<dyn Screen>>, payload: &Value) -> Result<Value> {
    let Some(screen) = screen else { refuse!("Screen capture is not available on this node.") };
    let displays = screen.displays().await?;
    let requested = requested_display(payload);
    let chosen = choose(&displays, requested.as_deref());
    let display_id = requested.clone().unwrap_or_else(|| chosen.map_or_else(|| "1".into(), |display| js::string(display.at("id"))));
    let (mut max_width, mut quality) = (clamp(payload.at("maxWidth"), 320.0, 1920.0, 1280.0), clamp(payload.at("quality"), 25.0, 85.0, 65.0));
    let mut frame = screen.capture(&display_id, max_width as u32, quality as u8).await?;
    if frame.jpeg.is_empty() {
        refuse!("Screen capture returned no image data.");
    }
    // A picture over the limit of the transport is taken once more, smaller.
    if frame.jpeg.len() > MAX_SCREENSHOT_BYTES {
        max_width = max_width.min(960.0);
        quality = quality.min(45.0);
        frame = screen.capture(&display_id, max_width as u32, quality as u8).await?;
    }
    if frame.jpeg.is_empty() || frame.jpeg.len() > MAX_SCREENSHOT_BYTES {
        refuse!("Screenshot exceeds the {MAX_SCREENSHOT_BYTES}-byte limit.");
    }
    let size = |own: Option<f64>, key: &str| own.or_else(|| chosen.and_then(|display| display.number(key))).unwrap_or(0.0);
    Ok(json!({
        "displayId": display_id,
        "width": json::number(size(frame.width, "width")),
        "height": json::number(size(frame.height, "height")),
        "mime": "image/jpeg",
        "bytes": frame.jpeg.len(),
        "dataBase64": STANDARD.encode(&frame.jpeg),
    }))
}

fn display_info(raw: &Value) -> Option<DisplayInfo> {
    let id = match raw.at("id") {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    Some(DisplayInfo {
        id,
        label: raw.text("label").map(str::to_owned),
        width: raw.number("width").unwrap_or(0.0),
        height: raw.number("height").unwrap_or(0.0),
        primary: raw.at("primary") == &Value::Bool(true),
    })
}

/// Checks pointer, keyboard and scroll events and posts them on a display.
pub async fn node_screen_input(screen: Option<&Arc<dyn Screen>>, injector: Option<&Arc<dyn Injector>>, payload: &Value) -> Result<Value> {
    let (events, _) = clean_events(payload.at("events"), false)?;
    if events.is_empty() {
        return Ok(json!({"ok": true, "count": 0}));
    }
    let displays = match screen {
        Some(screen) => screen.displays().await?,
        None => Vec::new(),
    };
    let requested = requested_display(payload);
    let chosen = choose(&displays, requested.as_deref());
    let display_id = requested.clone().unwrap_or_else(|| chosen.map_or_else(|| "1".into(), |display| js::string(display.at("id"))));
    let Some(injector) = injector else { refuse!("Screen input injection is not available on this platform.") };
    let all: Vec<DisplayInfo> = displays.iter().filter_map(display_info).collect();
    let display = all.iter().find(|display| display.id == display_id).cloned().unwrap_or_else(|| DisplayInfo {
        id: display_id.clone(),
        label: None,
        width: 0.0,
        height: 0.0,
        primary: false,
    });
    let bounds = match screen.and_then(|screen| screen.input_bounds(&display_id)) {
        Some(found) => Some(found?),
        None => None,
    };
    let count = events.len();
    injector.inject(Injection { display, displays: all, bounds, events }).await.map_err(|error: Error| error)?;
    Ok(json!({"ok": true, "displayId": display_id, "count": count}))
}

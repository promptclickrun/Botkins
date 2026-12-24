//! Compiles a design off the event loop and draws its sheets (`widget-review.mjs` and
//! `widget-review-worker.mjs`). Text shaping, rasterization and the pixel checks never run on the
//! workspace or Link event loop, and only a few run at once.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use bk_base::{Error, Json, Result, Value, json};
use tokio::sync::Semaphore;

use crate::widget::bindings::check_widget_input;
use crate::widget::drawing::{SvgOptions, drawing_svg};
use crate::widget::geometry::families;
use crate::widget::marks::MODES;
use crate::widget::proof::WidgetProofError;
use crate::widget::raster::{Unreadable, render_png};
use crate::widget::tree::compile_widget;

const ACTIVE: usize = 2;
const QUEUED: usize = 16;
const LIMIT: Duration = Duration::from_secs(30);

static SLOTS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(ACTIVE)));
static WAITING: AtomicUsize = AtomicUsize::new(0);

/// A checked design.
#[derive(Debug)]
pub struct Reviewed {
    pub drawing: Value,
    pub items: Vec<Value>,
    /// The sheets, one for each mode, when a preview was asked for.
    pub images: Vec<Value>,
    pub layout: Value,
    pub data: Value,
}

/// Why a design was refused: a sentence, with the sheets that show it when a preview was asked for.
#[derive(Debug)]
pub enum Refused {
    Plain(Error),
    Proof(WidgetProofError),
}

impl Refused {
    /// What a person is told.
    pub fn message(&self) -> &str {
        match self {
            Self::Plain(error) => error.message(),
            Self::Proof(proof) => proof.message(),
        }
    }
}

impl From<Error> for Refused {
    fn from(error: Error) -> Self {
        Self::Plain(error)
    }
}

/// Three images keep every size in the most recent model context even when older proofs are
/// evicted. The SVG comes from the actual chat renderer.
fn sheet(faces: &Value, mode: &str) -> Result<String> {
    let positions = [("small", 16, 36), ("medium", 192, 36), ("large", 16, 236), ("extraLarge", 16, 616), ("tall", 732, 36)];
    let mut pieces = String::new();
    for (size, x, y) in positions {
        let face = faces.get(size).unwrap_or_else(|| faces.at("large"));
        let (width, height) = crate::widget::geometry::widget_box(size);
        let options = SvgOptions { width: Some(width), height: Some(height), ..SvgOptions::default() };
        let png = render_png(&drawing_svg(face, mode, &options)?)?;
        let fallback = if faces.has(size) { "" } else { " (large fallback)" };
        pieces.push_str(&format!(
            "<text x=\"{x}\" y=\"{}\" fill=\"#fff\" font-size=\"14\">{size} / {mode}{fallback}</text><image x=\"{x}\" y=\"{y}\" width=\"{}\" height=\"{}\" xlink:href=\"data:image/png;base64,{png}\"/>",
            y - 9,
            bk_base::js::number(width),
            bk_base::js::number(height)
        ));
    }
    render_png(&format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"1088\" height=\"972\"><rect width=\"1088\" height=\"972\" fill=\"#353943\"/>{pieces}</svg>"
    ))
}

fn proofs(faces: &Value, preview: bool) -> Result<Vec<Value>> {
    if !preview {
        return Ok(Vec::new());
    }
    MODES.iter().map(|mode| Ok(json!({ "type": "image", "mimeType": "image/png", "data": sheet(faces, mode)? }))).collect()
}

/// The drawing, the items and the sheets of a design that was drawn.
type Drawn = (Value, Vec<Value>, Vec<Value>);

/// Why a design was not drawn, and the sheets that show it.
type Refusal = (String, Vec<Value>);

/// What one worker does: the drawing and the items of a design, and the sheets of a preview.
fn work(layout: &Value, data: &Value, preview: bool) -> std::result::Result<Drawn, Refusal> {
    match compile_widget(layout, data) {
        Ok(compiled) => {
            let images = proofs(compiled.drawing.at("faces"), preview).map_err(|e| (e.message().to_owned(), Vec::new()))?;
            Ok((compiled.drawing, compiled.items, images))
        }
        Err(Unreadable { error, faces }) => {
            let images = faces.map(|faces| proofs(&faces, preview)).transpose().ok().flatten().unwrap_or_default();
            let message = if error.message().is_empty() { "Could not check the widget drawing.".to_owned() } else { error.message().to_owned() };
            Err((message, images))
        }
    }
}

/// Checks a design and compiles it. Two run at once and sixteen wait; one that takes more than 30
/// seconds is given up on. A preview also draws the sheets a bot inspects.
pub async fn review_widget(scrub: &(dyn Fn(&str) -> String + Sync), layout: &Value, data: &Value, preview: bool) -> std::result::Result<Reviewed, Refused> {
    check_widget_input(layout, data, &families().collect::<Vec<_>>(), scrub)?;
    if WAITING.load(Ordering::SeqCst) >= QUEUED {
        return Err(Error::new("Several widget drawings are in progress. Try this design again after they finish.").into());
    }
    let permit = match SLOTS.clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            WAITING.fetch_add(1, Ordering::SeqCst);
            let permit = SLOTS.clone().acquire_owned().await;
            WAITING.fetch_sub(1, Ordering::SeqCst);
            permit.map_err(|_| Error::new("Widget review stopped before it produced a drawing."))?
        }
    };
    let (own_layout, own_data) = (layout.clone(), data.clone());
    // The permit goes with the work: a design given up on still holds its place until it ends.
    let job = tokio::task::spawn_blocking(move || {
        let done = work(&own_layout, &own_data, preview);
        drop(permit);
        done
    });
    let done = match tokio::time::timeout(LIMIT, job).await {
        Err(_) => return Err(Error::new("Widget review took too long. Reduce repeated elements or path detail.").into()),
        Ok(Err(_)) => return Err(Error::new("Widget review stopped before it produced a drawing.").into()),
        Ok(Ok(done)) => done,
    };
    match done {
        Ok((drawing, items, images)) => Ok(Reviewed { drawing, items, images, layout: layout.clone(), data: data.clone() }),
        Err((message, images)) if preview && !images.is_empty() => Err(Refused::Proof(WidgetProofError::new(message, images))),
        Err((message, _)) => Err(Error::new(message).into()),
    }
}

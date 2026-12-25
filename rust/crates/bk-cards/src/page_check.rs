//! `page_check`: a bot sees its HTML page in WebKit at the sizes of the person's devices before it
//! sends it. The page is drawn with what the apps' preview puts around it, and reaches no network.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::{Json, Result, Value, js, json, refuse};
use bk_core::{Answer, Tool, Use};
use bk_pages::{Shot, View};

use crate::artifact_events::contained;
use crate::artifact_files::file_details;
use crate::artifacts::is_page;
use crate::install::Cards;

const DESCRIPTION: &str = "Check an HTML page before you send it. Draws the file in WebKit at the sizes of the person's devices and returns a picture of each, its script errors, pictures that didn't load and whether it scrolls sideways. Give `tap` (CSS selectors) to also see the page after tapping them, for a page that redraws itself. The page reaches no network, as in the person's preview. This WebKit is close to iPhone Safari, not the same. The first check on a computer may download WebKit (about 110 MB). If that isn't possible you are told why, and you can still send the page.";

/// The most selectors one check taps, and the most sizes a bot may name.
const TAPS: usize = 8;
const SIZES: usize = 4;

pub fn tool(cards: &Arc<Cards>) -> Tool {
    let cards = cards.clone();
    let size = json!({"type": "object", "properties": {"label": {"type": "string"}, "width": {"type": "integer"}, "height": {"type": "integer"}}, "required": ["width", "height"], "additionalProperties": false});
    let parameters = json!({
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The HTML file's full path."},
            "tap": {"type": "array", "items": {"type": "string"}, "description": "CSS selectors to tap in order, for a second picture."},
            "sizes": {"type": "array", "items": size, "description": "Only when the person asked for other sizes than their own devices'."},
        },
        "required": ["path"],
        "additionalProperties": false,
    });
    Tool::new("page_check", DESCRIPTION, parameters, move |used: Use| {
        let cards = cards.clone();
        async move { check(&cards, used).await }
    })
    .family("browser")
    .reads()
    .deferred()
}

/// The file, when this turn may look at it: any HTML file in the owner's chats. In a chat a member
/// started it must be one the bot may show there.
fn page(cards: &Cards, used: &Use) -> Result<PathBuf> {
    let path = used.text("path").unwrap_or_default();
    let found = Path::new(path).is_absolute().then(|| file_details(path)).flatten();
    let Some(info) = found.filter(is_page) else { refuse!("Give the full path of an HTML file.") };
    let state = used.ws.read();
    let chat = state.chat(&used.turn.chat_id);
    let owner = chat.is_some_and(|chat| chat.created_by.as_deref().is_none_or(|by| by.is_empty() || by == "owner"));
    if !owner {
        let bot = used.turn.speaking();
        let allowed = chat.is_some_and(|chat| {
            cards.events.roots(&used.ws, &state, chat, &bot).iter().any(|root| contained(Path::new(root), Path::new(&info.path)))
                || cards.artifacts.has_row_for(&info.path, &bot, &info.identity)
        });
        if !allowed {
            refuse!("Check a page from your own folder for this chat.");
        }
    }
    Ok(PathBuf::from(info.path))
}

/// The boxes to draw: the ones named, else the person's screens.
fn views(cards: &Cards, args: &Value) -> Vec<View> {
    let taps: Vec<String> = args.list("tap").iter().filter_map(Value::as_str).take(TAPS).map(str::to_owned).collect();
    let view = |label: String, width: u32, height: u32, top: u32| View { label, width, height, top, scale: 1.0, tap: taps.clone() };
    let size = |value: &Value, key: &str| value.whole(key).and_then(|n| u32::try_from(n).ok()).filter(|n| (200..=4000).contains(n));
    let named: Vec<View> = args
        .list("sizes")
        .iter()
        .filter_map(|item| {
            let (width, height) = (size(item, "width")?, size(item, "height")?);
            Some(view(item.text("label").map_or_else(|| format!("{width} by {height}"), |label| label.chars().take(40).collect()), width, height, 0))
        })
        .take(SIZES)
        .collect();
    if !named.is_empty() {
        return named;
    }
    cards.artifacts.pages().screens.sizes().into_iter().map(|screen| view(screen.label, screen.width, screen.height, screen.top)).collect()
}

/// What the bot reads about one size.
fn line(shot: &Shot) -> String {
    let mut said = vec![if shot.page_width > shot.width {
        format!("it scrolls sideways ({} wide in {})", shot.page_width, shot.width)
    } else {
        "it fits the width".to_owned()
    }];
    if shot.page_height > shot.height {
        said.push(format!("it is {} tall and scrolls", shot.page_height));
    }
    if shot.broken > 0 {
        said.push(format!("{} of its pictures didn't load", shot.broken));
    }
    if !shot.errors.is_empty() {
        said.push(format!("errors: {}", shot.errors.join("; ")));
    }
    format!("{} ({} by {}): {}.", shot.label, shot.width, shot.height, said.join(", "))
}

/// The answer's parts: what was found, then each size's pictures after its name.
fn answer(shots: &[Shot]) -> Answer {
    let text = |text: String| json!({"type": "text", "text": text});
    let image = |bytes: &[u8]| json!({"type": "image", "data": STANDARD.encode(bytes), "mimeType": "image/jpeg"});
    let mut content = vec![text(format!(
        "{}\nDrawn in WebKit, which is close to iPhone Safari but not the same. Look at each picture before you send the page.",
        shots.iter().map(line).collect::<Vec<_>>().join("\n")
    ))];
    for shot in shots {
        content.push(text(shot.label.clone()));
        content.push(image(&shot.picture));
        if let Some(after) = &shot.after {
            content.push(text(format!("{}, after the taps", shot.label)));
            content.push(image(after));
        }
    }
    Answer::Whole(json!({"content": content}))
}

async fn check(cards: &Cards, used: Use) -> Result<Answer> {
    let file = page(cards, &used)?;
    let views = views(cards, &used.args);
    let document = crate::frames::page_document(&file)?;
    let drawn = tokio::select! {
        _ = used.cancel.cancelled() => refuse!("Stopped."),
        drawn = cards.artifacts.pages().draw(&document, &views, true) => drawn,
    };
    Ok(match drawn {
        Ok(Some(shots)) => answer(&shots),
        Ok(None) => Answer::Text("The page couldn't be checked: there is no WebKit here. You can still send it.".into()),
        Err(error) => Answer::Text(format!("The page couldn't be checked: {} You can still send it.", js::trim(&error.to_string()))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_size_says_what_is_wrong_with_it() {
        let shot = Shot {
            label: "iPhone".into(),
            width: 393,
            height: 818,
            page_width: 420,
            page_height: 900,
            broken: 1,
            errors: vec!["boom".into()],
            ..Shot::default()
        };
        assert_eq!(
            line(&shot),
            "iPhone (393 by 818): it scrolls sideways (420 wide in 393), it is 900 tall and scrolls, 1 of its pictures didn't load, errors: boom."
        );
        let fine = Shot { label: "Computer".into(), width: 720, height: 800, page_width: 720, page_height: 500, ..Shot::default() };
        assert_eq!(line(&fine), "Computer (720 by 800): it fits the width.");
    }
}

//! What a bot did with the computer a moment ago, shown to the phones that watch (`noteBotActivity` and `recentActivity` of
//! `link/screen.mjs`): a marker, and optionally a picture taken in the background by native computer use.

use std::time::Duration;

use bk_base::{Json, Map, Value, js};
use tokio::time::Instant;

use crate::{
    Screen, jpeg_size,
    screen::{Activity, CuaFrame, Inner, MAX_JPEG},
};

/// A picture native computer use took, as the shell hands it over.
pub struct BotFrame {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// A line of text for a marker: tabs and new lines become a space, and it is cut.
fn clean(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    let mut out = String::new();
    let mut gap = false;
    for c in text.chars() {
        if matches!(c, '\r' | '\n' | '\t') {
            gap = true;
        } else {
            if gap {
                out.push(' ');
                gap = false;
            }
            out.push(c);
        }
    }
    if gap {
        out.push(' ');
    }
    Some(js::head(js::trim(&out), max).to_owned())
}

impl Screen {
    /// Native computer-use activity: records a live marker and an optional JPEG, so paired phones watching the screen see what the bot did
    /// at once, also when background delivery leaves the person's pointer untouched. Gives the marker.
    pub fn note_bot_activity(&self, activity: &Value, frame: Option<BotFrame>) -> Option<Value> {
        // JavaScript's `typeof` calls an array an object, so an array is taken too (and has none of the fields).
        if !(activity.is_object() || activity.is_array()) {
            return None;
        }
        let mut state = self.inner.state.lock();
        state.activity_seq += 1;
        let seq = state.activity_seq;
        let (now, at) = (Instant::now(), bk_base::now_ms());
        let fields = |key: &str, max: usize| clean(activity.at(key), max);
        let mut out = Map::new();
        out.insert("seq".into(), seq.into());
        out.insert("at".into(), at.into());
        for (key, max) in [("botId", 64), ("botName", 80)] {
            if let Some(text) = fields(key, max).filter(|text| !text.is_empty()) {
                out.insert(key.into(), text.into());
            }
        }
        out.insert("action".into(), fields("action", 48).unwrap_or_else(|| "act".into()).into());
        for (key, max) in [("summary", 180), ("app", 80), ("windowTitle", 120)] {
            if let Some(text) = fields(key, max).filter(|text| !text.is_empty()) {
                out.insert(key.into(), text.into());
            }
        }
        out.insert("deliveryMode".into(), if activity.text("deliveryMode") == Some("foreground") { "foreground" } else { "background" }.into());
        out.insert("pointerUntouched".into(), (!activity.no("pointerUntouched")).into());
        let point = activity.object("point").map(|point| Value::Object(point.clone()));
        if let Some((x, y)) = point.and_then(|point| Some((point.number("x").filter(|n| n.is_finite())?, point.number("y").filter(|n| n.is_finite())?))) {
            out.insert("point".into(), bk_base::json!({ "x": js::round(x) as i64, "y": js::round(y) as i64 }));
        }
        let value = Value::Object(out);
        state.bot_activity = Some(Activity { at: now, value: value.clone() });
        if let Some(frame) = frame.filter(|frame| frame.jpeg.len() > 2 && frame.jpeg[0] == 0xff && frame.jpeg[1] == 0xd8 && frame.jpeg.len() <= MAX_JPEG) {
            let size = jpeg_size(&frame.jpeg);
            let width = if frame.width != 0 { frame.width } else { size.map_or(0, |size| size.0) };
            let height = if frame.height != 0 { frame.height } else { size.map_or(0, |size| size.1) };
            state.cua_frame = Some(CuaFrame { seq, at: now, jpeg: frame.jpeg, width, height });
        }
        for entry in state.shots.values_mut() {
            entry.unchanged = 0;
        }
        Some(value)
    }

    /// The latest bot activity marker, when it is less than 20 seconds old.
    pub fn recent_activity(&self) -> Option<Value> {
        self.inner.recent_activity()
    }
}

impl Inner {
    pub(crate) fn recent_activity(&self) -> Option<Value> {
        let state = self.state.lock();
        state.bot_activity.as_ref().filter(|activity| activity.at.elapsed() <= Duration::from_secs(20)).map(|activity| activity.value.clone())
    }

    /// The last computer-use picture, `(seq, jpeg, width, height)`, when it is newer than `within`.
    pub(crate) fn fresh_cua(&self, within: Duration) -> Option<(i64, Vec<u8>, u32, u32)> {
        let state = self.state.lock();
        state.cua_frame.as_ref().filter(|frame| frame.at.elapsed() <= within).map(|frame| (frame.seq, frame.jpeg.clone(), frame.width, frame.height))
    }

    /// The picture of the latest background marker, when it is the same action and less than 10 seconds old.
    pub(crate) fn fresh_background_cua(&self, latest: Option<&Value>) -> Option<(i64, Vec<u8>, u32, u32)> {
        let latest = latest?;
        if latest.text("deliveryMode") != Some("background") {
            return None;
        }
        let frame = self.fresh_cua(Duration::from_secs(10))?;
        (latest.number("seq") == Some(frame.0 as f64)).then_some(frame)
    }
}

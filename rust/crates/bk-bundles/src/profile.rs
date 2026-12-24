//! A bot's profile files and feed taste as an import writes them: straight to disk, never through the checks of an edit.
//! Follows `writeBotProfileDirect` in `node-convert.mjs` and `writeFeedTaste` in `feed-upkeep.mjs`.

use std::path::Path;

use bk_base::Result;
use bk_memory::profile_files::PROFILE_FILES;
use regex::Regex;

use crate::fsx::{mkdirs, write_private};

fn bot_name() -> &'static Regex {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_-]{1,80}$").expect("a fixed pattern"));
    &RE
}

/// Writes one profile file of a bot to `files/<bot>/`. A file that is not a profile file, or a bot id that is not a plain name, is
/// left alone. Whether the voice context of the bot has to be made again.
pub fn write_profile_direct(ws_dir: &Path, bot: &str, file: &str, text: &str) -> Result<bool> {
    if !PROFILE_FILES.contains(&file) || !bot_name().is_match(bot) {
        return Ok(false);
    }
    let folder = ws_dir.join("files").join(bot);
    mkdirs(&folder)?;
    write_private(&folder.join(file), text.as_bytes())?;
    Ok(matches!(file, "IDENTITY.md" | "USER.md" | "PROACTIVE_PREFERENCES.md"))
}

/// Writes the feed taste of a bot, cut to what may stay of it.
pub fn write_feed_taste(ws_dir: &Path, bot: &str, text: &str) -> Result<String> {
    let bounded = bk_upkeep::feed::normalize_feed_taste_text(text);
    let folder = ws_dir.join("memory").join(bot);
    mkdirs(&folder)?;
    let body = if bounded.is_empty() { String::new() } else { format!("{bounded}\n") };
    write_private(&folder.join(bk_upkeep::feed::FEED_TASTE_FILE), body.as_bytes())?;
    Ok(bounded)
}

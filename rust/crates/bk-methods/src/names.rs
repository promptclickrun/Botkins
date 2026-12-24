//! A name as a file name on any system (`safeName` of `uploads.mjs`).

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::checks::re;

/// The longest a file name may be, in characters.
const NAME_MAX: usize = 120;
static DEVICE_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.[^\n\r\u{2028}\u{2029}]*)?$"));

/// A name as a file name on any system: no folders, no control characters, nothing hidden, not too long.
pub fn safe_name(value: &str) -> String {
    let normal: String = value.nfc().collect::<String>().replace('\\', "/");
    let last = normal.rsplit('/').next().unwrap_or_default();
    let cleaned: String = last.chars().filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}')).map(|c| if "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let name = js::trim(&cleaned).trim_start_matches('.').trim_end_matches(['.', ' ']).to_owned();
    let mut name = if DEVICE_NAME.is_match(&name) { format!("_{name}") } else { name };
    if js::len(&name) > NAME_MAX {
        let dot = name.rfind('.').map(|byte| js::len(&name[..byte]));
        let extension = match dot {
            Some(dot) if dot > 0 && js::len(&name) - dot <= 20 => js::slice(&name, dot, js::len(&name)).to_owned(),
            _ => String::new(),
        };
        let head = js::head(&name, NAME_MAX.saturating_sub(js::len(&extension)));
        name = format!("{head}{extension}");
    }
    if name.is_empty() { "file".to_owned() } else { name }
}

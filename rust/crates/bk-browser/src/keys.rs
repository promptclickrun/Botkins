//! Keys a bot may press, and the DevTools methods it may not send.
//!
//! Follows `parseKeyCombo`, `SPECIAL_KEYS`, `isBlockedCdpMethod` and the blocked lists of
//! `desktop/desktop/browser/native-engine.mjs`.

use bk_base::{Error, js};

/// A key as `Input.dispatchKeyEvent` wants it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Key {
    pub key: String,
    pub code: String,
    pub key_code: i64,
    /// The text it types. Nothing for a key that doesn't type, or for a shortcut.
    pub text: Option<String>,
    /// Alt 1, control 2, meta 4, shift 8.
    pub modifiers: i64,
}

fn special(name: &str) -> Option<Key> {
    let (key, code, key_code, text) = match name {
        "Enter" => ("Enter", "Enter", 13, Some("\r")),
        "Tab" => ("Tab", "Tab", 9, None),
        "Escape" => ("Escape", "Escape", 27, None),
        "Backspace" => ("Backspace", "Backspace", 8, None),
        "Delete" => ("Delete", "Delete", 46, None),
        "Space" | " " => (" ", "Space", 32, Some(" ")),
        "ArrowUp" => ("ArrowUp", "ArrowUp", 38, None),
        "ArrowDown" => ("ArrowDown", "ArrowDown", 40, None),
        "ArrowLeft" => ("ArrowLeft", "ArrowLeft", 37, None),
        "ArrowRight" => ("ArrowRight", "ArrowRight", 39, None),
        "Home" => ("Home", "Home", 36, None),
        "End" => ("End", "End", 35, None),
        "PageUp" => ("PageUp", "PageUp", 33, None),
        "PageDown" => ("PageDown", "PageDown", 34, None),
        _ => return None,
    };
    Some(Key { key: key.into(), code: code.into(), key_code, text: text.map(str::to_owned), modifiers: 0 })
}

/// Reads "Ctrl+Shift+A", "Enter", "a": modifiers, then the key.
pub fn parse_key_combo(spec: &str) -> Result<Key, Error> {
    let raw = js::trim(spec);
    if raw.is_empty() {
        return Err(Error::new("Key must be a non-empty string."));
    }
    let parts: Vec<&str> = raw.split('+').map(js::trim).filter(|part| !part.is_empty()).collect();
    let main = parts.last().copied().unwrap_or(raw);
    let mut modifiers = 0;
    for part in parts.iter().take(parts.len().saturating_sub(1)) {
        match part.to_lowercase().as_str() {
            "alt" | "option" => modifiers |= 1,
            "control" | "ctrl" => modifiers |= 2,
            "meta" | "command" | "cmd" => modifiers |= 4,
            "shift" => modifiers |= 8,
            _ => {}
        }
    }
    let capitalised = {
        let mut chars = main.chars();
        chars.next().map(|first| format!("{}{}", first.to_uppercase(), chars.as_str())).unwrap_or_default()
    };
    if let Some(known) = special(main).or_else(|| special(&capitalised)) {
        return Ok(Key { modifiers, ..known });
    }
    if js::len(main) == 1 {
        let upper = main.to_uppercase();
        let code = if upper.len() == 1 && upper.as_bytes()[0].is_ascii_uppercase() {
            format!("Key{upper}")
        } else if main.len() == 1 && main.as_bytes()[0].is_ascii_digit() {
            format!("Digit{main}")
        } else {
            String::new()
        };
        let key_code = upper.encode_utf16().next().map_or(0, i64::from);
        return Ok(Key { key: main.to_owned(), code, key_code, text: (modifiers & 6 == 0).then(|| main.to_owned()), modifiers });
    }
    Ok(Key { key: main.to_owned(), code: main.to_owned(), key_code: 0, text: None, modifiers })
}

const BLOCKED_PREFIXES: [&str; 6] = ["Browser.", "Storage.", "SystemInfo.", "IO.", "ServiceWorker.", "FileSystem."];
const BLOCKED_METHODS: [&str; 18] = [
    "Fetch.disable",
    "Fetch.enable",
    "Fetch.continueRequest",
    "Fetch.fulfillRequest",
    "Network.getCookies",
    "Network.getAllCookies",
    "Network.setCookie",
    "Network.setCookies",
    "Network.deleteCookies",
    "Network.clearBrowserCookies",
    "Page.navigate",
    "Page.setDownloadBehavior",
    "Target.createTarget",
    "Target.attachToTarget",
    "Target.createBrowserContext",
    "Target.disposeBrowserContext",
    "Target.setAutoAttach",
    "Security.setIgnoreCertificateErrors",
];

/// Metadata reads that can't run page code or install hooks. Never inferred from a prefix, an
/// expression or what the caller says it is for.
pub const PASSIVE_CDP: [&str; 7] =
    ["Page.getFrameTree", "Page.getLayoutMetrics", "DOM.getDocument", "DOM.describeNode", "DOM.getAttributes", "DOM.querySelector", "DOM.querySelectorAll"];

/// Whether `browser_cdp` may not send this method: browser-level and storage commands, cookies,
/// the request guard, navigation (use `browser_navigate`) and target changes.
pub fn is_blocked_cdp_method(method: &str) -> bool {
    let method = js::trim(method);
    method.is_empty() || !method.contains('.') || BLOCKED_METHODS.contains(&method) || BLOCKED_PREFIXES.iter().any(|prefix| method.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_read_as_the_javascript_host_reads_them() {
        let enter = parse_key_combo("enter").unwrap();
        assert_eq!((enter.key.as_str(), enter.key_code, enter.text.as_deref()), ("Enter", 13, Some("\r")));
        let combo = parse_key_combo("Ctrl+Shift+a").unwrap();
        assert_eq!((combo.key.as_str(), combo.code.as_str(), combo.key_code, combo.modifiers, combo.text), ("a", "KeyA", 65, 10, None));
        assert_eq!(parse_key_combo("Shift+a").unwrap().text.as_deref(), Some("a"));
        assert_eq!(parse_key_combo("Cmd+c").unwrap().text, None);
        assert_eq!(parse_key_combo("7").unwrap().code, "Digit7");
        assert_eq!(parse_key_combo("F5").unwrap().key_code, 0);
        assert_eq!(parse_key_combo("  ").unwrap_err().message(), "Key must be a non-empty string.");
        assert!(is_blocked_cdp_method("Storage.clearDataForOrigin") && is_blocked_cdp_method("noDot") && is_blocked_cdp_method(" Page.navigate "));
        assert!(!is_blocked_cdp_method("DOM.getDocument"));
    }
}

//! The Quick Chat global shortcut: checking and naming it, and keeping it registered with the
//! system without dropping a working shortcut when a new one is refused (desktop/quick-chat.mjs).

use bk_base::{Error, Json, Result, Value, js, json, refuse};

use crate::util::plain;

/// The shortcut Quick Chat has until the person picks another.
pub const DEFAULT_QUICK_CHAT_SHORTCUT: &str = "Alt+Space";

/// The shortcuts Settings offers.
pub const QUICK_CHAT_PRESETS: [&str; 5] =
    ["Alt+Space", "CommandOrControl+Shift+Space", "CommandOrControl+Alt+Space", "Alt+Shift+Space", "CommandOrControl+Shift+K"];

const MODIFIER_ORDER: [&str; 6] = ["CommandOrControl", "Command", "Control", "Alt", "Shift", "Super"];

fn modifier(token: &str) -> Option<&'static str> {
    Some(match token {
        "cmdorctrl" | "commandorcontrol" => "CommandOrControl",
        "cmd" | "command" | "meta" => "Command",
        "ctrl" | "control" => "Control",
        "alt" | "option" | "opt" => "Alt",
        "shift" => "Shift",
        "super" | "win" => "Super",
        _ => return None,
    })
}

fn named_key(token: &str) -> Option<&'static str> {
    Some(match token {
        "space" => "Space",
        "tab" => "Tab",
        "enter" => "Enter",
        "return" => "Return",
        "escape" | "esc" => "Escape",
        "backspace" => "Backspace",
        "delete" => "Delete",
        "insert" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" => "PageUp",
        "pagedown" => "PageDown",
        "up" => "Up",
        "down" => "Down",
        "left" => "Left",
        "right" => "Right",
        "plus" => "Plus",
        "minus" | "-" => "-",
        "`" => "`",
        "=" => "=",
        "[" => "[",
        "]" => "]",
        "\\" => "\\",
        ";" => ";",
        "'" => "'",
        "," => ",",
        "." => ".",
        "/" => "/",
        _ => return None,
    })
}

/// The number of a function key (`F1` to `F24`) written in any case.
fn function_key(token: &str) -> Option<u32> {
    let digits = token.strip_prefix(['f', 'F'])?;
    let number: u32 = digits.parse().ok().filter(|_| digits.bytes().all(|b| b.is_ascii_digit()) && !digits.starts_with('0'))?;
    (1..=24).contains(&number).then_some(number)
}

fn key_token(token: &str) -> Option<String> {
    let raw = js::trim(token);
    if raw.is_empty() {
        return None;
    }
    if let Some(key) = named_key(&raw.to_lowercase()) {
        return Some(key.to_owned());
    }
    let mut chars = raw.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if c.is_ascii_alphabetic() => return Some(c.to_ascii_uppercase().to_string()),
        (Some(c), None) if c.is_ascii_digit() => return Some(c.to_string()),
        _ => {}
    }
    function_key(raw).map(|number| format!("F{number}"))
}

/// Gives a shortcut as the canonical accelerator. It needs a modifier (but a function key needs
/// none) and exactly one main key.
pub fn normalize_accelerator(value: &Value) -> Result<String> {
    let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty()) else { refuse!("Choose a keyboard shortcut for Quick Chat.") };
    let parts: Vec<&str> = text.split('+').map(js::trim).filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        refuse!("Choose a keyboard shortcut for Quick Chat.");
    }
    let mut modifiers: Vec<&str> = Vec::new();
    let mut main: Option<String> = None;
    for part in parts {
        if let Some(found) = modifier(&part.to_lowercase()) {
            modifiers.push(found);
            continue;
        }
        let Some(key) = key_token(part) else { refuse!("\"{}\" isn't a valid keyboard shortcut.", js::trim(text)) };
        if main.is_some() {
            refuse!("Use one main key with modifiers, like Option+Space or Cmd+Shift+Space.");
        }
        main = Some(key);
    }
    let Some(main) = main else { refuse!("Add a key alongside the modifier, like Option+Space.") };
    if modifiers.is_empty() && function_key(&main).is_none() {
        refuse!("Include a modifier key (like Option, Alt, Ctrl, or Command) so typing isn't interrupted.");
    }
    let ordered = MODIFIER_ORDER.iter().copied().filter(|name| modifiers.contains(name));
    Ok(ordered.map(str::to_owned).chain([main]).collect::<Vec<_>>().join("+"))
}

/// A shortcut as this system's keys are named (Option+Space on macOS, Alt+Space elsewhere).
pub fn format_shortcut_label(accelerator: &str, platform: &str) -> String {
    let (mac, windows) = (platform == "darwin", platform == "win32");
    accelerator
        .split('+')
        .map(|part| match part {
            "Alt" if mac => "Option",
            "CommandOrControl" => {
                if mac {
                    "Command"
                } else {
                    "Ctrl"
                }
            }
            "Command" => {
                if mac {
                    "Command"
                } else {
                    "Super"
                }
            }
            "Control" => {
                if mac {
                    "Control"
                } else {
                    "Ctrl"
                }
            }
            "Super" => {
                if mac {
                    "Command"
                } else if windows {
                    "Win"
                } else {
                    "Super"
                }
            }
            other => other,
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// Quick Chat as it starts: on, with its usual shortcut.
pub fn default_quick_chat() -> Value {
    json!({"enabled": true, "shortcut": DEFAULT_QUICK_CHAT_SHORTCUT})
}

/// Checks a Quick Chat patch and merges it into what Quick Chat is. `None` is nothing to change.
pub fn quick_chat_field(value: Option<&Value>, current: &Value) -> Result<Value> {
    let enabled_now = current.flag("enabled").unwrap_or(true);
    let shortcut_now = current.text("shortcut").filter(|text| !js::trim(text).is_empty()).unwrap_or(DEFAULT_QUICK_CHAT_SHORTCUT);
    let Some(value) = value else { return Ok(json!({"enabled": enabled_now, "shortcut": shortcut_now})) };
    let Some(fields) = value.as_object().filter(|_| plain(value)) else { refuse!("Quick Chat settings must be an object.") };
    if let Some(unknown) = fields.keys().find(|key| key.as_str() != "enabled" && key.as_str() != "shortcut") {
        refuse!("Unknown Quick Chat setting \"{unknown}\".");
    }
    let enabled = if fields.has("enabled") { fields.at("enabled").clone() } else { Value::Bool(enabled_now) };
    let Some(enabled) = enabled.as_bool() else { refuse!("Quick Chat enabled must be true or false.") };
    let shortcut = if fields.has("shortcut") {
        normalize_accelerator(fields.at("shortcut"))?
    } else {
        normalize_accelerator(&Value::from(shortcut_now)).unwrap_or_else(|_| DEFAULT_QUICK_CHAT_SHORTCUT.to_owned())
    };
    Ok(json!({"enabled": enabled, "shortcut": shortcut}))
}

/// What the system offers for global shortcuts.
pub trait GlobalShortcuts: Send {
    /// Whether the system can register shortcuts at all.
    fn supported(&self) -> bool {
        true
    }
    /// Registers the shortcut. False when another app or the system holds it. `Err` is a failure of the system.
    fn register(&mut self, accelerator: &str) -> std::result::Result<bool, String>;
    fn unregister(&mut self, accelerator: &str);
    /// Whether the system still holds the shortcut for this app.
    fn is_registered(&self, accelerator: &str) -> bool;
}

/// Keeps the Quick Chat shortcut registered: the new one is registered before the old one is let
/// go, so a conflict never drops a working shortcut, and a quit lets it go cleanly.
pub struct QuickChat<S: GlobalShortcuts> {
    shortcuts: S,
    platform: String,
    config: Value,
    registered: Option<String>,
    conflict: bool,
    error: Option<String>,
    disposed: bool,
}

/// What [`QuickChat::apply`] did.
#[derive(Clone, Debug, PartialEq)]
pub struct Applied {
    pub ok: bool,
    pub conflict: bool,
    pub error: Option<String>,
    pub status: Value,
}

impl<S: GlobalShortcuts> QuickChat<S> {
    pub fn new(shortcuts: S, platform: &str) -> Self {
        Self { shortcuts, platform: platform.to_owned(), config: default_quick_chat(), registered: None, conflict: false, error: None, disposed: false }
    }

    /// What Settings shows.
    pub fn status(&self) -> Value {
        let active = !self.disposed && self.registered.as_ref().is_some_and(|held| self.shortcuts.is_registered(held));
        let label = |accelerator: &str| format_shortcut_label(accelerator, &self.platform);
        let presets: Vec<Value> = QUICK_CHAT_PRESETS.iter().map(|accelerator| json!({"accelerator": accelerator, "label": label(accelerator)})).collect();
        json!({
            "supported": self.shortcuts.supported(),
            "platform": self.platform,
            "enabled": self.config.at("enabled"),
            "shortcut": self.config.at("shortcut"),
            "label": label(self.config.text("shortcut").unwrap_or_default()),
            "registered": active,
            "registeredShortcut": self.registered,
            "registeredLabel": self.registered.as_deref().map(label),
            "active": active,
            "conflict": self.conflict,
            "error": self.error.clone().unwrap_or_default(),
            "presets": presets,
        })
    }

    /// The shortcut as it is, for the one who owns the trigger.
    pub fn config(&self) -> &Value {
        &self.config
    }

    fn done(&self, ok: bool, conflict: bool, error: Option<String>) -> Applied {
        Applied { ok, conflict, error, status: self.status() }
    }

    /// Applies a Quick Chat setting: registers its shortcut, or lets it go when it is off.
    pub fn apply(&mut self, input: Option<&Value>) -> Applied {
        if self.disposed {
            return self.done(false, false, Some("Quick Chat is shutting down.".into()));
        }
        let next = match quick_chat_field(input, &self.config) {
            Ok(next) => next,
            Err(error) => {
                let message = if error.message().is_empty() { "That shortcut couldn't be saved.".to_owned() } else { error.message().to_owned() };
                self.error = Some(message.clone());
                self.conflict = false;
                return self.done(false, false, Some(message));
            }
        };
        let shortcut = next.text("shortcut").unwrap_or_default().to_owned();
        if !next.yes("enabled") {
            if let Some(held) = self.registered.take() {
                self.shortcuts.unregister(&held);
            }
            self.config = next;
            self.conflict = false;
            self.error = None;
            return self.done(true, false, None);
        }
        if !self.shortcuts.supported() {
            self.config = next;
            self.conflict = false;
            let message = "Global shortcuts aren't available in this environment.".to_owned();
            self.error = Some(message.clone());
            return self.done(false, false, Some(message));
        }
        // Already bound to the exact requested shortcut and still live in the system.
        if self.registered.as_deref() == Some(shortcut.as_str()) && self.shortcuts.is_registered(&shortcut) {
            self.config = next;
            self.conflict = false;
            self.error = None;
            return self.done(true, false, None);
        }
        // Register the new shortcut BEFORE releasing the prior valid binding so a conflict never drops it.
        let registered = match self.shortcuts.register(&shortcut) {
            Ok(registered) => registered,
            Err(error) => {
                tracing::warn!(%error, shortcut, "quick chat register failed");
                false
            }
        };
        if !registered {
            let wanted = format_shortcut_label(&shortcut, &self.platform);
            let message = match self.registered.as_deref().map(|held| format_shortcut_label(held, &self.platform)) {
                Some(prior) => format!("Could not register {wanted}. Another app or system shortcut may already be using it. Keeping {prior} active."),
                None => format!("Could not register {wanted}. Another app or system shortcut may already be using it."),
            };
            self.conflict = true;
            self.error = Some(message.clone());
            // With no prior binding the config keeps the wanted state so Settings shows what conflicted.
            if self.registered.is_none() {
                self.config = next;
            }
            return self.done(false, true, Some(message));
        }
        if let Some(previous) = self.registered.replace(shortcut.clone())
            && previous != shortcut
        {
            self.shortcuts.unregister(&previous);
        }
        self.config = next;
        self.conflict = false;
        self.error = None;
        self.done(true, false, None)
    }

    /// Lets the shortcut go for good, when the app quits.
    pub fn dispose(&mut self) {
        self.disposed = true;
        if let Some(held) = self.registered.take() {
            self.shortcuts.unregister(&held);
        }
        self.conflict = false;
        self.error = None;
    }
}

impl From<Error> for Applied {
    fn from(error: Error) -> Self {
        Self { ok: false, conflict: false, error: Some(error.message().to_owned()), status: Value::Null }
    }
}

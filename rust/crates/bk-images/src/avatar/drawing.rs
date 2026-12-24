//! A generated avatar's drawing: strict JSON that a model wrote and nothing here trusts. It follows
//! `avatar-drawing.mjs` (`validateAvatarDrawing`, `parsePath`), refusing with the same sentences and
//! in the same order, so a model told what to change changes the same thing.
//!
//! The drawing: `{ name, parts: [{ role: "shell" | "accent" | "paper", fill: "#rrggbb", d }], eyes: { left, right, y } }`.
//! `d` uses only explicit uppercase M, L, C, Q and Z, absolute coordinates from 0 to 256, and closes
//! every contour.

use std::sync::LazyLock;

use bk_base::{Map, Value, js, json};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

/// The limits a drawing and its compiled images keep to.
pub struct Limits {
    pub name_chars: usize,
    pub parts: usize,
    pub path_chars: usize,
    pub total_path_chars: usize,
    pub contours_per_part: usize,
    pub segments_per_part: usize,
    pub total_segments: usize,
    /// Compiled images, base64 characters, so a result fits comfortably in one Link answer.
    pub image_chars: usize,
    pub total_image_chars: usize,
}

pub const AVATAR_LIMITS: Limits = Limits {
    name_chars: 32,
    parts: 24,
    path_chars: 4000,
    total_path_chars: 24000,
    contours_per_part: 16,
    segments_per_part: 160,
    total_segments: 800,
    image_chars: 400 * 1024,
    total_image_chars: 1200 * 1024,
};

/// What a part of the head is: the outside, the trim, or the faceplate the eyes sit on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Shell,
    Accent,
    Paper,
}

impl Role {
    pub const ALL: [Role; 3] = [Role::Shell, Role::Accent, Role::Paper];

    pub fn name(self) -> &'static str {
        match self {
            Role::Shell => "shell",
            Role::Accent => "accent",
            Role::Paper => "paper",
        }
    }

    fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|role| role.name() == name)
    }
}

/// One filled path.
#[derive(Clone, Debug, PartialEq)]
pub struct Part {
    pub role: Role,
    /// Lowercase `#rrggbb`.
    pub fill: String,
    /// In canonical form.
    pub d: String,
}

/// Where the eyes are, in the head's 256-unit box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Eyes {
    pub left: f64,
    pub right: f64,
    pub y: f64,
}

/// A checked drawing, normalized: the name trimmed, colors lowercase, paths in canonical form.
#[derive(Clone, Debug, PartialEq)]
pub struct Drawing {
    pub name: String,
    pub parts: Vec<Part>,
    pub eyes: Eyes,
}

impl Drawing {
    /// The drawing as JSON, in the order the JavaScript keeps it.
    pub fn to_value(&self) -> Value {
        let parts: Vec<Value> = self.parts.iter().map(|part| json!({"role": part.role.name(), "fill": part.fill, "d": part.d})).collect();
        let number = bk_base::json::number;
        json!({"name": self.name, "parts": parts, "eyes": {"left": number(self.eyes.left), "right": number(self.eyes.right), "y": number(self.eyes.y)}})
    }
}

/// `JSON.stringify` of one character, which in JavaScript may be half of a pair.
fn quoted_unit(c: char) -> String {
    if (c as u32) > 0xFFFF {
        let high = 0xD800 + (((c as u32) - 0x10000) >> 10);
        return format!("\"\\u{high:04x}\"");
    }
    js::quoted(&c.to_string())
}

/// The keys of an object in the order JavaScript lists them: whole numbers first, then as written.
fn own_keys(fields: &Map) -> Vec<&String> {
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| number.to_string() == key && *number < u32::MAX);
    let mut keys: Vec<&String> = fields.keys().collect();
    keys.sort_by_key(|key| index(key).map_or((1, 0), |number| (0, number)));
    keys
}

/// A JSON object with exactly these keys.
fn exact_keys<'a>(value: &'a Value, keys: &[&str], place: &str) -> Result<&'a Map, String> {
    let Some(fields) = value.as_object() else { return Err(format!("{place} must be a JSON object.")) };
    for key in own_keys(fields) {
        if !keys.contains(&key.as_str()) {
            return Err(format!("{place} has an unknown key {}. Use only {}.", js::head(&js::quoted(key), 40), keys.join(", ")));
        }
    }
    for key in keys {
        if !fields.contains_key(*key) {
            return Err(format!("{place} is missing \"{key}\"."));
        }
    }
    Ok(fields)
}

/// Numbers as the JavaScript writes them back: `String(Math.round(n * 1000) / 1000)`.
pub fn format(n: f64) -> String {
    js::number(js::round(n * 1000.0) / 1000.0)
}

fn arity(command: char) -> usize {
    match command {
        'M' | 'L' => 2,
        'Q' => 4,
        'C' => 6,
        _ => 0,
    }
}

fn skip_space(d: &[char], mut at: usize) -> usize {
    while matches!(d.get(at), Some(' ' | '\n')) {
        at += 1;
    }
    at
}

/// The token the lexer reads from `at`: spaces, then a command letter, or a number with the one comma
/// that may follow it when another number comes after. Gives the token and where it ends.
fn next_token(d: &[char], at: usize) -> Option<(String, usize)> {
    let i = skip_space(d, at);
    let c = *d.get(i)?;
    if matches!(c, 'M' | 'L' | 'C' | 'Q' | 'Z') {
        return Some((c.to_string(), i + 1));
    }
    let digits = |from: usize| d[from.min(d.len())..].iter().take_while(|c| c.is_ascii_digit()).count();
    let whole = digits(i);
    if !(1..=3).contains(&whole) {
        return None;
    }
    let mut end = i + whole;
    if d.get(end) == Some(&'.') {
        let fraction = digits(end + 1);
        if (1..=3).contains(&fraction) {
            end += 1 + fraction;
        }
    }
    // "1234" and "1.2.3" are not numbers.
    if d.get(end).is_some_and(|c| c.is_ascii_digit() || *c == '.') {
        return None;
    }
    let token: String = d[i..end].iter().collect();
    let comma = skip_space(d, end);
    if d.get(comma) == Some(&',') && d.get(skip_space(d, comma + 1)).is_some_and(char::is_ascii_digit) {
        end = comma + 1;
    }
    Some((token, end))
}

/// One part's `d` in canonical form, with its segment count.
fn parse_path(d: &Value, place: &str) -> Result<(String, usize), String> {
    let Some(d) = d.as_str() else { return Err(format!("{place}.d must be a string.")) };
    if js::len(d) > AVATAR_LIMITS.path_chars {
        return Err(format!("{place}.d is longer than {} characters. Use fewer points.", AVATAR_LIMITS.path_chars));
    }
    if let Some(bad) = d.chars().find(|c| !matches!(c, 'M' | 'L' | 'C' | 'Q' | 'Z' | '0'..='9' | '.' | ',' | ' ' | '\n')) {
        return Err(format!("{place}.d contains {}. Use only absolute M, L, C, Q and Z with plain numbers from 0 to 256.", quoted_unit(bad)));
    }
    let chars: Vec<char> = d.chars().collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut at = 0;
    while at < chars.len() && !chars[at..].iter().all(|c| matches!(c, ' ' | '\n')) {
        let Some((token, end)) = next_token(&chars, at) else {
            let shown: String = chars[at..].iter().take(12).collect();
            return Err(format!("{place}.d has {}. Write numbers like 12 or 12.5, separated by a space or one comma.", js::quoted(js::trim(&shown))));
        };
        tokens.push(token);
        at = end;
    }
    let mut out = String::new();
    let (mut i, mut segments, mut contours) = (0, 0, 0);
    let (mut open, mut drawn, mut curved) = (false, 0, false);
    while i < tokens.len() {
        let command = tokens[i].clone();
        i += 1;
        let letter = command.chars().next().filter(|c| command.len() == 1 && matches!(c, 'M' | 'L' | 'C' | 'Q' | 'Z'));
        let Some(letter) = letter else {
            return Err(format!("{place}.d needs a command (M, L, C, Q or Z) before {}. Repeat the command letter for each segment.", js::quoted(&command)));
        };
        if letter == 'M' {
            if open {
                return Err(format!("{place}.d starts a new contour before closing the last one with Z."));
            }
            (open, drawn, curved) = (true, 0, false);
            contours += 1;
        } else if !open {
            let before = if letter == 'Z' { String::new() } else { format!(" before {letter}") };
            return Err(format!("{place}.d must start each contour with M{before}."));
        } else if letter == 'Z' {
            if !curved && drawn < 2 {
                return Err(format!("{place}.d closes a contour that encloses no area."));
            }
            open = false;
        } else {
            drawn += 1;
            if letter != 'L' {
                curved = true;
            }
            segments += 1;
            if segments > AVATAR_LIMITS.segments_per_part {
                return Err(format!("{place}.d has more than {} segments. Use fewer points.", AVATAR_LIMITS.segments_per_part));
            }
        }
        out.push(letter);
        let mut values = Vec::new();
        for _ in 0..arity(letter) {
            let token = tokens.get(i);
            i += 1;
            let Some(token) = token.filter(|token| token.chars().next().is_some_and(|c| c.is_ascii_digit())) else {
                let shown = js::quoted(tokens.get(i - 1).map_or("the end", String::as_str));
                return Err(format!("{place}.d needs a number from 0 to 256 at {shown}."));
            };
            let value: f64 = token.parse().unwrap_or(f64::NAN);
            if value > 256.0 {
                return Err(format!("{place}.d has {token}, outside 0 to 256."));
            }
            values.push(format(value));
        }
        out.push_str(&values.join(" "));
    }
    if contours == 0 {
        return Err(format!("{place}.d is empty."));
    }
    if open {
        return Err(format!("{place}.d must close every contour with Z."));
    }
    if contours > AVATAR_LIMITS.contours_per_part {
        return Err(format!("{place}.d has more than {} contours.", AVATAR_LIMITS.contours_per_part));
    }
    Ok((out, segments))
}

fn coordinate(value: &Value, place: &str, min: f64, max: f64) -> Result<f64, String> {
    let Some(number) = value.as_f64().filter(|number| number.is_finite()) else { return Err(format!("{place} must be a number.")) };
    if number < min || number > max {
        return Err(format!("{place} must be from {} to {}.", js::number(min), js::number(max)));
    }
    Ok(js::round(number * 100.0) / 100.0)
}

fn pattern(cell: &'static LazyLock<Regex>) -> &'static Regex {
    cell
}

static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}][\p{L}\p{N}' -]*$").unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}")));
static FILL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}")));

/// `text.normalize("NFC").replace(/\s+/g, " ").trim()`.
fn tidy(text: &str) -> String {
    let mut out = String::new();
    let mut spaced = false;
    for c in text.nfc() {
        if js::is_space(c) {
            spaced = true;
        } else {
            if spaced {
                out.push(' ');
            }
            spaced = false;
            out.push(c);
        }
    }
    // A run of white space at the start is one space that trim removes; one at the end is never added.
    js::trim(&out).to_owned()
}

/// Checks an untrusted drawing and answers it normalized. Fails with a sentence that says what to change.
pub fn validate(value: &Value) -> Result<Drawing, String> {
    let fields = exact_keys(value, &["name", "parts", "eyes"], "The drawing")?;
    let Some(raw_name) = fields["name"].as_str() else { return Err("The drawing's name must be a string.".into()) };
    let name = tidy(raw_name);
    if name.is_empty() || name.chars().count() > AVATAR_LIMITS.name_chars {
        return Err(format!("The drawing's name must be 1 to {} characters.", AVATAR_LIMITS.name_chars));
    }
    if !pattern(&NAME).is_match(&name) {
        return Err("The drawing's name may use only letters, numbers, spaces, hyphens and apostrophes.".into());
    }
    let Some(raw_parts) = fields["parts"].as_array() else { return Err("The drawing's parts must be a list.".into()) };
    if raw_parts.len() < 2 || raw_parts.len() > AVATAR_LIMITS.parts {
        return Err(format!("The drawing needs 2 to {} parts.", AVATAR_LIMITS.parts));
    }
    let (mut chars, mut segments) = (0, 0);
    let mut parts = Vec::new();
    for (n, raw) in raw_parts.iter().enumerate() {
        let place = format!("parts[{n}]");
        let part = exact_keys(raw, &["role", "fill", "d"], &place)?;
        let Some(role) = part["role"].as_str().and_then(Role::named) else {
            return Err(format!("{place}.role must be \"shell\", \"accent\" or \"paper\"."));
        };
        let Some(fill) = part["fill"].as_str().filter(|fill| pattern(&FILL).is_match(fill)) else {
            return Err(format!("{place}.fill must be a color like \"#c47758\"."));
        };
        if let Some(d) = part["d"].as_str() {
            chars += js::len(d);
        }
        if chars > AVATAR_LIMITS.total_path_chars {
            return Err(format!("The drawing's paths are longer than {} characters in all. Use fewer points.", AVATAR_LIMITS.total_path_chars));
        }
        let (d, count) = parse_path(&part["d"], &place)?;
        segments += count;
        if segments > AVATAR_LIMITS.total_segments {
            return Err(format!("The drawing has more than {} segments in all. Use fewer points.", AVATAR_LIMITS.total_segments));
        }
        parts.push(Part { role, fill: fill.to_lowercase(), d });
    }
    for role in [Role::Shell, Role::Paper] {
        if !parts.iter().any(|part| part.role == role) {
            return Err(format!("The drawing needs at least one \"{}\" part.", role.name()));
        }
    }
    let eyes = exact_keys(&fields["eyes"], &["left", "right", "y"], "The drawing's eyes")?;
    let eyes = Eyes {
        left: coordinate(&eyes["left"], "eyes.left", 12.0, 244.0)?,
        right: coordinate(&eyes["right"], "eyes.right", 12.0, 244.0)?,
        y: coordinate(&eyes["y"], "eyes.y", 24.0, 222.0)?,
    };
    if !(22.0..=120.0).contains(&(eyes.right - eyes.left)) {
        return Err("eyes.right must be 22 to 120 units to the right of eyes.left.".into());
    }
    Ok(Drawing { name, parts, eyes })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawing(d: &str) -> Value {
        json!({"name": "Nimbus", "parts": [{"role": "shell", "fill": "#94A4B8", "d": d}, {"role": "paper", "fill": "#f4e4cd", "d": "M 60 100 L 200 100 L 200 200 L 60 200 Z"}], "eyes": {"left": 94, "right": 142, "y": 156}})
    }

    #[test]
    fn a_drawing_is_made_canonical() {
        let made = validate(&drawing("M 10 10 L 20.50, 10 L 20 20 Z")).unwrap();
        assert_eq!(made.parts[0].d, "M10 10L20.5 10L20 20Z");
        assert_eq!(made.parts[0].fill, "#94a4b8");
        assert_eq!(made.name, "Nimbus");
    }

    #[test]
    fn each_refusal_says_what_to_change() {
        let refuse = |d: &str| validate(&drawing(d)).unwrap_err();
        assert_eq!(refuse("M 10 10 L 20 10 L 20 20"), "parts[0].d must close every contour with Z.");
        assert_eq!(refuse("M 10 10 L 20 10 L 20 300 Z"), "parts[0].d has 300, outside 0 to 256.");
        assert_eq!(refuse("M 10 10 l 20 10 Z"), "parts[0].d contains \"l\". Use only absolute M, L, C, Q and Z with plain numbers from 0 to 256.");
        assert_eq!(refuse("M 10 10 L 20 10 Z"), "parts[0].d closes a contour that encloses no area.");
        assert_eq!(refuse("L 10 10"), "parts[0].d must start each contour with M before L.");
        assert_eq!(refuse("M 1234 10"), "parts[0].d has \"1234 10\". Write numbers like 12 or 12.5, separated by a space or one comma.");
        assert_eq!(refuse("M 10 L 20 10"), "parts[0].d needs a number from 0 to 256 at \"L\".");
        assert_eq!(refuse(""), "parts[0].d is empty.");
        assert_eq!(refuse("M 10 10 L 20 10 L 20 20 Z M 1 1 L 2 2 M 3 3"), "parts[0].d starts a new contour before closing the last one with Z.");
    }

    #[test]
    fn what_is_not_a_drawing_is_refused() {
        assert_eq!(validate(&json!([])).unwrap_err(), "The drawing must be a JSON object.");
        assert_eq!(
            validate(&json!({"name": "A", "parts": [], "eyes": {}, "x": 1})).unwrap_err(),
            "The drawing has an unknown key \"x\". Use only name, parts, eyes."
        );
        let mut loose = drawing("M 10 10 L 20 10 L 20 20 Z");
        loose["name"] = json!("  <b>  ");
        assert_eq!(validate(&loose).unwrap_err(), "The drawing's name may use only letters, numbers, spaces, hyphens and apostrophes.");
        let mut close = drawing("M 10 10 L 20 10 L 20 20 Z");
        close["eyes"]["right"] = json!(100);
        assert_eq!(validate(&close).unwrap_err(), "eyes.right must be 22 to 120 units to the right of eyes.left.");
        let mut spaced = drawing("M 10 10 L 20 10 L 20 20 Z");
        spaced["name"] = json!("  Nim \t bus ");
        assert_eq!(validate(&spaced).unwrap().name, "Nim bus");
    }
}

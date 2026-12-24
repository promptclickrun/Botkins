//! Command-line options as Node's `util.parseArgs` reads them in strict mode, with its errors in its
//! words. `main.mjs` turns those errors into usage errors; this module says the same sentences.

use crate::output::{CliError, usage};

/// What an option takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Flag,
    Text,
}

/// One option of a command.
#[derive(Clone, Copy, Debug)]
pub struct Opt {
    pub name: &'static str,
    pub kind: Kind,
    pub short: Option<char>,
    /// What the value is called in help: `--out <path>`.
    pub value: Option<&'static str>,
    pub about: &'static str,
    pub multiple: bool,
    pub secret: bool,
}

impl Opt {
    /// A switch.
    pub const fn flag(name: &'static str, about: &'static str) -> Self {
        Self { name, kind: Kind::Flag, short: None, value: None, about, multiple: false, secret: false }
    }

    /// An option that takes a word.
    pub const fn text(name: &'static str, value: &'static str, about: &'static str) -> Self {
        Self { name, kind: Kind::Text, short: None, value: Some(value), about, multiple: false, secret: false }
    }

    /// An option that takes a word and may be given again.
    pub const fn many(name: &'static str, value: &'static str, about: &'static str) -> Self {
        Self { multiple: true, ..Self::text(name, value, about) }
    }

    /// With a one-letter name too.
    pub const fn short(self, letter: char) -> Self {
        Self { short: Some(letter), ..self }
    }
}

/// What one option was given.
#[derive(Clone, Debug, PartialEq)]
pub enum Given {
    Flag,
    Text(String),
    Many(Vec<String>),
}

/// The options a command line had, in the order they first appeared.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Values(pub Vec<(String, Given)>);

impl Values {
    fn entry(&self, name: &str) -> Option<&Given> {
        self.0.iter().find(|(key, _)| key == name).map(|(_, given)| given)
    }

    /// Whether the option was given at all.
    pub fn has(&self, name: &str) -> bool {
        self.entry(name).is_some()
    }

    /// Whether a switch was given (`options.x === true`).
    pub fn flag(&self, name: &str) -> bool {
        matches!(self.entry(name), Some(Given::Flag))
    }

    /// The option's word. A repeated option gives its last word.
    pub fn text(&self, name: &str) -> Option<&str> {
        match self.entry(name) {
            Some(Given::Text(text)) => Some(text),
            Some(Given::Many(list)) => list.last().map(String::as_str),
            _ => None,
        }
    }

    /// Every word a repeated option was given.
    pub fn many(&self, name: &str) -> Vec<&str> {
        match self.entry(name) {
            Some(Given::Many(list)) => list.iter().map(String::as_str).collect(),
            Some(Given::Text(text)) => vec![text.as_str()],
            _ => Vec::new(),
        }
    }

    /// The names, in order.
    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(key, _)| key.as_str())
    }

    fn store(&mut self, name: &str, value: Option<String>, multiple: bool) {
        let given = match value {
            None => Given::Flag,
            Some(text) if multiple => match self.0.iter_mut().find(|(key, _)| key == name) {
                Some((_, Given::Many(list))) => {
                    list.push(text);
                    return;
                }
                _ => Given::Many(vec![text]),
            },
            Some(text) => Given::Text(text),
        };
        match self.0.iter_mut().find(|(key, _)| key == name) {
            Some((_, held)) => *held = given,
            None => self.0.push((name.to_owned(), given)),
        }
    }
}

struct Token {
    /// The long name, or the letter when no option has it.
    name: String,
    raw: String,
    value: Option<String>,
    inline: bool,
}

enum Part {
    Option(Token),
    Positional(String),
}

fn long_for_short(letter: char, options: &[Opt]) -> Option<&Opt> {
    options.iter().find(|option| option.short == Some(letter))
}

fn is_text(letter: char, options: &[Opt]) -> bool {
    long_for_short(letter, options).is_some_and(|option| option.kind == Kind::Text)
}

fn name_of(letter: char, options: &[Opt]) -> String {
    long_for_short(letter, options).map_or_else(|| letter.to_string(), |option| option.name.to_owned())
}

fn tokens(args: &[String], options: &[Opt]) -> Vec<Part> {
    let mut parts = Vec::new();
    let mut remaining: std::collections::VecDeque<String> = args.iter().cloned().collect();
    let long_is_text = |name: &str| options.iter().any(|option| option.name == name && option.kind == Kind::Text);
    while let Some(arg) = remaining.pop_front() {
        if arg == "--" {
            parts.extend(remaining.drain(..).map(Part::Positional));
            break;
        }
        let chars: Vec<char> = arg.chars().collect();
        let units = bk_base::js::len(&arg);
        let dash_short = units >= 2 && chars[0] == '-' && chars[1] != '-';
        if units == 2 && dash_short {
            let letter = chars[1];
            let name = name_of(letter, options);
            let mut value = None;
            if long_is_text(&name) && !remaining.is_empty() {
                value = remaining.pop_front();
            }
            parts.push(Part::Option(Token { name, raw: arg.clone(), value, inline: false }));
            continue;
        }
        if units > 2 && dash_short && !is_text(chars[1], options) {
            // -fXzy is -f -X -z -y; a text option in the middle of the group takes the rest.
            let mut expanded = Vec::new();
            for (at, &letter) in chars.iter().enumerate().skip(1) {
                if !is_text(letter, options) || at == chars.len() - 1 {
                    expanded.push(format!("-{letter}"));
                } else {
                    expanded.push(format!("-{}", chars[at..].iter().collect::<String>()));
                    break;
                }
            }
            for item in expanded.into_iter().rev() {
                remaining.push_front(item);
            }
            continue;
        }
        if units > 2 && dash_short {
            // -fFILE
            let letter = chars[1];
            parts.push(Part::Option(Token {
                name: name_of(letter, options),
                raw: format!("-{letter}"),
                value: Some(chars[2..].iter().collect()),
                inline: true,
            }));
            continue;
        }
        if units > 2 && arg.starts_with("--") {
            let equal = arg.char_indices().skip(3).find(|(_, c)| *c == '=').map(|(at, _)| at);
            match equal {
                None => {
                    let name = arg[2..].to_owned();
                    let mut value = None;
                    if long_is_text(&name) && !remaining.is_empty() {
                        value = remaining.pop_front();
                    }
                    parts.push(Part::Option(Token { name, raw: arg.clone(), value, inline: false }));
                }
                Some(at) => {
                    let name = arg[2..at].to_owned();
                    parts.push(Part::Option(Token { raw: format!("--{name}"), name, value: Some(arg[at + 1..].to_owned()), inline: true }));
                }
            }
            continue;
        }
        parts.push(Part::Positional(arg));
    }
    parts
}

/// What `main.mjs` makes of a parse error: the second half of the message is cut and, for an option or
/// a value that starts with a dash, the one rule of this command line is said.
fn refusal(message: &str) -> CliError {
    let cut = regex::Regex::new(r"\.?\s*(Did you forget|To specify)[\s\S]*$").expect("a fixed pattern");
    let dash = ["ambiguous", "Unknown option", "argument missing"].iter().any(|word| message.to_lowercase().contains(&word.to_lowercase()));
    let said = cut.replace(message, ".").into_owned();
    let hint = " If that word is an id or a value that starts with a dash: give an option's value as --option=value, and put a word that is not an option after `--` (botkins devices remove --yes -- <id>).";
    usage(said + if dash { hint } else { "" })
}

/// Reads the words as `parseArgs({ options, allowPositionals: true, strict: true })` does.
pub fn parse(args: &[String], options: &[Opt]) -> Result<(Values, Vec<String>), CliError> {
    let mut values = Values::default();
    let mut positionals = Vec::new();
    for part in tokens(args, options) {
        match part {
            Part::Positional(word) => positionals.push(word),
            Part::Option(token) => {
                let Some(option) = options.iter().find(|option| option.name == token.name) else {
                    let message = format!(
                        "Unknown option '{}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- {}",
                        token.raw,
                        bk_base::js::quoted(&token.raw)
                    );
                    return Err(refusal(&message));
                };
                let both = match option.short {
                    Some(letter) => format!("-{letter}, --{}", option.name),
                    None => format!("--{}", option.name),
                };
                if option.kind == Kind::Text && token.value.is_none() {
                    return Err(refusal(&format!("Option '{both} <value>' argument missing")));
                }
                if option.kind == Kind::Flag && token.value.is_some() {
                    return Err(refusal(&format!("Option '{both}' does not take an argument")));
                }
                if let (false, Some(value)) = (token.inline, &token.value)
                    && bk_base::js::len(value) > 1
                    && value.starts_with('-')
                {
                    let example =
                        if token.raw.starts_with("--") { format!("'{}=-XYZ'", token.raw) } else { format!("'--{}=-XYZ' or '{}-XYZ'", token.name, token.raw) };
                    return Err(refusal(&format!(
                        "Option '{raw}' argument is ambiguous.\nDid you forget to specify the option argument for '{raw}'?\nTo specify an option argument starting with a dash use {example}.",
                        raw = token.raw
                    )));
                }
                values.store(&token.name, token.value, option.multiple);
            }
        }
    }
    Ok((values, positionals))
}

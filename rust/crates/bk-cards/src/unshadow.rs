//! A view's page without the markup that makes a shadow root while it is parsed. Follows
//! `desktop/desktop/link/unshadow.mjs`. Positions are UTF-16 units of the page and of its lower-cased
//! copy, as the JavaScript indexes both with the same numbers.

fn space(unit: u16) -> bool {
    matches!(unit, 0x09 | 0x0a | 0x0c | 0x0d | 0x20)
}

fn is(units: &[u16], at: usize, c: char) -> bool {
    units.get(at).copied() == Some(c as u16)
}

fn find(haystack: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    (from..=haystack.len() - needle.len()).find(|&at| haystack[at..at + needle.len()] == *needle)
}

/// `unshadow`: every `shadowroot…` attribute on a `<template>` tag is renamed to `data-no-shadowroot…`.
pub fn unshadow(html: &str) -> String {
    let text: Vec<u16> = html.encode_utf16().collect();
    let lower: Vec<u16> = html
        .chars()
        .flat_map(char::to_lowercase)
        .flat_map(|c| {
            let mut buffer = [0u16; 2];
            c.encode_utf16(&mut buffer).to_vec()
        })
        .collect();
    let template: Vec<u16> = "<template".encode_utf16().collect();
    let shadow: Vec<u16> = "shadowroot".encode_utf16().collect();
    let mut starts = std::collections::BTreeSet::new();
    let mut found = find(&lower, &template, 0);
    while let Some(at) = found {
        found = find(&lower, &template, at + 1);
        let mut i = at + template.len();
        // `<templates…>` is another tag.
        if i < text.len() && !space(text[i]) && !is(&text, i, '/') && !is(&text, i, '>') {
            continue;
        }
        while i < text.len() && !is(&text, i, '>') {
            if space(text[i]) || is(&text, i, '/') {
                i += 1;
                continue;
            }
            let name_start = i;
            // A name may start with "=", and ends at a space, "/", ">" or a later "=".
            i += 1;
            while i < text.len() && !space(text[i]) && !is(&text, i, '/') && !is(&text, i, '>') && !is(&text, i, '=') {
                i += 1;
            }
            if lower.get(name_start..name_start + shadow.len()) == Some(shadow.as_slice()) {
                starts.insert(name_start);
            }
            let mut j = i;
            while j < text.len() && space(text[j]) {
                j += 1;
            }
            if !is(&text, j, '=') {
                continue;
            }
            j += 1;
            while j < text.len() && space(text[j]) {
                j += 1;
            }
            if is(&text, j, '"') || is(&text, j, '\'') {
                let quote = text[j];
                i = match text[j + 1..].iter().position(|&unit| unit == quote) {
                    Some(end) => j + 1 + end + 1,
                    None => text.len(),
                };
            } else {
                while j < text.len() && !space(text[j]) && !is(&text, j, '>') {
                    j += 1;
                }
                i = j;
            }
        }
    }
    let mut out: Vec<u16> = Vec::with_capacity(text.len() + starts.len() * 8);
    let mut from = 0;
    for at in starts {
        out.extend_from_slice(&text[from.min(text.len())..at.min(text.len())]);
        out.extend("data-no-".encode_utf16());
        from = at;
    }
    out.extend_from_slice(&text[from.min(text.len())..]);
    String::from_utf16_lossy(&out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renames_only_the_attribute() {
        assert_eq!(unshadow("<template shadowrootmode=open><b>x</b></template>"), "<template data-no-shadowrootmode=open><b>x</b></template>");
        assert_eq!(unshadow("<templates shadowrootmode=open>"), "<templates shadowrootmode=open>");
        assert_eq!(unshadow("<template data-a=\"shadowroot\" SHADOWROOTMODE='x'>"), "<template data-a=\"shadowroot\" data-no-SHADOWROOTMODE='x'>");
    }
}

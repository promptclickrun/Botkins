//! The export's document beside the one the window's own code gave (`tests/golden/document.json`,
//! made by `tests/gen/document.mjs`). Only two things may differ: the order of an element's
//! attributes, and the color spans inside code.

use std::path::PathBuf;

use bk_base::Value;
use bk_wiki::document::document_at;

/// The pages of the "differs" export, in order, and how the two parsers read each.
const DIFFERS: [&str; 9] = [
    "Where `~~` and `*` cross after an earlier emphasis, ours strikes the words through and the app's parser pairs the `*` first.",
    "A footnote called inside a link's words keeps ours from seeing the link, so the brackets show.",
    "An image inside another image's description adds nothing to ours.",
    "After an escaped `*`, ours leaves the two that follow unpaired where the app's parser emphasises the word.",
    "A line such as `2)` right after an indented code block starts a list in ours.",
    "After a `[` that nothing closes, ours runs a bare address on into the code that follows it.",
    "A comma written against the closing pipe of a table cell stays in ours link.",
    "The app keeps the extra spaces after a task's box, which a browser draws as one either way.",
    "Ours drops the indentation inside an HTML tag written over two lines, which a browser draws the same.",
];

/// The attributes of a tag, in name order.
fn ordered(tag: &str) -> String {
    let inner = &tag[1..tag.len() - 1];
    let Some((name, mut rest)) = inner.split_once(' ') else { return tag.to_owned() };
    let mut attrs = Vec::new();
    while let Some((key, after)) = rest.split_once("=\"") {
        let (value, after) = after.split_once('"').expect("a closed value");
        attrs.push(format!(" {}=\"{value}\"", key.trim()));
        rest = after;
    }
    attrs.sort();
    format!("<{name}{}{}>", attrs.concat(), rest.trim())
}

fn normalized(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut code = false;
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let end = start + rest[start..].find('>').expect("a closed tag") + 1;
        let tag = &rest[start..end];
        rest = &rest[end..];
        if tag == "</code>" {
            code = false;
        }
        if code && (tag.starts_with("<span") || tag == "</span>") {
            continue;
        }
        if tag == "<code>" || tag.starts_with("<code ") {
            code = true;
        }
        out.push_str(&ordered(tag));
    }
    out.push_str(rest);
    out
}

fn exports() -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/document.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the goldens")).expect("JSON")
}

#[test]
fn the_document_is_the_one_the_window_lays_out() {
    let exports = exports();
    let mut pages = 0;
    let mut wrong = Vec::new();
    for export in &exports {
        let list = export["pages"].as_array().expect("pages");
        pages += list.len();
        let ours = document_at(export["title"].as_str().expect("a title"), list, export["date"].as_i64().expect("a date"), Some("America/New_York"));
        let (ours, theirs) = (normalized(&ours), normalized(export["html"].as_str().expect("a document")));
        // Page by page, so a difference is shown where it is.
        let (ours, theirs): (Vec<_>, Vec<_>) = (ours.split("<section aria-label=").collect(), theirs.split("<section aria-label=").collect());
        // The part before the first page is the head and the contents.
        let differs = export["name"] == "differs";
        for (i, (ours, theirs)) in ours.iter().zip(&theirs).enumerate() {
            if differs && i > 0 {
                assert_ne!(ours, theirs, "the parsers agree now, so drop this: {}", DIFFERS[i - 1]);
            } else if ours != theirs {
                let at = ours.chars().zip(theirs.chars()).take_while(|(a, b)| a == b).count();
                let near = |text: &str| text.chars().skip(at.saturating_sub(80)).take(240).collect::<String>();
                wrong.push(format!("{}, part {i}\n  JavaScript: {:?}\n  Rust:       {:?}", export["name"], near(theirs), near(ours)));
            }
        }
        if ours.len() != theirs.len() {
            wrong.push(format!("{}: {} parts, not {}", export["name"], ours.len(), theirs.len()));
        }
    }
    assert!(pages >= 40, "{pages} pages");
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn a_code_block_keeps_its_text_and_colors_comments_strings_numbers_and_keywords() {
    let code = "const a = \"<x>\"; // one\n/* two\n three */ return 42;\n";
    let page = serde_json::json!({"path": "a.md", "title": "A", "section": "", "content": format!("```js\n{code}```")});
    let html = document_at("A", &[page], 0, Some("UTC"));
    for span in [
        r#"<span class="hljs-keyword">const</span>"#,
        r#"<span class="hljs-string">&quot;&lt;x&gt;&quot;</span>"#,
        r#"<span class="hljs-comment">// one</span>"#,
        "<span class=\"hljs-comment\">/* two\n three */</span>",
        r#"<span class="hljs-number">42</span>"#,
    ] {
        assert!(html.contains(span), "{span}");
    }
    assert!(normalized(&html).contains("const a = &quot;&lt;x&gt;&quot;; // one\n/* two\n three */ return 42;\n</code>"));
}

/// Every language's scanner ends, and keeps the text, on text made to trip it.
#[test]
fn no_language_loses_or_repeats_text() {
    let odd = "'\"` /* <!-- <a b='c $ ${ # @ r#\" '''\"\"\" \\ é🎉 0x 1.5e+ -- [ : = a.b .5 'a x' \n```\n> # -\n+ @@\n{ \"k\": -1 }\n";
    let languages = ["js", "json", "py", "rs", "go", "java", "c", "sh", "sql", "css", "scss", "html", "yaml", "toml", "md", "diff"];
    for language in languages {
        for start in 0..odd.len() {
            let Some(code) = odd.get(start..) else { continue };
            if code.contains("```") {
                continue;
            }
            let page = serde_json::json!({"path": "a.md", "title": "A", "section": "", "content": format!("````{language}\n{code}\n````")});
            let html = normalized(&document_at("A", &[page], 0, Some("UTC")));
            let written = html.split_once("\">").and_then(|_| html.split_once("<code class=\"hljs language-")).expect("a code block").1;
            let written = written.split_once('>').expect("its text").1.split_once("</code>").expect("its end").0;
            let plain = written.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#x27;", "'").replace("&amp;", "&");
            assert_eq!(plain, format!("{code}\n"), "{language} at {start}");
        }
    }
}

//! The JavaScript rules, against what Node answers (tests/generate.mjs).

use bk_base::{Json, Value, js, json, time};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/js.json")).unwrap()
}

fn plain(value: &Value) -> f64 {
    if value.as_str() == Some("-0") { -0.0 } else { value.as_f64().unwrap() }
}

#[test]
fn text_is_counted_and_cut_in_utf16_units() {
    for case in golden().list("texts") {
        let text = case.text("text").unwrap();
        assert_eq!(js::len(text) as i64, case.whole("length").unwrap(), "{text:?}");
        assert_eq!(js::trim(text), case.text("trim").unwrap());
        assert_eq!(js::one_line(text), case.text("oneLine").unwrap());
        for (count, head) in [0, 1, 3, 7, 50].into_iter().zip(case.texts("head")) {
            assert_eq!(js::head(text, count), head, "{text:?} to {count}");
        }
        for (count, tail) in [1, 4, 50].into_iter().zip(case.texts("tail")) {
            assert_eq!(js::tail(text, count), tail, "{text:?} from -{count}");
        }
        assert_eq!(js::encode_component(text), case.text("encoded").unwrap());
        assert_eq!(js::decode_component(&js::encode_component(text)).as_deref(), Some(text));
    }
}

#[test]
fn numbers_are_written_as_javascript_writes_them() {
    for case in golden().list("numbers") {
        let number = plain(case.at("number"));
        assert_eq!(js::number(number), case.text("text").unwrap());
        for (digits, fixed) in case.texts("fixed").into_iter().enumerate() {
            assert_eq!(js::fixed(number, digits), fixed, "{number} with {digits} decimals");
        }
        assert_eq!(js::grouped(number), case.text("grouped").unwrap(), "{number}");
        assert_eq!(js::round(number), plain(case.at("round")), "{number}");
    }
}

#[test]
fn values_convert_as_javascript_converts_them() {
    for case in golden().list("values") {
        let value = case.at("value");
        assert_eq!(js::string(value), case.text("string").unwrap(), "{value}");
        assert_eq!(js::number(js::to_number(value)), case.text("number").unwrap(), "{value}");
        assert_eq!(json::truthy(value), case.yes("truthy"), "{value}");
    }
}

#[test]
fn json_is_written_as_javascript_writes_it() {
    for case in golden().list("documents") {
        assert_eq!(js::stringify(case.at("document")), case.text("text").unwrap());
        assert_eq!(js::stringify_indented(case.at("document"), 2), case.text("indented").unwrap());
    }
    assert_eq!(js::stringify(&json::json!({"a": 5.0, "b": 0.5})), r#"{"a":5,"b":0.5}"#);
}

#[test]
fn times_are_written_and_read_back() {
    for case in golden().list("times") {
        let ms = case.whole("ms").unwrap();
        assert_eq!(time::iso(ms), case.text("iso").unwrap());
        if ms < 253_402_200_000_000 {
            assert_eq!(time::parse(case.text("iso").unwrap()), Some(ms));
        }
    }
    assert_eq!(time::parse("2026-12-21"), Some(1_797_811_200_000));
    assert_eq!(time::parse("not a time"), None);
    assert_eq!(time::with_now(5, time::now_ms), 5);
    assert!(time::now_ms() > 1_700_000_000_000);
}

#[test]
fn a_deep_document_is_read_and_one_without_end_is_not() {
    let nested = |levels: usize, inside: &str| format!("{}{inside}{}", "[".repeat(levels), "]".repeat(levels));
    let inside = |mut value: &Value| {
        while let Some(items) = value.as_array() {
            value = &items[0];
        }
        value.as_str().map(str::to_owned)
    };
    // Brackets in a text are no levels, also after an escaped quote.
    let text = format!(r#""\"{}""#, "[".repeat(600));
    for levels in [1, 127, 128, 300, 512] {
        let read = js::parse_deep(&nested(levels, &text)).unwrap();
        assert_eq!(inside(&read).unwrap().len(), 601, "{levels}");
        assert_eq!(js::stringify(&read), nested(levels, &text), "{levels}");
    }
    assert_eq!(inside(&js::parse_deep(&nested(300, r#""cut \ud83d""#)).unwrap()).as_deref(), Some("cut \u{fffd}"));
    assert!(js::parse_deep(&nested(513, "1")).is_err());
    assert!(js::parse_deep(&"[".repeat(1_000_000)).is_err());
    for wrong in ["", "[1", "{\"a\":}", "[1] 2", &format!("{} 2", nested(200, "1")), &"[".repeat(200)] {
        assert!(js::parse_deep(wrong).is_err(), "{wrong}");
    }
}

#[test]
fn a_prefix_is_found_in_any_letter_case_and_no_letter_is_cut() {
    assert_eq!(js::after("@External:Scout", "@external:"), Some("Scout"));
    assert_eq!(js::after("@external:", "@external:"), Some(""));
    for text in ["", "@extern", "@external ", "Wednesda\u{2019}s", "Wednesday\u{1F331}", "Wednesday\u{e9}"] {
        assert_eq!(js::after(text, "@external:"), None, "{text}");
    }
}

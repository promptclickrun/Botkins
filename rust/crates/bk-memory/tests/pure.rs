//! Replays what the proactive preferences, the personal context and the synthesis answered to many inputs.

mod common;

use bk_base::{Value, json::json};
use bk_memory::context::{compose_personal_context, extract_section, remove_section, reorder_preferences_body, tail_utf8, truncate_utf8};
use bk_memory::preferences::*;
use bk_memory::synthesis::{apply_whole_context_cap, trim_synthesis_body};
use common::replay;
use sha2::{Digest, Sha256};

fn text(args: &[Value], at: usize) -> &str {
    args.get(at).and_then(Value::as_str).unwrap_or_default()
}

fn list(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn ok<T: Into<Value>>(value: T) -> Option<Result<Value, String>> {
    Some(Ok(value.into()))
}

fn digest(text: &str) -> Value {
    json!({"len": text.encode_utf16().count(), "sha": hex(&Sha256::digest(text.as_bytes()))})
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn fill(spec: &Value) -> String {
    let (count, glyph) = (spec.get(0).and_then(Value::as_u64).unwrap_or(0) as usize, spec.get(1).and_then(Value::as_str).unwrap_or_default());
    glyph.repeat(count)
}

#[test]
fn preferences_context_and_synthesis_do_what_javascript_did() {
    replay("pure", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "upgradePreferences" => ok(upgrade_preferences(text(a, 0))),
            "sectionText" => ok(section_text(text(a, 0), text(a, 1))),
            "sectionItems" => ok(section_items(text(a, 0), text(a, 1))),
            "setSection" => ok(set_section(text(a, 0), text(a, 1), text(a, 2))),
            "neverItems" => ok(never_items(text(a, 0))),
            "learnRule" => Some(
                learn_rule(text(a, 0), text(a, 1), text(a, 2)).map(|learned| json!({"text": learned.text, "added": learned.added, "removed": learned.removed})),
            ),
            "mergeTellMe" => ok(merge_tell_me(text(a, 0), text(a, 1))),
            "termMatch" => ok(term_match(&list(&a[0]), &a[1]).map_or(Value::Null, Value::from)),
            "silencePrompt" => ok(silence_prompt(&list(&a[0]), &a[1])),
            "silenceAnswer" => ok(match silence_answer(text(a, 0), &list(&a[1])) {
                None => Value::Null,
                Some(answer) => match answer.item {
                    Some(item) => json!({"silence": answer.silence, "item": item}),
                    None => json!({"silence": answer.silence}),
                },
            }),
            "truncateUtf8" => ok(truncate_utf8(text(a, 0), a[1].as_u64().unwrap_or(0) as usize)),
            "tailUtf8" => ok(tail_utf8(text(a, 0), a[1].as_u64().unwrap_or(0) as usize)),
            "reorderPreferencesBody" => ok(reorder_preferences_body(text(a, 0))),
            "extractSection" => ok(extract_section(text(a, 0), text(a, 1))),
            "removeSection" => ok(remove_section(text(a, 0), text(a, 1))),
            "composePersonalContext" => ok(compose_personal_context(a[0].as_object().unwrap_or(&Default::default()))),
            "trimSynthesisBody" => ok(trim_synthesis_body(text(a, 0), a[1].as_u64().unwrap_or(0) as usize, a[2].as_f64())),
            "applyWholeContextCap" => {
                let (profile, synthesis, memory) = (fill(&a[0]), fill(&a[1]), fill(&a[2]));
                let (synthesis, memory) = apply_whole_context_cap(&profile, &synthesis, &memory, a[3].as_f64(), a[4].as_u64().unwrap_or(0) as usize);
                ok(json!({"synthesis": digest(&synthesis), "memory": digest(&memory)}))
            }
            _ => None,
        }
    });
}

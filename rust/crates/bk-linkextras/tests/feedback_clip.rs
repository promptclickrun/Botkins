//! The clip checks: what `feedback-clip.mjs` answered for generated MP4 files (whole, cut and with
//! bytes changed), under the limits of the clip and under tighter ones.

mod common;

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Value, json};
use bk_linkextras::{CLIP_LIMITS, ClipLimits, SHA256_HEX, UUID_V4, feedback_v2_challenge, feedback_withdraw_challenge, inspect_clip, strip_clip};
use common::{check, golden};
use sha2::{Digest, Sha256};

fn limits_of(value: &Value) -> ClipLimits {
    let n = |key: &str| value.at(key).as_f64().unwrap_or(0.0);
    ClipLimits {
        max_bytes: n("maxBytes") as usize,
        min_seconds: n("minSeconds"),
        max_seconds: n("maxSeconds"),
        max_width: n("maxWidth") as u32,
        max_height: n("maxHeight") as u32,
        max_pixels: n("maxPixels") as u32,
        max_samples: n("maxSamples") as u32,
    }
}

fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn clips_are_stripped_and_checked_as_the_javascript_does() {
    let cases = golden("clip");
    let bases = cases[0].at("bases");
    let mut seen = 0;
    for case in &cases[1..cases.len() - 1] {
        let name = case.text("base").unwrap_or_default();
        let mut bytes = STANDARD.decode(bases.text(name).expect("a base")).expect("base64");
        if let Some(cut) = case.at("cut").as_u64() {
            bytes.truncate(cut as usize);
        }
        for flip in case.list("flips") {
            let (at, value) = (flip[0].as_u64().unwrap_or(0) as usize, flip[1].as_u64().unwrap_or(0) as u8);
            if let Some(slot) = bytes.get_mut(at) {
                *slot = value;
            }
        }
        let limits = if case.has("limits") { limits_of(case.at("limits")) } else { CLIP_LIMITS };
        let label = format!("{name} {}", case.at("flips"));
        let want = case.at("expect");
        let inspected = |bytes: &[u8]| match inspect_clip(bytes, &limits) {
            Ok(clip) => {
                json!({ "ok": true, "seconds": clip.seconds, "width": clip.width, "height": clip.height, "codec": clip.codec, "samples": clip.samples })
            }
            Err(reason) => json!({ "ok": false, "reason": reason }),
        };
        check(&format!("{label} inspect"), &inspected(&bytes), want.at("inspect"));
        let stripped = strip_clip(&bytes);
        match (&stripped, want.at("strip").has("error")) {
            (Err(reason), true) => assert_eq!(*reason, want.at("strip").text("error").unwrap_or_default(), "{label}"),
            (Ok(out), false) => {
                let strip = want.at("strip");
                assert_eq!(
                    (out.len() as u64, hash(out).as_str(), out == &bytes),
                    (strip.at("len").as_u64().unwrap_or(0), strip.text("sha").unwrap_or_default(), strip.yes("same")),
                    "{label} strip"
                );
                let after = want.at("after");
                if after.is_null() {
                    assert!(inspect_clip(out, &limits).is_err(), "{label}");
                } else {
                    check(&format!("{label} after strip"), &inspected(out), after);
                }
            }
            (other, _) => panic!("{label}: {other:?} against {}", want.at("strip")),
        }
        seen += 1;
    }
    assert!(seen > 250, "{seen}");
}

#[test]
fn what_is_signed_and_the_patterns_match() {
    let last = golden("clip").pop().expect("a last entry");
    for case in last.list("challenge") {
        assert_eq!(feedback_v2_challenge(case.at("input")), case.text("expect").unwrap_or_default());
    }
    for case in last.list("withdraw") {
        assert_eq!(feedback_withdraw_challenge(case.at("time"), case.at("submission")), case.text("expect").unwrap_or_default());
    }
    for case in last.list("patterns") {
        let text = case.text("text").unwrap_or_default();
        assert_eq!(UUID_V4.is_match(text), case.yes("uuid"), "{text}");
        assert_eq!(SHA256_HEX.is_match(text), case.yes("sha"), "{text}");
    }
    let limits = last.at("limits");
    assert_eq!(limits_of(limits), CLIP_LIMITS);
}

//! Replays the golden vectors of the cache-write readers (`harness/botkins-cache-writes.mjs`).
mod common;

use std::sync::{Arc, Mutex};

use bk_gateway::cache_writes::{CacheWriteReader, WarmingUsage};
use common::{api_of, expand, golden, same};
use serde_json::{Value, json};

#[test]
fn warming() {
    for case in golden("usage-warming") {
        let mut usage = WarmingUsage::new(api_of(case["i"]["api"].as_str().unwrap_or("")));
        for data in case["i"]["seq"].as_array().into_iter().flatten() {
            usage.observe(Some(data));
        }
        let got = usage.result().map_or(Value::Null, |each| json!({"readTokens": each.read_tokens, "writeTokens": each.write_tokens, "write1hTokens": each.write_1h_tokens, "inputTokens": each.input_tokens}));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn reader() {
    for case in golden("usage-reader") {
        let reports = Arc::new(Mutex::new(Vec::<Value>::new()));
        let log = reports.clone();
        let mut reader = CacheWriteReader::new(Box::new(move |split| {
            log.lock().expect("the log").push(json!({"cacheWrite1h": split.cache_write_1h, "cacheWrite5m": split.cache_write_5m}))
        }));
        reader.set_type(case["i"]["type"].as_str());
        let text = expand(&case["i"]["text"]);
        let bytes = text.as_str().unwrap_or("").as_bytes();
        let cuts: Vec<usize> = case["i"]["cuts"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|cut| cut as usize).collect();
        let mut after = Vec::new();
        let mut last = 0;
        for cut in cuts.iter().copied().chain([bytes.len()]) {
            reader.push(&bytes[last..cut]);
            after.push(reports.lock().expect("the log").len());
            last = cut;
        }
        reader.end();
        reader.end();
        let seen = reports.lock().expect("the log").clone();
        let got = json!({"reports": seen, "afterPush": after, "final": seen.len()});
        same(&case["i"]["name"], &got, &case["o"]);
    }
}

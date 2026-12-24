//! Applying a computer's changes to what the client holds (`client.ts`: `patchedRows`, `patchedRun`,
//! `patchedChatPage`, `reasoningPreview`).
//!
//! Rows are JSON as the computer sent them. Each function answers nothing when the change does not fit
//! what is held, and the caller then asks again from a whole snapshot.

use std::collections::HashMap;

use bk_base::js;
use serde_json::{Map, Value};

fn id_of(row: &Value) -> String {
    match row.get("id") {
        Some(Value::String(id)) => id.clone(),
        _ => "undefined".to_owned(),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(_) => true,
    }
}

/// `Number.isInteger` of a JSON value.
pub fn integer(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// The rows after a keyed edit: remove, then set (a new row goes last), then the new order if one is
/// given. Nothing when a row to remove is not held or the order does not name exactly the rows.
pub fn patched_rows(held: &[Value], patch: &Value) -> Option<Vec<Value>> {
    let (set, remove) = (list(patch.get("set")), list(patch.get("remove")));
    let order = patch.get("order").filter(|order| truthy(Some(order)));
    if set.is_empty() && remove.is_empty() && order.is_none() {
        return Some(held.to_vec());
    }
    let mut rows: Vec<Option<(String, Value)>> = Vec::with_capacity(held.len() + set.len());
    let mut at: HashMap<String, usize> = HashMap::new();
    for row in held {
        let id = id_of(row);
        match at.get(&id) {
            Some(&place) => rows[place] = Some((id, row.clone())),
            None => {
                at.insert(id.clone(), rows.len());
                rows.push(Some((id, row.clone())));
            }
        }
    }
    for id in remove {
        let key = id.as_str().unwrap_or("undefined");
        let place = at.remove(key)?;
        rows[place] = None;
    }
    for row in set {
        let id = id_of(row);
        match at.get(&id) {
            Some(&place) => rows[place] = Some((id, row.clone())),
            None => {
                at.insert(id.clone(), rows.len());
                rows.push(Some((id, row.clone())));
            }
        }
    }
    let Some(order) = order else { return Some(rows.into_iter().flatten().map(|(_, row)| row).collect()) };
    let order = order.as_array()?;
    if order.len() != at.len() {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(order.len());
    for id in order {
        let key = id.as_str().unwrap_or("undefined");
        let place = *at.get(key)?;
        if !seen.insert(key.to_owned()) {
            return None;
        }
        out.push(rows[place].as_ref()?.1.clone());
    }
    Some(out)
}

/// A working run with the changes to its steps applied.
pub fn patched_run(held: &Value, patch: &Value) -> Option<Value> {
    if held.get("id") != patch.get("run") || held.get("status").and_then(Value::as_str) != Some("Working") || !held.get("steps").is_some_and(Value::is_array) {
        return None;
    }
    let metadata = patch.get("metadata").filter(|metadata| truthy(Some(metadata)));
    if let Some(metadata) = metadata
        && (metadata.get("id") != held.get("id")
            || metadata.get("chatId") != held.get("chatId")
            || metadata.get("status").and_then(Value::as_str) != Some("Working"))
    {
        return None;
    }
    let steps = patched_rows(list(held.get("steps")), patch)?;
    let mut run: Map<String, Value> = metadata.unwrap_or(held).as_object()?.clone();
    run.insert("steps".into(), Value::Array(steps));
    Some(Value::Object(run))
}

/// A watched chat's page with a patch applied, keeping what is untouched.
pub fn patched_chat_page(held: &Value, patch: &Value) -> Option<Value> {
    let (from, total) = (integer(patch.get("from"))?, integer(patch.get("total"))?);
    let (held_from, held_total) = (held.get("from").and_then(Value::as_f64)?, held.get("total").and_then(Value::as_f64)?);
    if (from as f64) < held_from || (total as f64) < held_total {
        return None;
    }
    let held_messages = list(held.get("messages"));
    let shift = (from as f64 - held_from) as usize;
    if shift > held_messages.len() {
        return None;
    }
    let mut messages: Vec<Value> = held_messages[shift..].to_vec();
    if let Some(set) = patch.get("set") {
        for entry in set.as_array()? {
            let at = integer(entry.get("at"))?;
            if at < from || at >= from + messages.len() as i64 {
                return None;
            }
            messages[(at - from) as usize] = entry.get("message").cloned().unwrap_or(Value::Null);
        }
    }
    if let Some(append) = patch.get("append") {
        messages.extend(append.as_array()?.iter().cloned());
    }
    if from + messages.len() as i64 != total {
        return None;
    }
    let runs = match patch.get("runs").filter(|runs| truthy(Some(runs))) {
        Some(edit) => patched_rows(list(held.get("runs")), edit)?,
        None => list(held.get("runs")).to_vec(),
    };
    let keep = |key: &str| -> Option<Value> {
        let value = if patch.get(key).is_some() { patch.get(key).filter(|value| !value.is_null()) } else { held.get(key) };
        value.cloned()
    };
    let mut page = Map::new();
    page.insert("id".into(), held.get("id").cloned().unwrap_or(Value::Null));
    for key in ["activeFork", "layout"] {
        if let Some(value) = held.get(key) {
            page.insert(key.into(), value.clone());
        }
    }
    page.insert("from".into(), from.into());
    page.insert("total".into(), total.into());
    page.insert("messages".into(), Value::Array(messages));
    page.insert("runs".into(), Value::Array(runs));
    for key in ["todos", "pane"] {
        if let Some(value) = keep(key) {
            page.insert(key.into(), value);
        }
    }
    Some(Value::Object(page))
}

/// The last 4000 characters of a run's reasoning, as the computer keeps them (the computer builds
/// exactly the same), for the one-line thought shown while it works.
pub fn reasoning_preview(items: &[Value], bot_id: Option<&str>) -> String {
    let mut tail: Vec<String> = Vec::new();
    let mut remaining: usize = 4000;
    for item in items.iter().rev() {
        if remaining == 0 {
            break;
        }
        let text = item.get("text").and_then(Value::as_str).unwrap_or("");
        if text.is_empty() || bot_id.is_some_and(|bot| !bot.is_empty() && item.get("botId").and_then(Value::as_str) != Some(bot)) {
            continue;
        }
        if !tail.is_empty() {
            let separator = js::tail("\n\n", remaining).to_owned();
            remaining -= js::len(&separator);
            tail.push(separator);
            if remaining == 0 {
                break;
            }
        }
        let suffix = js::tail(text, remaining).to_owned();
        remaining -= js::len(&suffix);
        tail.push(suffix);
    }
    tail.reverse();
    tail.concat()
}

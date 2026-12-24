//! What each golden case calls: one function per JavaScript export (or per bundle of them), taking the
//! arguments the generator stored and answering what the JavaScript answered.

use bk_a2ui::A2uiError;
use serde_json::Value;

mod data;
mod decisions;
mod exec;
mod surfaces;
mod text;

/// What a call gave: a value, nothing (JavaScript `undefined`), or a refusal.
pub type Out = Result<Option<Value>, A2uiError>;

/// The arguments of a case; an argument the generator left `undefined` is `None`.
pub struct Args(pub Vec<Option<Value>>);

impl Args {
    /// Argument `i`, or JSON null when it is `undefined` or missing.
    pub fn val(&self, i: usize) -> &Value {
        self.0.get(i).and_then(Option::as_ref).unwrap_or(&Value::Null)
    }

    /// Argument `i`, or none when it is `undefined` or missing.
    pub fn opt(&self, i: usize) -> Option<&Value> {
        self.0.get(i).and_then(Option::as_ref)
    }

    pub fn text(&self, i: usize) -> &str {
        self.val(i).as_str().unwrap_or("")
    }

    pub fn flag(&self, i: usize, key: &str) -> bool {
        self.val(i).get(key).and_then(Value::as_bool).unwrap_or(false)
    }
}

pub fn ok(value: impl Into<Value>) -> Out {
    Ok(Some(value.into()))
}

pub fn some_or_null(value: Option<impl Into<Value>>) -> Value {
    value.map_or(Value::Null, Into::into)
}

/// Runs the case `f`; `None` when no adapter knows it.
pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    text::dispatch(f, args)
        .or_else(|| data::dispatch(f, args))
        .or_else(|| surfaces::dispatch(f, args))
        .or_else(|| decisions::dispatch(f, args))
        .or_else(|| exec::dispatch(f, args))
}

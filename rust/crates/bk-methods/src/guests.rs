//! A channel's guest links ("channel-guests-v1"): each owner's call is cut to its shape before the computer's app
//! sees it. It follows `guestArgs` in `mobile/link-host/guests.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value};
use regex::Regex;

use crate::access::{arg, finite, g, len, nullish, plain, refusal, s, text};
use crate::checks::re;
use crate::methods::GUEST_METHODS;

static ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{16}$"));

/// The channel first; then what a new guest may do, or a link's id and what changes.
pub fn guest_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !GUEST_METHODS.contains(&method) {
        return Ok(None);
    }
    let channel = text(arg(args, 0)).filter(|channel| !channel.is_empty() && len(channel) <= 200);
    let Some(channel) = channel else { return Err(refusal("Unknown channel")) };
    let channel = s(channel);
    if method == "guestLinks" || method == "previewGuests" {
        return Ok(Some(vec![channel]));
    }
    let create = method == "createGuestLink";
    let patch = arg(args, if create { 1 } else { 2 });
    let id = if create {
        None
    } else {
        let id = text(arg(args, 1)).filter(|id| ID.is_match(id));
        let Some(id) = id else { return Err(refusal("Unknown guest link")) };
        Some(s(id))
    };
    if method == "renewGuestLink" || method == "turnOffGuestLink" {
        return Ok(Some([Some(channel), id].into_iter().flatten().collect()));
    }
    let mut out = Map::new();
    if !nullish(patch) {
        if !plain(patch) {
            return Err(refusal("Choose what the guest can do."));
        }
        if let Some(name) = g(patch, "name") {
            if name.as_str().is_none_or(|name| len(name) > 200) {
                return Err(refusal("Use a shorter name."));
            }
            out.insert("name".into(), name.clone());
        }
        if let Some(access) = g(patch, "access") {
            if access.as_str().is_none_or(|access| access != "read" && access != "write") {
                return Err(refusal("Choose what the guest can do: read, or read and write."));
            }
            out.insert("access".into(), access.clone());
        }
        if let Some(until) = g(patch, "expiresAt") {
            if finite(Some(until)).is_none() {
                return Err(refusal("Choose when the link expires."));
            }
            out.insert("expiresAt".into(), until.clone());
        }
    }
    Ok(Some([Some(channel), id, Some(Value::Object(out))].into_iter().flatten().collect()))
}

//! Write-only Calendar on an enrolled Mac. This is deliberately a subset of
//! phone_calendar_create_event. Never silently discard a requested calendar or event field.

use std::sync::LazyLock;

use bk_base::{Json, Result, Value, js, json, refuse};
use jiff::Timestamp;
use regex::Regex;

struct Event<'a> {
    title: &'a str,
    start: i64,
    end: i64,
}

fn time(value: &str) -> Result<i64> {
    // The host and the Mac can be in different time zones. Require absolute times.
    static ISO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-5][0-9](\.[0-9]{1,3})?)?(Z|[+-][0-9]{2}:[0-9]{2})$").unwrap());
    if ISO.is_match(value)
        && let Ok(at) = value.parse::<Timestamp>()
    {
        return Ok(at.as_millisecond());
    }
    refuse!("Give Calendar start and end times with a time zone, such as 2030-05-01T09:00:00-07:00.");
}

fn event(params: &Value) -> Result<Event<'_>> {
    if params.as_object().is_none_or(|fields| fields.keys().any(|key| !matches!(key.as_str(), "title" | "start" | "end"))) {
        refuse!("Give only title, start and end. This Mac can add events to the default calendar only.");
    }
    let title = params.text("title").unwrap_or_default();
    if title.trim().is_empty() || js::len(title) > 500 || title.chars().any(char::is_control) {
        refuse!("Give a single-line event title of up to 500 characters.");
    }
    let start = time(params.text("start").unwrap_or_default())?;
    let end = time(params.text("end").unwrap_or_default())?;
    if end <= start || end - start > 3660 * 86_400_000 {
        refuse!("Choose an end time after the start and within 3,660 days.");
    }
    Ok(Event { title, start, end })
}

/// Validate before showing the person the event to approve.
pub fn validate(params: &Value) -> Result<()> {
    event(params).map(|_| ())
}

/// Does not prompt or open an event store.
pub fn status() -> &'static str {
    #[cfg(target_os = "macos")]
    return native::status();
    #[cfg(not(target_os = "macos"))]
    "unavailable"
}

/// Only for a local tap on the permission button, never for a bot request.
pub async fn request() -> Result<&'static str> {
    #[cfg(target_os = "macos")]
    native::request().await?;
    Ok(status())
}

fn save(params: &Value, access: &str, write: impl FnOnce(&str, i64, i64) -> bool) -> Result<Value> {
    if access != "granted" {
        refuse!("Allow Calendar event creation on this Mac first.");
    }
    let Event { title, start, end } = event(params)?;
    if !write(title, start, end) {
        refuse!("Couldn’t save the event. Check Calendar access and your default calendar on this Mac.");
    }
    Ok(json!({"created":true}))
}

/// For a single locally approved change. No identifiers or existing data leave the Mac.
pub async fn create(params: &Value) -> Result<Value> {
    #[cfg(target_os = "macos")]
    return save(params, status(), native::write);
    #[cfg(not(target_os = "macos"))]
    save(params, status(), |_, _, _| false)
}

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::{CString, c_char, c_void};

    use super::*;
    use tokio::sync::oneshot;

    unsafe extern "C" {
        fn bk_calendar_status() -> i32;
        fn bk_calendar_request(context: *mut c_void, done: extern "C" fn(*mut c_void));
        fn bk_calendar_create(title: *const c_char, start: f64, end: f64) -> i32;
    }

    pub(super) fn status() -> &'static str {
        // SAFETY: no borrowed objects or thread-local state cross this call.
        match unsafe { bk_calendar_status() } {
            1 => "ask",
            2 => "denied",
            3 => "granted",
            _ => "unavailable",
        }
    }

    extern "C" fn done(context: *mut c_void) {
        // SAFETY: the native request calls done once with the sender it owns.
        let reply = unsafe { Box::from_raw(context.cast::<oneshot::Sender<()>>()) };
        let _ = reply.send(());
    }

    pub(super) async fn request() -> Result<()> {
        match status() {
            "ask" => {
                let (sender, reply) = oneshot::channel::<()>();
                // SAFETY: ownership passes to done. Dropping the future only drops the receiver.
                unsafe { bk_calendar_request(Box::into_raw(Box::new(sender)).cast(), done) };
                reply.await.map_err(|_| bk_base::Error::new("Calendar didn’t answer the permission request."))?;
            }
            "denied" => {
                let opened = tokio::process::Command::new("/usr/bin/open")
                    .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars")
                    .status()
                    .await;
                if !opened.is_ok_and(|s| s.success()) {
                    refuse!("Open System Settings › Privacy & Security › Calendars to change access.");
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn write(title: &str, start: i64, end: i64) -> bool {
        let Ok(title) = CString::new(title) else { return false };
        // SAFETY: EventKit copies the title during the call, before the CString drops.
        unsafe { bk_calendar_create(title.as_ptr(), start as f64 / 1000., end as f64 / 1000.) == 1 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_valid_new_event_reaches_the_writer_with_permission() {
        let input = json!({"title":"Sample", "start":"2030-05-01T09:00:00-07:00", "end":"2030-05-01T17:00Z"});
        for access in ["ask", "denied", "unavailable"] {
            assert!(save(&input, access, |_, _, _| panic!("no consent")).is_err());
        }
        for (key, value) in [
            ("calendar", "Personal"),
            ("id", "existing"),
            ("notes", "ignored"),
            ("title", "invalid\0title"),
            ("end", "2030-05-01T09:30"),
            ("end", "2030-05-01T15:30Z"),
            ("start", "2030-02-30T13:00Z"),
        ] {
            let mut bad = input.clone();
            bad[key] = json!(value);
            assert!(save(&bad, "granted", |_, _, _| panic!("unsupported {key}")).is_err());
        }
        let saved = save(&input, "granted", |title, start, end| {
            assert_eq!(title, "Sample");
            assert_eq!(end - start, 3_600_000);
            true
        })
        .unwrap();
        assert_eq!(saved, json!({"created":true}));
    }
}

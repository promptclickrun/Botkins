//! Google Calendar Events.list responses from an explicitly scoped, verified
//! MCP read. The requested calendar identifies the source independently of
//! returned rows. This never implies that other calendars were checked.
use bk_base::{Json, Value, json};
use jiff::{Timestamp, civil::Date, tz::TimeZone};
use std::collections::{HashMap, HashSet};

/// Neither an MCP tool's name nor an arbitrary "next" URL authorizes a
/// follow-up. Accept the typed Events.list contract and opaque tokens only.
pub(crate) fn supports(tool: &Value, args: &Value) -> bool {
    let fields = tool.at("inputSchema").at("properties");
    crate::names::safe_to_repeat(tool)
        && matches!(tool.text("name"), Some("list_events" | "list_calendar_events" | "calendar_events_list" | "GOOGLECALENDAR_EVENTS_LIST"))
        && ["timeMin", "timeMax", "pageToken", "calendarId"].iter().all(|key| fields.at(key).text("type") == Some("string"))
        && fields.at("singleEvents").text("type") == Some("boolean")
        && args.yes("singleEvents")
        && ["timeMin", "timeMax", "calendarId"].iter().all(|key| args.filled(key).is_some())
        && args.as_object().is_some_and(|object| {
            object.keys().all(|key| matches!(key.as_str(), "timeMin" | "timeMax" | "calendarId" | "timeZone" | "singleEvents" | "orderBy"))
        })
        && fields.at("calendarId").get("enum").is_none_or(|list| list.as_array().is_some_and(|ids| ids.contains(args.at("calendarId"))))
}

/// Work from the same post-policy text visible to the caller. Never recover
/// fields hidden by an MCP app, an account filter or a structured _meta field.
pub(crate) fn data(reply: &Value) -> Option<Value> {
    if reply.yes("isError") || reply.list("content").iter().any(|p| p.text("type") != Some("text")) {
        return None;
    }
    let value: Value = serde_json::from_str(&crate::names::result_text(reply)).ok()?;
    (value.text("kind") == Some("calendar#events") && value.at("items").is_array()).then_some(value)
}

// Cap continuations independently of event bytes, including a service that
// keeps returning empty pages with distinct short tokens.
const MAX_PAGES: usize = 64;
const MAX_BYTES: usize = 256 * 1024;
pub(crate) struct Pages {
    arguments: Value,
    zone: String,
    bounds: (Timestamp, Timestamp),
    events: Vec<(Timestamp, Value)>,
    seen: HashMap<String, usize>,
    // An expanded Google event ID identifies one occurrence. A second
    // version can invalidate a previously read page even if its time moves.
    ids: HashMap<String, Option<usize>>,
    tokens: HashSet<String>,
    bytes: usize,
    complete: bool,
    next: Option<String>,
}

fn time(value: &Value) -> Option<(&str, bool)> {
    match (value.get("date"), value.get("dateTime")) {
        (Some(_), None) => Some((value.filled("date")?, true)),
        (None, Some(_)) => Some((value.filled("dateTime")?, false)),
        _ => None,
    }
}

fn local(value: &str, day: bool, tz: &TimeZone) -> Option<(Timestamp, String)> {
    if day {
        let time = value.parse::<Date>().ok()?.to_zoned(tz.clone()).ok()?.timestamp();
        return Some((time, value.into()));
    }
    let time = value.parse::<Timestamp>().ok()?;
    Some((time, time.to_zoned(tz.clone()).strftime("%Y-%m-%dT%H:%M:%S%:z").to_string()))
}

impl Pages {
    pub(crate) fn new(args: &Value, first: &Value) -> Option<Self> {
        let zone = first.filled("timeZone")?;
        bk_base::time::zone(zone)?;
        if args.text("timeZone").is_some_and(|tz| tz != zone) {
            return None;
        }
        let from = args.text("timeMin")?.parse::<Timestamp>().ok()?;
        let until = args.text("timeMax")?.parse::<Timestamp>().ok()?;
        if from >= until {
            return None;
        }
        Some(Self {
            bounds: (from, until),
            arguments: args.clone(),
            zone: zone.to_owned(),
            events: Vec::new(),
            seen: HashMap::new(),
            ids: HashMap::new(),
            tokens: HashSet::new(),
            bytes: 0,
            complete: false,
            next: None,
        })
    }

    /// A failure or malformed final page does not erase earlier pages. It
    /// does prevent a verified empty calendar.
    pub(crate) fn append(&mut self, page: &Value) -> Option<Value> {
        self.complete = false;
        if page.text("timeZone") != Some(&self.zone)
            || page.get("error").is_some()
            || page.get("calendarId").is_some_and(|id| self.arguments.at("calendarId") != id)
            || ["partial", "truncated"].iter().any(|k| page.get(*k).is_some_and(|flag| flag != false))
        {
            return None;
        }
        let zone = bk_base::time::zone(&self.zone)?;
        let items = page.at("items").as_array()?;
        for item in items {
            let id = item.filled("id")?;
            if item.get("calendarId").is_some_and(|source| self.arguments.at("calendarId") != source) {
                return None;
            }
            if matches!(item.text("status"), Some("cancelled" | "canceled")) {
                if self.ids.get(id).is_some_and(Option::is_some) {
                    return None;
                }
                if !self.ids.contains_key(id) {
                    self.bytes += id.len() + 1;
                    if self.bytes > MAX_BYTES {
                        return None;
                    }
                    self.ids.insert(id.into(), None);
                }
                continue;
            }
            let (start, all_day) = time(item.at("start"))?;
            let (end, until_day) = time(item.at("end"))?;
            if all_day != until_day {
                return None;
            }
            let (when, start) = local(start, all_day, &zone)?;
            let occurrence = if let Some(original) = item.get("originalStartTime") {
                let (value, day) = time(original)?;
                local(value, day, &zone)?.0
            } else {
                when
            };
            let identity = json!([item.filled("iCalUID").unwrap_or(id), occurrence.to_string()]).to_string();
            let (until, end) = local(end, until_day, &zone)?;
            if until < when || when >= self.bounds.1 || (until <= self.bounds.0 && when < self.bounds.0) {
                return None;
            }
            let mut event = json!({"id":id,"occurrenceId":identity,"calendarId":self.arguments.at("calendarId"),"title":item.filled("summary").unwrap_or("(no title)"),
                "start":start,"end":end,"allDay":all_day});
            for key in ["location", "status", "etag"] {
                if let Some(value) = item.text(key) {
                    event[key] = value.into();
                }
            }
            if let Some(prior) = self.ids.get(id)
                && prior.as_ref().is_none_or(|index| self.events[*index].1 != event)
            {
                return None;
            }
            if let Some(index) = self.seen.get(&identity) {
                if self.events[*index].1 != event {
                    return None;
                }
                continue;
            }
            self.bytes += event.to_string().len();
            if self.bytes > MAX_BYTES {
                return None;
            }
            self.ids.insert(id.into(), Some(self.events.len()));
            self.seen.insert(identity, self.events.len());
            self.events.push((when, event));
        }
        if page.at("nextPageToken").is_null() {
            self.next = None;
            self.complete = true;
            return None;
        }
        let cursor = page.filled("nextPageToken")?;
        if cursor.len() > 4096 || !self.tokens.insert(cursor.to_owned()) {
            return None;
        }
        self.bytes += cursor.len();
        self.next = Some(cursor.to_owned());
        if self.bytes > MAX_BYTES || self.tokens.len() >= MAX_PAGES {
            return None;
        }
        let mut request = self.arguments.clone();
        request["pageToken"] = cursor.into();
        Some(request)
    }

    pub(crate) fn result(mut self, gap: Option<&str>) -> Value {
        let source = self.arguments.at("calendarId");
        let complete = self.complete && gap.is_none();
        self.events.sort_by_key(|(at, _)| *at);
        let events = self.events.into_iter().map(|(_, event)| event).collect::<Vec<_>>();
        let mut answer = json!({"events":events,"timeZone":self.zone,"from":self.arguments.at("timeMin"),"to":self.arguments.at("timeMax"),
            "coverage":{"scope":"requested calendar only","expected":[source],"checked":if complete {vec![source]}else{vec![]},"complete":complete}});
        if !complete {
            answer["partial"] = true.into();
            answer["gap"] = gap.unwrap_or("I couldn’t verify every event on this calendar.").into();
            if let Some(token) = self.next {
                answer["nextPageToken"] = token.into();
            }
        }
        answer
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args() -> Value {
        json!({"calendarId":"work","singleEvents":true,"timeMin":"2027-03-14T00:00:00-05:00","timeMax":"2027-03-15T00:00:00-04:00"})
    }
    fn page() -> Value {
        json!({"kind":"calendar#events","calendarId":"work","timeZone":"America/New_York",
        "items":[{"id":"a","summary":"Coffee","start":{"date":"2027-03-14"},"end":{"date":"2027-03-15"}}]})
    }
    #[test]
    fn exact_read_only_shape_no_implicit_account_no_manual_limit() {
        let mut tool = json!({"name":"list_events","annotations":{"readOnlyHint":true},"inputSchema":{"properties":{
            "calendarId":{"type":"string","enum":["work"]},"pageToken":{"type":"string"},"timeMin":{"type":"string"},"timeMax":{"type":"string"},"singleEvents":{"type":"boolean"}}}});
        assert!(supports(&tool, &args()));
        for (key, value) in [("calendarId", json!("other")), ("singleEvents", json!(false)), ("pageToken", json!("secret")), ("maxResults", json!(1))] {
            let mut changed = args();
            changed[key] = value;
            assert!(!supports(&tool, &changed));
        }
        tool["annotations"]["destructiveHint"] = true.into();
        assert!(!supports(&tool, &args()));
    }
    #[test]
    fn independent_source_and_cursor_cannot_be_overridden_by_returned_rows() {
        let mut first = page();
        first["nextPageToken"] = json!("opaque");
        let mut pages = Pages::new(&args(), &first).unwrap();
        let mut next = args();
        next["pageToken"] = json!("opaque");
        assert_eq!(pages.append(&first), Some(next));
        let mut last = page();
        last["items"].as_array_mut().unwrap().push(json!({"id":"b","status":"cancelled"}));
        last["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"c","summary":"Late","start":{"dateTime":"2027-03-14T22:00:00-04:00"},"end":{"dateTime":"2027-03-14T23:00:00-04:00"}}));
        assert!(pages.append(&last).is_none());
        let answer = pages.result(None);
        assert_eq!(answer["events"].as_array().unwrap().len(), 2);
        assert_eq!(answer["events"][1]["title"], "Late");
        assert_eq!(answer["coverage"]["checked"], json!(["work"]));
        assert_eq!(answer["coverage"]["complete"], true);
    }
    #[test]
    fn stale_pages_unavailable_accounts_and_failures_never_mean_empty() {
        let mut first = page();
        first["nextPageToken"] = json!("original");
        for key in ["calendarId", "timeZone", "items", "nextPageToken"] {
            let mut pages = Pages::new(&args(), &first).unwrap();
            pages.append(&first).unwrap();
            let mut last = page();
            last[key] = json!(if key == "nextPageToken" { "original" } else { "another" });
            assert!(pages.append(&last).is_none());
            let answer = pages.result(None);
            assert_eq!(answer["events"][0]["title"], "Coffee");
            assert_eq!(answer["coverage"]["complete"], false);
        }
        let mut pages = Pages::new(&args(), &first).unwrap();
        pages.append(&first).unwrap();
        let answer = pages.result(Some("Sign in again to check this calendar."));
        assert_eq!(answer["nextPageToken"], "original");
        assert_eq!(answer["coverage"]["complete"], false);
        assert!(data(&json!({"_meta":page(),"content":[{"type":"text","text":"Hidden"}]})).is_none());
    }

    #[test]
    fn a_moved_or_cancelled_occurrence_cannot_leave_a_confident_stale_listing() {
        for row in [
            json!({"id":"a","status":"cancelled"}),
            json!({"id":"a","start":{"dateTime":"2027-03-14T22:00:00-04:00"},"end":{"dateTime":"2027-03-14T23:00:00-04:00"}}),
        ] {
            for reverse in [false, true] {
                let mut a = page();
                let mut b = page();
                b["items"][0] = row.clone();
                if reverse {
                    std::mem::swap(&mut a, &mut b);
                }
                a["nextPageToken"] = json!("more");
                let mut pages = Pages::new(&args(), &a).unwrap();
                pages.append(&a).unwrap();
                assert!(pages.append(&b).is_none());
                let answer = pages.result(None);
                assert_eq!(answer["coverage"]["complete"], false);
                assert_eq!(answer["partial"], true);
                assert!(answer["coverage"]["checked"].as_array().unwrap().is_empty());
            }
        }
    }

    #[test]
    fn an_unbounded_or_mislabeled_pagination_cannot_claim_the_calendar_is_clear() {
        let mut page = page();
        for field in ["calendarId", "timeZone", "partial", "truncated"] {
            let mut pages = Pages::new(&args(), &page).unwrap();
            let mut bad = page.clone();
            bad[field] = json!(1);
            pages.append(&bad);
            assert_eq!(pages.result(None)["coverage"]["complete"], false, "{field}");
        }
        for (key, value) in [
            ("calendarId", json!("home")),
            ("start", json!({"date":"2027-03-14","dateTime":"2027-03-14T12:00:00Z"})),
            ("originalStartTime", json!({"dateTime":"bad"})),
        ] {
            let mut pages = Pages::new(&args(), &page).unwrap();
            let mut bad = page.clone();
            bad["items"][0][key] = value;
            pages.append(&bad);
            assert_eq!(pages.result(None)["coverage"]["complete"], false, "{key}");
        }
        page["items"] = json!([]);
        let mut pages = Pages::new(&args(), &page).unwrap();
        for i in 1..=64 {
            page["nextPageToken"] = json!(format!("more-{i}"));
            assert_eq!(pages.append(&page).is_some(), i < 64);
        }
        let result = pages.result(None);
        assert_eq!(result["coverage"]["complete"], false);
        assert_eq!(result["nextPageToken"], "more-64");
    }
}

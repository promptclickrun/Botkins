//! Public headlines for the feed: a fixed list of publishers, fetched without anything of the person in the request
//! (`feed-headlines.mjs`).

use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Result, js, refuse};
use bk_tools::summary::locale_compare;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use unicode_normalization::UnicodeNormalization as _;
use url::Url;

use super::xml::{self, Event, NAMED_ENTITIES};
use crate::passes::Fut;

/// One publisher's feed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicFeed {
    pub publisher: String,
    pub url: String,
    /// The domains a story of it may link to.
    pub domains: Vec<String>,
}

/// The feeds of the host, in the order the topics interleave (`PUBLIC_FEEDS`).
pub fn public_feeds() -> Vec<PublicFeed> {
    const FEEDS: [(&str, &str, &[&str]); 18] = [
        ("BBC News", "https://feeds.bbci.co.uk/news/world/rss.xml", &["bbc.co.uk", "bbc.com"]),
        ("Ars Technica", "https://feeds.arstechnica.com/arstechnica/index", &["arstechnica.com"]),
        ("Phys.org", "https://phys.org/rss-feed/", &["phys.org"]),
        ("Financial Times", "https://www.ft.com/rss/home/international", &["ft.com"]),
        ("The Guardian", "https://www.theguardian.com/uk/culture/rss", &["theguardian.com"]),
        ("ESPN", "https://www.espn.com/espn/rss/news", &["espn.com"]),
        ("NPR", "https://feeds.npr.org/1001/rss.xml", &["npr.org"]),
        ("The Verge", "https://www.theverge.com/rss/index.xml", &["theverge.com"]),
        ("STAT", "https://www.statnews.com/feed/", &["statnews.com"]),
        ("The New York Times", "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml", &["nytimes.com"]),
        ("Smithsonian Magazine", "https://www.smithsonianmag.com/rss/latest_articles/", &["smithsonianmag.com"]),
        ("BBC Sport", "https://feeds.bbci.co.uk/sport/rss.xml", &["bbc.co.uk", "bbc.com"]),
        ("Deutsche Welle", "https://rss.dw.com/xml/rss-en-top", &["dw.com"]),
        ("Wired", "https://www.wired.com/feed/rss", &["wired.com"]),
        ("NASA", "https://www.nasa.gov/news-release/feed/", &["nasa.gov"]),
        ("The Wall Street Journal", "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness", &["wsj.com"]),
        ("Variety", "https://variety.com/feed/", &["variety.com"]),
        ("Al Jazeera", "https://www.aljazeera.com/xml/rss/all.xml", &["aljazeera.com"]),
    ];
    FEEDS
        .iter()
        .map(|(publisher, url, domains)| PublicFeed {
            publisher: (*publisher).into(),
            url: (*url).into(),
            domains: domains.iter().map(|d| (*d).into()).collect(),
        })
        .collect()
}

/// A headline.
#[derive(Clone, Debug, PartialEq)]
pub struct Story {
    pub title: String,
    pub url: String,
    pub publisher: String,
    pub published_at: i64,
    pub feed_url: String,
}

const TRACKING: &[&str] = &[
    "fbclid",
    "gclid",
    "gbraid",
    "wbraid",
    "dclid",
    "msclkid",
    "yclid",
    "twclid",
    "igshid",
    "igsh",
    "si",
    "spm",
    "ved",
    "ei",
    "ocid",
    "ncid",
    "cmpid",
    "icid",
    "itid",
    "src",
    "ref",
    "ref_src",
    "ref_url",
    "referrer",
    "source",
    "traffic_source",
    "maca",
    "mod",
    "taid",
    "smid",
    "sref",
    "s_cid",
    "guccounter",
    "partner",
    "partnerid",
    "rss",
    "feed",
    "campaign",
    "medium",
    "curator",
    "nd_source",
    "rb_clickid",
    "wickedid",
    "mkt_tok",
    "_hsenc",
    "_hsmi",
    "hsctatracking",
];
const TRACKING_PREFIXES: &[&str] = &["utm", "at", "ga", "mc", "fb", "tw", "pk", "piwik", "mtm", "hsa", "vero", "oly", "guce", "stm", "icid", "cmp", "sp", "cx"];

fn is_tracking(key: &str) -> bool {
    let lower = key.to_lowercase();
    let prefixed = {
        let head = key.to_ascii_lowercase();
        key.is_ascii() && (TRACKING_PREFIXES.iter().any(|prefix| head.starts_with(&format!("{prefix}_"))) || head.starts_with("syn-"))
    };
    prefixed || TRACKING.contains(&lower.as_str())
}

/// The URL when it is a plain https address of one of the domains: no login, no port, no address of a machine (`publicUrl`).
pub fn public_url(raw: &str, base: Option<&Url>, domains: &[String]) -> Option<Url> {
    let url = match base {
        Some(base) => base.join(raw).ok()?,
        None => Url::parse(raw).ok()?,
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.').to_owned();
    if !host.contains('.')
        || host.parse::<std::net::IpAddr>().is_ok()
        || [".localhost", ".local", ".internal", ".lan", ".home.arpa"].iter().any(|end| host.ends_with(end))
    {
        return None;
    }
    domains.iter().any(|domain| host == *domain || host.ends_with(&format!(".{domain}"))).then_some(url)
}

fn is_junk(c: char) -> bool {
    js::is_space(c) || matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// The text of a piece of HTML: no tags, no script or style, a space around blocks (`plainText` of the parsed fragment).
fn html_text(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(at) = rest.find('<') {
        out.push_str(&decode_html(&rest[..at]));
        let tag = &rest[at..];
        if let Some(body) = tag.strip_prefix("<!--") {
            rest = body.find("-->").map_or("", |end| &body[end + 3..]);
            continue;
        }
        let name_start = tag[1..].strip_prefix('/').unwrap_or(&tag[1..]);
        if !name_start.starts_with(|c: char| c.is_ascii_alphabetic()) {
            if tag.starts_with("<!") || tag.starts_with("<?") || tag.starts_with("</") {
                rest = tag.find('>').map_or("", |end| &tag[end + 1..]);
            } else {
                out.push('<');
                rest = &tag[1..];
            }
            continue;
        }
        let name_end = name_start.find(|c: char| !c.is_ascii_alphanumeric()).unwrap_or(name_start.len());
        let name = name_start[..name_end].to_ascii_lowercase();
        let end = quoted_end(tag);
        let after = &tag[end..];
        if matches!(name.as_str(), "script" | "style") && !tag.starts_with("</") {
            let closing = format!("</{name}");
            let lower = after.to_ascii_lowercase();
            rest = match lower.find(&closing) {
                Some(found) => after[found..].find('>').map_or("", |close| &after[found + close + 1..]),
                None => "",
            };
            continue;
        }
        if matches!(name.as_str(), "br" | "p" | "div" | "li" | "tr" | "td" | "th" | "hr")
            || (name.len() == 2 && name.starts_with('h') && name[1..].starts_with(|c: char| ('1'..='6').contains(&c)))
        {
            out.push(' ');
        }
        rest = after;
    }
    out.push_str(&decode_html(rest));
    out
}

/// The byte after the `>` that ends the tag at the start of `tag`, quotes respected.
fn quoted_end(tag: &str) -> usize {
    let mut quote: Option<char> = None;
    for (at, c) in tag.char_indices() {
        match (quote, c) {
            (Some(open), c) if c == open => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, '>') => return at + 1,
            _ => {}
        }
    }
    tag.len()
}

fn decode_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let decoded = after.find(';').filter(|end| *end <= 32).and_then(|end| {
            let name = &after[..end];
            let value = match name.strip_prefix('#') {
                Some(number) => {
                    let code = match number.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16).ok(),
                        None => number.parse::<u32>().ok(),
                    }?;
                    xml::numeric_entity(code, true)?.to_string()
                }
                None => NAMED_ENTITIES.iter().find(|(known, _)| *known == name)?.1.to_owned(),
            };
            Some((value, end + 1))
        });
        match decoded {
            Some((value, used)) => {
                out.push_str(&value);
                rest = &after[used..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// A title as one clean line of at most 120 units, cut at a word (`cleanTitle`).
pub fn clean_title(html: &str) -> String {
    // The HTML reader leaves a raw NUL out of text; `&#0;` was already made a replacement character.
    let text = html_text(html).replace('\0', "");
    let mut line = String::with_capacity(text.len());
    let mut gap = false;
    for c in text.chars() {
        if is_junk(c) {
            gap = true;
        } else {
            if gap {
                line.push(' ');
                gap = false;
            }
            line.push(c);
        }
    }
    // A leading or trailing run of junk is one space that trim removes again.
    let text = js::trim(&line).to_owned();
    if js::len(&text) <= 120 {
        return text;
    }
    let head = js::head(&text, 119);
    let cut = head.rfind(' ').filter(|byte| js::len(&head[..*byte]) > 60);
    let kept = match cut {
        Some(byte) => &head[..byte],
        None => head,
    };
    format!("{}…", js::trim_end(kept))
}

/// What a feed says of an item.
#[derive(Default)]
struct Item {
    title: String,
    link: String,
    alternate: String,
    pubdate: String,
    published: String,
    dc_date: String,
    updated: String,
}

impl Item {
    fn field(&mut self, name: &str) -> Option<&mut String> {
        Some(match name {
            "title" => &mut self.title,
            "link" => &mut self.link,
            "pubdate" => &mut self.pubdate,
            "published" => &mut self.published,
            "dc:date" => &mut self.dc_date,
            "updated" => &mut self.updated,
            _ => return None,
        })
    }
}

/// `Date.parse` for what feeds write: ISO forms, RFC 2822 and the two legacy shapes V8 also reads.
fn date_parse(text: &str) -> Option<i64> {
    if let Some(at) = bk_base::time::parse(text) {
        return Some(at);
    }
    if let Ok(zoned) = jiff::fmt::rfc2822::parse(text) {
        return Some(zoned.timestamp().as_millisecond());
    }
    legacy_date(text)
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/// `[Weekday,] Month D, YYYY [HH:MM[:SS]] [zone]` and `M/D/YYYY [HH:MM[:SS]] [zone]`, which `Date.parse` reads by its legacy rules. Without
/// a zone the time is local, as there.
fn legacy_date(text: &str) -> Option<i64> {
    let tokens: Vec<&str> = text.split(|c: char| c.is_whitespace() || c == ',').filter(|token| !token.is_empty() && !token.starts_with('(')).collect();
    let word_of = |token: &str, names: &[&str]| {
        names.iter().position(|name| token.len() >= 3 && token.to_ascii_lowercase().starts_with(name) && token.chars().all(|c| c.is_ascii_alphabetic()))
    };
    let mut at = 0;
    if tokens.get(at).is_some_and(|token| word_of(token, &WEEKDAYS).is_some()) {
        at += 1;
    }
    let (year, month, day) = if let Some(month) = tokens.get(at).and_then(|token| word_of(token, &MONTHS)) {
        let day: i8 = tokens.get(at + 1)?.parse().ok()?;
        let year: i16 = tokens.get(at + 2)?.parse().ok()?;
        at += 3;
        (year, i8::try_from(month + 1).ok()?, day)
    } else {
        let mut parts = tokens.get(at)?.split('/');
        let month: i8 = parts.next()?.parse().ok()?;
        let day: i8 = parts.next()?.parse().ok()?;
        let year: i16 = parts.next()?.parse().ok()?;
        if parts.next().is_some() {
            return None;
        }
        at += 1;
        (year, month, day)
    };
    let (mut hour, mut minute, mut second) = (0_i8, 0_i8, 0_i8);
    if let Some(time) = tokens.get(at).filter(|token| token.contains(':')) {
        let mut parts = time.split(':');
        hour = parts.next()?.parse().ok()?;
        minute = parts.next()?.parse().ok()?;
        second = parts.next().map_or(Some(0), |second| second.parse().ok())?;
        at += 1;
    }
    let offset_seconds = match tokens.get(at).map(|token| token.to_ascii_uppercase()) {
        None => None,
        Some(zone) if matches!(zone.as_str(), "GMT" | "UTC" | "UT" | "Z") => Some(0),
        Some(zone) if zone.len() == 5 && (zone.starts_with('+') || zone.starts_with('-')) => {
            let hours: i32 = zone.get(1..3)?.parse().ok()?;
            let minutes: i32 = zone.get(3..5)?.parse().ok()?;
            let seconds = hours * 3600 + minutes * 60;
            Some(if zone.starts_with('-') { -seconds } else { seconds })
        }
        Some(_) => return None,
    };
    if tokens.len() > at + usize::from(offset_seconds.is_some()) {
        return None;
    }
    let year = if (0..50).contains(&year) {
        year + 2000
    } else if (50..100).contains(&year) {
        year + 1900
    } else {
        year
    };
    let civil = jiff::civil::DateTime::new(year, month, day, hour, minute, second, 0).ok()?;
    let zone = match offset_seconds {
        Some(seconds) => jiff::tz::TimeZone::fixed(jiff::tz::Offset::from_seconds(seconds).ok()?),
        None => jiff::tz::TimeZone::system(),
    };
    Some(civil.to_zoned(zone).ok()?.timestamp().as_millisecond())
}

fn story_from(item: &Item, feed: &PublicFeed, now: i64) -> Option<Story> {
    let published_at = [&item.pubdate, &item.published, &item.dc_date, &item.updated]
        .into_iter()
        .filter(|date| !date.is_empty() && !date.chars().all(|c| c.is_ascii_digit()))
        .find_map(|date| date_parse(date))?;
    if published_at > now {
        return None;
    }
    let raw = if item.link.is_empty() { &item.alternate } else { &item.link };
    let mut url = public_url(raw, None, &feed.domains)?;
    if url.path() == "/" && url.query().is_none_or(str::is_empty) {
        return None;
    }
    url.set_fragment(None);
    let pairs: Vec<(String, String)> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
    if pairs.iter().any(|(key, _)| is_tracking(key)) {
        let kept: Vec<&(String, String)> = pairs.iter().filter(|(key, _)| !is_tracking(key)).collect();
        if kept.is_empty() {
            url.set_query(None);
        } else {
            url.query_pairs_mut().clear().extend_pairs(kept.iter().map(|(key, value)| (key.as_str(), value.as_str())));
        }
    }
    let title = clean_title(&item.title);
    if title.is_empty() {
        return None;
    }
    Some(Story { title, url: url.to_string(), publisher: feed.publisher.clone(), published_at, feed_url: feed.url.clone() })
}

fn newest_first(a: &Story, b: &Story) -> std::cmp::Ordering {
    b.published_at.cmp(&a.published_at).then_with(|| locale_compare(&a.publisher, &b.publisher)).then_with(|| locale_compare(&a.url, &b.url))
}

/// The stories of a feed, newest first. An error when the text is not a feed this host reads.
pub fn parse_feed(text: &str, feed: &PublicFeed, now: i64) -> std::result::Result<Vec<Story>, String> {
    let mut stories = Vec::new();
    let (mut depth, mut entry_depth, mut count) = (0usize, 0usize, 0usize);
    let mut item: Option<Item> = None;
    let mut field: Option<&'static str> = None;
    let mut value = String::new();
    xml::read(text, |event| {
        match event {
            Event::Open { name, attributes } => {
                depth += 1;
                if depth > 64 {
                    return Err("Feed nesting limit exceeded.".into());
                }
                let name = name.to_lowercase();
                if item.is_none() && (name == "item" || name == "entry") && {
                    count += 1;
                    count <= 100
                } {
                    item = Some(Item::default());
                    entry_depth = depth;
                } else if let Some(open) = item.as_mut().filter(|_| depth == entry_depth + 1) {
                    // Only direct children: Atom source metadata and summaries are no stories.
                    field = ["title", "link", "pubdate", "published", "dc:date", "updated"].into_iter().find(|known| *known == name);
                    value.clear();
                    let attribute = |wanted: &str| attributes.iter().find(|(key, _)| key == wanted).map(|(_, found)| found.as_str());
                    if let (Some("link"), Some(href)) = (field, attribute("href").filter(|href| !href.is_empty())) {
                        field = None;
                        let rel = attribute("rel");
                        if rel.is_none_or(|rel| js::trim(rel).eq_ignore_ascii_case("alternate")) {
                            let slot =
                                if attribute("type").is_some_and(|kind| kind.to_lowercase().contains("html")) { &mut open.link } else { &mut open.alternate };
                            if slot.is_empty() {
                                *slot = href.to_owned();
                            }
                        }
                    }
                } else if field == Some("title") {
                    value.push_str(&format!("<{name}>"));
                }
            }
            Event::Text(text) => {
                if field.is_some() && js::len(&value) < 4096 {
                    // The reader decoded XML entities already; the title is read as HTML next, so a bare "&" is escaped again.
                    if field == Some("title") {
                        value.push_str(
                            &text
                                .replace('&', "&amp;")
                                .chars()
                                .map(|c| if ('\u{80}'..='\u{9f}').contains(&c) { format!("&#{};", c as u32) } else { c.to_string() })
                                .collect::<String>(),
                        );
                    } else {
                        value.push_str(&text);
                    }
                }
            }
            Event::CData(text) => {
                if field.is_some() && js::len(&value) < 4096 {
                    value.push_str(&text);
                }
            }
            Event::Close(name) => {
                if item.is_some() && depth == entry_depth {
                    if let Some(done) = item.take()
                        && let Some(story) = story_from(&done, feed, now)
                    {
                        stories.push(story);
                    }
                } else if depth == entry_depth + 1
                    && let (Some(open), Some(key)) = (item.as_mut(), field)
                {
                    let held = js::trim(js::head(&value, 4096)).to_owned();
                    if let Some(slot) = open.field(key).filter(|slot| slot.is_empty()) {
                        *slot = held;
                    }
                    field = None;
                } else if field == Some("title") {
                    value.push_str(&format!("</{name}>"));
                }
                depth = depth.saturating_sub(1);
            }
        }
        Ok(())
    })?;
    stories.sort_by(newest_first);
    Ok(stories)
}

fn dedupe_key(story: &Story) -> Option<String> {
    let url = Url::parse(&story.url).ok()?;
    let mut pairs: Vec<(String, String)> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
    pairs.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let search = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(&pairs).finish();
    let host = url.host_str()?.trim_end_matches('.');
    let host = host.strip_prefix("www.").unwrap_or(host);
    Some(format!("{host}{}{}", url.path().trim_end_matches('/'), if search.is_empty() { String::new() } else { format!("?{search}") }))
}

fn title_key(title: &str) -> String {
    let folded: String = title.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect::<String>().to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap {
                out.push(' ');
                gap = false;
            }
            out.push(c);
        } else {
            gap = true;
        }
    }
    // A leading gap is dropped by the trim, so a space is only put between words.
    out.trim().to_owned()
}

/// A round robin over the publishers, without repeats, newest first (`balanced`).
fn balanced(mut buckets: Vec<VecDeque<Story>>, limit: usize) -> Vec<Story> {
    let (mut titles, mut urls): (HashSet<String>, HashSet<String>) = (HashSet::new(), HashSet::new());
    let mut picked: Vec<Story> = Vec::new();
    while picked.len() < limit && buckets.iter().any(|bucket| !bucket.is_empty()) {
        for bucket in &mut buckets {
            while picked.len() < limit {
                let Some(story) = bucket.pop_front() else { break };
                let key = dedupe_key(&story).unwrap_or_else(|| story.url.clone());
                let title = title_key(&story.title);
                if urls.contains(&key) || titles.contains(&title) {
                    continue;
                }
                urls.insert(key);
                if !title.is_empty() {
                    titles.insert(title);
                }
                picked.push(story);
                break;
            }
        }
    }
    picked.sort_by(newest_first);
    picked
}

/// What a feed's server answered before its body.
#[derive(Clone, Debug, Default)]
pub struct Head {
    pub status: u16,
    pub location: Option<String>,
    pub content_type: Option<String>,
    pub content_length: Option<f64>,
    /// The address the answer came from.
    pub url: Option<String>,
}

/// An answer: its head and, when worth reading, its body.
pub struct Response {
    pub head: Head,
    pub body: Vec<u8>,
}

/// Whether the body of an answer is a feed worth reading.
pub fn body_wanted(head: &Head, max_bytes: usize, domains: &[String]) -> bool {
    let type_ok = head.content_type.as_deref().is_none_or(|kind| {
        let lower = kind.to_lowercase();
        kind.is_empty() || ["xml", "rss", "atom", "text/plain"].iter().any(|word| lower.contains(word))
    });
    let url_ok = head.url.as_deref().is_none_or(|url| url.is_empty() || public_url(url, None, domains).is_some());
    head.status == 200 && url_ok && type_ok && head.content_length.is_none_or(|length| length <= max_bytes as f64)
}

/// How the host gets a feed. It never follows a redirect and sends no cookies; it reads the body only when
/// [`body_wanted`] says so and fails past `max_bytes`.
pub trait Fetch: Send + Sync {
    fn get<'a>(&'a self, url: &'a str, max_bytes: usize, domains: &'a [String]) -> Fut<'a, Result<Response>>;
}

/// The network, for a host.
pub struct Http {
    client: reqwest::Client,
}

impl Http {
    /// A client that follows no redirect.
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| Error::new(format!("The feed client did not start: {error}")))?;
        Ok(Self { client })
    }
}

impl Fetch for Http {
    fn get<'a>(&'a self, url: &'a str, max_bytes: usize, domains: &'a [String]) -> Fut<'a, Result<Response>> {
        Box::pin(async move {
            let mut response = self
                .client
                .get(url)
                .header("accept", "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9")
                .header("user-agent", "Botkins/1.0 (Public Headlines; +https://botkins.app)")
                .send()
                .await
                .map_err(|error| Error::new(format!("The feed did not answer: {error}")))?;
            let header = |name: &str| response.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
            let head = Head {
                status: response.status().as_u16(),
                location: header("location"),
                content_type: header("content-type"),
                content_length: header("content-length").and_then(|length| length.trim().parse::<f64>().ok()),
                url: Some(response.url().to_string()),
            };
            let mut body = Vec::new();
            if body_wanted(&head, max_bytes, domains) {
                while let Some(chunk) = response.chunk().await.map_err(|error| Error::new(format!("The feed broke off: {error}")))? {
                    if body.len() + chunk.len() > max_bytes {
                        refuse!("Feed exceeds byte limit.");
                    }
                    body.extend_from_slice(&chunk);
                }
            }
            Ok(Response { head, body })
        })
    }
}

/// What a request for headlines is told.
pub struct Options {
    pub now: i64,
    pub limit: i64,
    pub timeout: Duration,
    pub max_bytes: usize,
    pub feeds: Vec<PublicFeed>,
}

impl Default for Options {
    fn default() -> Self {
        Self { now: bk_base::now_ms(), limit: 100, timeout: Duration::from_secs(8), max_bytes: 1024 * 1024, feeds: public_feeds() }
    }
}

async fn download(feed: &PublicFeed, fetch: &dyn Fetch, max_bytes: usize) -> Result<String> {
    let mut domains: Vec<String> = Url::parse(&feed.url).ok().and_then(|url| url.host_str().map(str::to_owned)).into_iter().collect();
    domains.extend(feed.domains.iter().cloned());
    let mut url = public_url(&feed.url, None, &domains);
    for _ in 0..=3 {
        let Some(current) = url.take() else { break };
        let response = fetch.get(current.as_str(), max_bytes, &domains).await?;
        if (300..400).contains(&response.head.status) {
            url = response.head.location.as_deref().and_then(|location| public_url(location, Some(&current), &domains));
            continue;
        }
        if !body_wanted(&response.head, max_bytes, &domains) {
            refuse!("Unexpected feed response.");
        }
        return Ok(String::from_utf8_lossy(&response.body).into_owned());
    }
    refuse!("Invalid feed URL or too many redirects.")
}

/// The newest public headlines, one list balanced over the publishers. One feed that fails does not stop the others; a stop does.
pub async fn fetch_headlines(fetch: Arc<dyn Fetch>, options: Options, cancel: &CancellationToken) -> Result<Vec<Story>> {
    let limit = options.limit.clamp(i64::MIN, 200);
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let queue: Arc<parking_lot::Mutex<VecDeque<(usize, PublicFeed)>>> = Arc::new(parking_lot::Mutex::new(options.feeds.iter().cloned().enumerate().collect()));
    let buckets: Arc<parking_lot::Mutex<Vec<VecDeque<Story>>>> = Arc::new(parking_lot::Mutex::new(vec![VecDeque::new(); options.feeds.len()]));
    let mut workers = JoinSet::new();
    for _ in 0..options.feeds.len().min(8) {
        let (fetch, queue, buckets, cancel) = (fetch.clone(), queue.clone(), buckets.clone(), cancel.clone());
        let (timeout, max_bytes, now) = (options.timeout, options.max_bytes, options.now);
        workers.spawn(async move {
            loop {
                let Some((index, feed)) = queue.lock().pop_front() else { return };
                if cancel.is_cancelled() {
                    return;
                }
                let work = async { download(&feed, fetch.as_ref(), max_bytes).await.ok().and_then(|text| parse_feed(&text, &feed, now).ok()) };
                // One feed that is slow, unavailable or malformed must not suppress the other publishers.
                let stories = tokio::select! {
                    () = cancel.cancelled() => return,
                    found = tokio::time::timeout(timeout, work) => found.ok().flatten(),
                };
                if let Some(stories) = stories {
                    buckets.lock()[index] = stories.into();
                }
            }
        });
    }
    while workers.join_next().await.is_some() {}
    if cancel.is_cancelled() {
        refuse!("The headlines were stopped.");
    }
    let taken = std::mem::take(&mut *buckets.lock());
    Ok(balanced(taken, usize::try_from(limit).unwrap_or(0)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zone_with_a_letter_in_it_is_no_date() {
        assert!(date_parse("Wed, Dec 25, 2024 10:00:00 +0100").is_some());
        assert_eq!(date_parse("Wed, Dec 25, 2024 10:00:00 +1\u{e9}2"), None);
    }
}

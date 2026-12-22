//! Link previews: a page's title, description and a bounded picture for a link in an answer. Follows
//! `desktop/desktop/linkpreview.mjs`.
//!
//! Private and local-network hosts are never fetched. The address is checked when the connection is
//! made (the resolver refuses private answers), so a DNS answer that changes between checks can't reach
//! a private host.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use bk_base::{Error, Result, Value, js, json, refuse, time::now_ms};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use tokio::sync::OnceCell;
use url::Url;

use crate::pattern;

/// The most bytes of a page that are read.
pub const MAX_PAGE: usize = 512 * 1024;
/// Only the start of a page is parsed.
pub const SCAN: usize = 64 * 1024;
/// The most bytes of a picture that are kept.
pub const MAX_IMAGE: usize = 512 * 1024;
/// How long a connection may be silent.
pub const TIMEOUT: Duration = Duration::from_millis(6000);
/// How long a failure is remembered, in ms.
pub const FAILURE_TTL: i64 = 5 * 60 * 1000;
/// How long a preview is remembered, in ms.
pub const SUCCESS_TTL: i64 = 24 * 3600 * 1000;
/// The most previews remembered.
pub const MAX_ENTRIES: usize = 300;
const MAX_HOPS: usize = 4;
const USER_AGENT: &str = "Mozilla/5.0 (compatible; BotkinsPreview/1.0)";
const PAGE_ACCEPT: &str = "text/html,application/xhtml+xml,image/webp,image/png,image/jpeg,image/gif";

pattern!(META_TAG, r"(?i)<meta\s[^<>]{0,2000}>");
pattern!(META_KEY, r#"(?i)(?:property|name)\s*=\s*["']([^"'<>]{1,80})["']"#);
pattern!(META_CONTENT, r#"(?i)\bcontent\s*=\s*(?:"([^<>]{0,2000}?)"|'([^<>]{0,2000}?)')"#);
pattern!(TITLE_TAG, r"(?i)<title[^<>]{0,200}>([^<]{0,500})</title>");
pattern!(ENTITY, r"&(amp|lt|gt|quot|#39|apos|#x27);");
pattern!(LOCAL_NAME, r"(?i)^(localhost|.*\.(?:localhost|local|internal|lan|home\.arpa))\.?$");
pattern!(IMAGE_TYPE, r"^image/(png|jpeg|gif|webp)$");
pattern!(HTML_TYPE, r"(?i)^(?:text/html|application/xhtml\+xml)(?:;|$)");
pattern!(HTML_WORD, r"(?i)html");
pattern!(WWW, r"^www\.");

fn ipv4_private(p: [u8; 4]) -> bool {
    let [a, b, c, _] = p;
    a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
}

/// What `net.isIP` says: 4, 6, or 0.
pub fn is_ip(address: &str) -> u8 {
    if address.parse::<Ipv4Addr>().is_ok() {
        return 4;
    }
    let bare = address.split_once('%').filter(|(_, zone)| !zone.is_empty()).map_or(address, |(bare, _)| bare);
    if bare.parse::<Ipv6Addr>().is_ok() { 6 } else { 0 }
}

/// `isPrivateAddress`: true for loopback, private, link-local, shared, test, multicast and other
/// non-public addresses, including an IPv4 address inside an IPv6 one. Anything that isn't an address
/// counts as private.
pub fn is_private_address(address: &str) -> bool {
    match is_ip(address) {
        4 => address.parse::<Ipv4Addr>().is_ok_and(|ip| ipv4_private(ip.octets())) || address.parse::<Ipv4Addr>().is_err(),
        6 => {
            let bare = address.split('%').next().unwrap_or(address);
            let Ok(ip) = bare.parse::<Ipv6Addr>() else { return true };
            let g = ip.segments();
            let v4 = [(g[6] >> 8) as u8, (g[6] & 255) as u8, (g[7] >> 8) as u8, (g[7] & 255) as u8];
            if g[..6].iter().all(|&x| x == 0) {
                return true; // ::, ::1 and IPv4-compatible ::a.b.c.d
            }
            if g[..5].iter().all(|&x| x == 0) && g[5] == 0xffff {
                return ipv4_private(v4); // ::ffff:a.b.c.d
            }
            if g[0] == 0x64 && g[1] == 0xff9b {
                return true; // NAT64
            }
            if g[0] == 0x2002 {
                return true; // 6to4
            }
            if g[0] == 0x2001 && g[1] == 0x0db8 {
                return true; // documentation
            }
            (g[0] & 0xfe00) == 0xfc00 || (g[0] & 0xffc0) == 0xfe80 || (g[0] & 0xffc0) == 0xfec0 || (g[0] & 0xff00) == 0xff00
        }
        _ => true,
    }
}

fn decode(text: &str) -> String {
    ENTITY
        .replace_all(text, |caps: &regex::Captures<'_>| {
            match &caps[1] {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                _ => "'",
            }
            .to_owned()
        })
        .into_owned()
}

/// The host of a URL as JavaScript's `hostname` gives it (an IPv6 address keeps its brackets).
pub fn hostname(url: &Url) -> String {
    url.host_str().unwrap_or_default().to_owned()
}

/// The preview fields of a page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Parsed {
    /// The page's address.
    pub url: String,
    /// Its title.
    pub title: String,
    /// What it says about itself.
    pub description: String,
    /// The site's name.
    pub site: String,
    /// Where its picture is, when it names one.
    pub image_url: Option<String>,
}

impl Parsed {
    /// As the JavaScript gives it: `imageUrl` is left out when there is none.
    pub fn to_value(&self) -> Value {
        let mut out = json!({"url": self.url, "title": self.title, "description": self.description, "site": self.site});
        if let Some(image) = &self.image_url {
            out["imageUrl"] = json!(image);
        }
        out
    }
}

/// `parsePreview`: reads a page's preview fields. Patterns are bounded so hostile markup can't make
/// parsing slow. The address must be a valid one.
pub fn parse_preview(page: &str, url: &str) -> Result<Parsed> {
    let base = Url::parse(url).map_err(|_| Error::new("Invalid URL"))?;
    let html = js::head(page, SCAN);
    let mut tags: Vec<(String, String)> = Vec::new();
    for tag in META_TAG.find_iter(html) {
        let key = META_KEY.captures(tag.as_str()).and_then(|caps| caps.get(1)).map(|key| key.as_str().to_lowercase());
        let content = META_CONTENT.captures(tag.as_str()).and_then(|caps| caps.get(1).or_else(|| caps.get(2))).map(|content| content.as_str());
        if let (Some(key), Some(content)) = (key, content)
            && !js::trim(content).is_empty()
            && !tags.iter().any(|(known, _)| *known == key)
        {
            tags.push((key, decode(js::trim(content))));
        }
    }
    let first = |keys: &[&str]| {
        keys.iter().filter_map(|key| tags.iter().find(|(known, _)| known == key).map(|(_, value)| value.clone())).find(|value| !value.is_empty())
    };
    let title = first(&["og:title", "twitter:title"])
        .unwrap_or_else(|| decode(TITLE_TAG.captures(html).and_then(|caps| caps.get(1)).map_or("", |m| js::trim(m.as_str()))));
    let image = first(&["og:image", "og:image:url", "twitter:image"]);
    let image_url = image.and_then(|image| base.join(&image).ok()).map(|joined| joined.to_string());
    let site = first(&["og:site_name"]).unwrap_or_else(|| WWW.replace(&hostname(&base), "").into_owned());
    Ok(Parsed {
        url: url.to_owned(),
        title: js::head(&title, 200).to_owned(),
        description: js::head(&first(&["og:description", "twitter:description", "description"]).unwrap_or_default(), 400).to_owned(),
        site: js::head(&site, 80).to_owned(),
        image_url,
    })
}

/// What a fetch answered.
#[derive(Clone, Debug, Default)]
pub struct Response {
    /// The HTTP status.
    pub status: u16,
    /// Where a redirect points.
    pub location: Option<String>,
    /// The `content-type` header.
    pub content_type: String,
    /// The body, at most the size asked for.
    pub bytes: Vec<u8>,
}

/// Looks a name up.
pub type Lookup = Arc<dyn Fn(String) -> BoxFuture<Result<Vec<IpAddr>>> + Send + Sync>;

/// The lookup of the system.
pub fn system_lookup() -> Lookup {
    Arc::new(|host| {
        Box::pin(async move {
            let found = tokio::net::lookup_host((host.as_str(), 0)).await.map_err(|error| Error::new(error.to_string()))?;
            Ok(found.map(|addr| addr.ip()).collect())
        })
    })
}

type Boxed = Box<dyn std::error::Error + Send + Sync>;

/// A resolver that refuses private answers; used when the connection is made.
struct PublicOnly {
    lookup: Lookup,
    allow_private: bool,
}

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        let (lookup, allow_private) = (self.lookup.clone(), self.allow_private);
        Box::pin(async move {
            let found = lookup(name.as_str().to_owned()).await.map_err(|error| Box::new(std::io::Error::other(error.to_string())) as Boxed)?;
            if found.is_empty() || (!allow_private && found.iter().any(|ip| is_private_address(&ip.to_string()))) {
                return Err(Box::new(std::io::Error::other("Private and local addresses don't get previews.")) as Boxed);
            }
            let addrs: Addrs = Box::new(found.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect::<Vec<_>>().into_iter());
            Ok(addrs)
        })
    }
}

/// Fetches one address: no redirect followed, a size cap, a timeout.
pub trait Fetch: Send + Sync {
    /// GET `url` asking for `accept`, reading at most `max` bytes.
    fn get(&self, url: &Url, accept: &str, max: usize) -> BoxFuture<Result<Response>>;
}

/// The real thing: the connection only reaches public addresses.
pub struct HttpFetch {
    client: reqwest::Client,
}

impl HttpFetch {
    /// Fetches with the system's lookup.
    pub fn new() -> Self {
        Self::build(system_lookup(), false)
    }

    /// Fetches with another lookup, for tests; `allow_private` lets a local listener answer.
    pub fn with_lookup(lookup: Lookup, allow_private: bool) -> Self {
        Self::build(lookup, allow_private)
    }

    fn build(lookup: Lookup, allow_private: bool) -> Self {
        let client = reqwest::Client::builder()
            .dns_resolver(Arc::new(PublicOnly { lookup, allow_private }))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(TIMEOUT)
            .read_timeout(TIMEOUT)
            .no_proxy()
            .build()
            .unwrap_or_default();
        Self { client }
    }
}

impl Default for HttpFetch {
    fn default() -> Self {
        Self::new()
    }
}

impl Fetch for HttpFetch {
    fn get(&self, url: &Url, accept: &str, max: usize) -> BoxFuture<Result<Response>> {
        let (client, url, accept) = (self.client.clone(), url.clone(), accept.to_owned());
        Box::pin(async move {
            let mut response = client
                .get(url)
                .header("accept", accept)
                .header("user-agent", USER_AGENT)
                .header("accept-encoding", "identity")
                .send()
                .await
                .map_err(|error| Error::new(error.to_string()))?;
            let status = response.status().as_u16();
            let header = |name: &str| response.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
            let content_type = header("content-type").unwrap_or_default();
            if (300..400).contains(&status) {
                return Ok(Response { status, location: header("location"), content_type, bytes: Vec::new() });
            }
            if status != 200 {
                return Ok(Response { status, location: None, content_type, bytes: Vec::new() });
            }
            let declared = header("content-length").and_then(|length| length.parse::<usize>().ok()).unwrap_or(0);
            if !HTML_WORD.is_match(&content_type) && declared > max {
                return Ok(Response { status: 413, location: None, content_type, bytes: Vec::new() });
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| Error::new(error.to_string()))? {
                bytes.extend_from_slice(&chunk);
                if bytes.len() >= max {
                    bytes.truncate(max);
                    break;
                }
            }
            Ok(Response { status: 200, location: None, content_type, bytes })
        })
    }
}

/// A picture as a `data:` address, when it is a plain raster image within the size limit. Nothing a
/// remote server selected (its address, its MIME parameters) is forwarded.
fn raster(response: &Response) -> Option<String> {
    let kind = js::trim(response.content_type.split(';').next().unwrap_or_default()).to_lowercase();
    if !IMAGE_TYPE.is_match(&kind) || response.bytes.is_empty() || response.bytes.len() >= MAX_IMAGE {
        return None;
    }
    Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(&response.bytes)))
}

struct Entry {
    value: Arc<OnceCell<Option<Value>>>,
    expires: i64,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, Entry>,
    order: VecDeque<String>,
}

impl Cache {
    /// Puts an entry in; one that was there keeps its place in the order.
    fn set(&mut self, key: &str, entry: Entry) {
        if self.entries.insert(key.to_owned(), entry).is_none() {
            self.order.push_back(key.to_owned());
        }
    }
}

/// Previews of links, remembered for a day (failures for a few minutes).
pub struct LinkPreviews {
    fetch: Arc<dyn Fetch>,
    cache: Mutex<Cache>,
}

impl Default for LinkPreviews {
    fn default() -> Self {
        Self::new(Arc::new(HttpFetch::new()))
    }
}

struct Page {
    response: Response,
    url: Url,
}

impl LinkPreviews {
    /// Previews fetched by `fetch`.
    pub fn new(fetch: Arc<dyn Fetch>) -> Self {
        Self { fetch, cache: Mutex::new(Cache::default()) }
    }

    /// `check`: the address, when a preview may be fetched for it.
    pub fn check(raw: &str) -> Result<Url> {
        let url = Url::parse(raw).map_err(|_| Error::new("Invalid URL"))?;
        if url.scheme() != "http" && url.scheme() != "https" {
            refuse!("Only web links have previews.");
        }
        if !url.username().is_empty() || url.password().is_some() {
            refuse!("Links with credentials don't get previews.");
        }
        let host = hostname(&url);
        let host = host.trim_start_matches('[').trim_end_matches(']').to_owned();
        if is_ip(&host) != 0 && is_private_address(&host) {
            refuse!("Private and local addresses don't get previews.");
        }
        if (is_ip(&host) == 0 && !host.contains('.')) || LOCAL_NAME.is_match(&host) {
            refuse!("Local names don't get previews.");
        }
        Ok(url)
    }

    async fn get(&self, raw: &str, accept: &str, max: usize) -> Result<Page> {
        let mut url = Self::check(raw)?;
        for _ in 0..MAX_HOPS {
            let response = self.fetch.get(&url, accept, max).await?;
            if (300..400).contains(&response.status)
                && let Some(location) = &response.location
            {
                let next = url.join(location).map_err(|_| Error::new("Invalid URL"))?;
                url = Self::check(next.as_str())?;
                continue;
            }
            if response.status != 200 {
                refuse!("The page answered {}.", response.status);
            }
            return Ok(Page { response, url });
        }
        refuse!("Too many redirects.")
    }

    async fn build(&self, raw: &str) -> Option<Value> {
        let page = self.get(raw, PAGE_ACCEPT, MAX_PAGE).await.ok()?;
        if let Some(direct) = raster(&page.response) {
            let site = page.url.host_str().unwrap_or_default().to_owned();
            let name = page.url.path().rsplit('/').next().filter(|name| !name.is_empty()).map_or_else(|| site.clone(), str::to_owned);
            return Some(json!({"url": page.url.as_str(), "title": name, "site": site, "image": direct, "description": ""}));
        }
        if !HTML_TYPE.is_match(&page.response.content_type) {
            return None;
        }
        let text = String::from_utf8_lossy(&page.response.bytes).into_owned();
        let parsed = parse_preview(&text, page.url.as_str()).ok()?;
        if parsed.title.is_empty() && parsed.description.is_empty() && parsed.image_url.is_none() {
            return None;
        }
        let mut preview = parsed.to_value();
        if parsed.title.is_empty() {
            preview["title"] = json!(parsed.site);
        }
        if let Some(image_url) = &parsed.image_url
            && let Some(image) = self.get(image_url, "image/*", MAX_IMAGE).await.ok().and_then(|image| raster(&image.response))
        {
            preview["image"] = json!(image);
        }
        if let Value::Object(map) = &mut preview {
            map.shift_remove("imageUrl");
        }
        Some(preview)
    }

    /// `preview`: a preview for a public web page, or none. Failures are remembered for a few minutes.
    pub async fn preview(&self, url: &Value) -> Option<Value> {
        let raw = url.as_str().filter(|raw| js::len(raw) <= 4096)?;
        let known = {
            let cache = self.cache.lock();
            cache.entries.get(raw).filter(|hit| hit.expires > now_ms()).map(|hit| hit.value.clone())
        };
        let cell = match known {
            Some(cell) => cell,
            None => {
                let cell = Arc::new(OnceCell::new());
                let mut cache = self.cache.lock();
                cache.set(raw, Entry { value: cell.clone(), expires: now_ms() + SUCCESS_TTL });
                if cache.entries.len() > MAX_ENTRIES
                    && let Some(oldest) = cache.order.pop_front()
                {
                    cache.entries.remove(&oldest);
                }
                cell
            }
        };
        let value = cell.get_or_init(|| self.build(raw)).await.clone();
        if value.is_none() {
            let mut cache = self.cache.lock();
            if cache.entries.get(raw).is_some_and(|entry| Arc::ptr_eq(&entry.value, &cell)) {
                cache.set(raw, Entry { value: cell.clone(), expires: now_ms() + FAILURE_TTL });
            }
        }
        value
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// Answers every request with `reply` and counts them.
    async fn server(reply: &'static str) -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                seen.fetch_add(1, Ordering::SeqCst);
                let mut buffer = [0u8; 2048];
                let _ = socket.read(&mut buffer).await;
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        (port, hits)
    }

    fn rebinding() -> Lookup {
        Arc::new(|_host| Box::pin(async { Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]) }))
    }

    #[tokio::test]
    async fn a_host_that_resolves_to_a_private_address_is_refused_when_the_connection_is_made() {
        let (port, hits) = server("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 29\r\n\r\n<title>Internal admin</title>").await;
        let previews = LinkPreviews::new(Arc::new(HttpFetch::with_lookup(rebinding(), false)));
        assert_eq!(previews.preview(&json!(format!("http://rebind.example.com:{port}/"))).await, None);
        assert_eq!(hits.load(Ordering::SeqCst), 0, "the private server never saw a request");
    }

    #[tokio::test]
    async fn a_real_request_reads_the_page_and_stops_at_a_redirect() {
        let (port, _) =
            server("HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: 43\r\n\r\n<title>Hello</title><meta name=description>").await;
        let fetch = HttpFetch::with_lookup(rebinding(), true);
        let url = Url::parse(&format!("http://local.example.com:{port}/")).unwrap();
        let page = fetch.get(&url, "text/html", 1024).await.unwrap();
        assert_eq!(
            (page.status, page.content_type.as_str(), String::from_utf8_lossy(&page.bytes).into_owned()),
            (200, "text/html; charset=utf-8", "<title>Hello</title><meta name=description>".to_owned())
        );
        let (port, _) = server("HTTP/1.1 302 Found\r\nlocation: http://192.168.1.1/admin\r\ncontent-length: 0\r\n\r\n").await;
        let url = Url::parse(&format!("http://local.example.com:{port}/")).unwrap();
        let moved = fetch.get(&url, "text/html", 1024).await.unwrap();
        assert_eq!((moved.status, moved.location.as_deref()), (302, Some("http://192.168.1.1/admin")));
    }

    #[tokio::test]
    async fn a_body_is_cut_at_the_limit_and_a_big_picture_is_not_read() {
        let (port, _) = server("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 20\r\n\r\n01234567890123456789").await;
        let fetch = HttpFetch::with_lookup(rebinding(), true);
        let url = Url::parse(&format!("http://local.example.com:{port}/")).unwrap();
        assert_eq!(fetch.get(&url, "*/*", 10).await.unwrap().bytes, b"0123456789");
        let (port, _) = server("HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 2000000\r\n\r\nxx").await;
        let url = Url::parse(&format!("http://local.example.com:{port}/")).unwrap();
        assert_eq!(fetch.get(&url, "*/*", 10).await.unwrap().status, 413);
    }
}

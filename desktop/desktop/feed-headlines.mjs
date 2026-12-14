// Fixed public requests only. Interests and other personal data never go to publishers.
import { isIP } from "node:net";
import { parseFragment } from "parse5";
import sax from "sax";

// Interleave topics for round-robin selection.
export const PUBLIC_FEEDS = Object.freeze(
  [
    { publisher: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml", domains: ["bbc.co.uk", "bbc.com"] },
    { publisher: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index", domains: ["arstechnica.com"] },
    { publisher: "Phys.org", url: "https://phys.org/rss-feed/", domains: ["phys.org"] },
    { publisher: "Financial Times", url: "https://www.ft.com/rss/home/international", domains: ["ft.com"] },
    { publisher: "The Guardian", url: "https://www.theguardian.com/uk/culture/rss", domains: ["theguardian.com"] },
    { publisher: "ESPN", url: "https://www.espn.com/espn/rss/news", domains: ["espn.com"] },

    { publisher: "NPR", url: "https://feeds.npr.org/1001/rss.xml", domains: ["npr.org"] },
    { publisher: "The Verge", url: "https://www.theverge.com/rss/index.xml", domains: ["theverge.com"] },
    { publisher: "STAT", url: "https://www.statnews.com/feed/", domains: ["statnews.com"] },
    { publisher: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml", domains: ["nytimes.com"] },
    { publisher: "Smithsonian Magazine", url: "https://www.smithsonianmag.com/rss/latest_articles/", domains: ["smithsonianmag.com"] },
    { publisher: "BBC Sport", url: "https://feeds.bbci.co.uk/sport/rss.xml", domains: ["bbc.co.uk", "bbc.com"] },

    { publisher: "Deutsche Welle", url: "https://rss.dw.com/xml/rss-en-top", domains: ["dw.com"] },
    { publisher: "Wired", url: "https://www.wired.com/feed/rss", domains: ["wired.com"] },
    { publisher: "NASA", url: "https://www.nasa.gov/news-release/feed/", domains: ["nasa.gov"] },
    { publisher: "The Wall Street Journal", url: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness", domains: ["wsj.com"] },
    { publisher: "Variety", url: "https://variety.com/feed/", domains: ["variety.com"] },
    { publisher: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml", domains: ["aljazeera.com"] },
  ].map((entry) => Object.freeze({ ...entry, domains: Object.freeze(entry.domains) })),
);

const trackingPrefix = /^(?:(?:utm|at|ga|mc|fb|tw|pk|piwik|mtm|hsa|vero|oly|guce|stm|icid|cmp|sp|cx)_|syn-)/i;
const tracking = new Set(`fbclid gclid gbraid wbraid dclid msclkid yclid twclid igshid igsh si spm ved ei ocid ncid
  cmpid icid itid src ref ref_src ref_url referrer source traffic_source maca mod taid smid sref s_cid guccounter
  partner partnerid rss feed campaign medium curator nd_source rb_clickid wickedid mkt_tok _hsenc _hsmi hsctatracking`.split(/\s+/));

function publicUrl(raw, domains) {
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (!host.includes(".") || isIP(host) || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return null;
  return domains.some((d) => host === d || host.endsWith(`.${d}`)) ? url : null;
}

function plainText(node) {
  if (node.nodeName === "#text") return node.value;
  if (node.tagName === "script" || node.tagName === "style") return "";
  const text = node.childNodes?.map(plainText).join("") ?? "";
  return /^(br|p|div|li|tr|td|th|h[1-6]|hr)$/.test(node.tagName) ? ` ${text} ` : text;
}

function cleanTitle(html) {
  const text = plainText(parseFragment(html))
    .replace(/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
  if (text.length <= 120) return text;
  const head = text.slice(0, 119).replace(/[\ud800-\udbff]$/, "");
  const cut = head.lastIndexOf(" ");
  return (cut > 60 ? head.slice(0, cut) : head).trimEnd() + "\u2026";
}

function storyFrom(item, feed, now) {
  const publishedAt = [item.pubdate, item.published, item["dc:date"], item.updated]
    .filter((date) => date && !/^\d+$/.test(date)).map(Date.parse).find(Number.isFinite);
  if (!(publishedAt <= now && publishedAt >= now - 72 * 3600_000)) return;
  const url = publicUrl(item.link || item.alternate, feed.domains);
  if (!url || (url.pathname === "/" && !url.search)) return;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (trackingPrefix.test(key) || tracking.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  const title = cleanTitle(item.title || "");
  if (title) return { title, url: url.href, publisher: feed.publisher, publishedAt, feedUrl: feed.url };
}

function parseFeed(xml, feed, now) {
  const parser = sax.parser(true);
  const stories = [];
  let depth = 0, entryDepth = 0, count = 0;
  let item, field, value;
  parser.ondoctype = () => { throw new Error("Feed DTDs are not allowed."); };
  parser.onopentag = ({ name, attributes }) => {
    if (++depth > 64) throw new Error("Feed nesting limit exceeded.");
    name = name.toLowerCase();
    if (!item && (name === "item" || name === "entry") && ++count <= 100) {
      item = {};
      entryDepth = depth;
    } else if (item && depth === entryDepth + 1) {
      // Only direct children: Atom source metadata and summaries aren't stories.
      field = /^(title|link|pubdate|published|dc:date|updated)$/.test(name) ? name : null;
      value = "";
      const { href, rel, type } = attributes;
      if (field === "link" && href) {
        field = null;
        if (!rel || /^alternate$/i.test(rel.trim())) {
          if (/html/i.test(type)) item.link ||= href;
          else item.alternate ||= href;
        }
      }
    } else if (field === "title") value += `<${name}>`;
  };
  parser.ontext = (text) => {
    if (!field || value.length >= 4096) return;
    // SAX already decoded XML entities. Only CDATA still needs HTML entity decoding.
    value += field === "title" ? text.replaceAll("&", "&amp;").replace(/[\x80-\x9f]/g, c => `&#${c.charCodeAt(0)};`) : text;
  };
  parser.oncdata = (text) => { if (field && value.length < 4096) value += text; };
  parser.onclosetag = (name) => {
    if (item && depth === entryDepth) {
      const story = storyFrom(item, feed, now);
      if (story) stories.push(story);
      item = null;
    } else if (field && depth === entryDepth + 1) {
      item[field] ||= value.slice(0, 4096).trim();
      field = null;
    } else if (field === "title") value += `</${name}>`;
    depth--;
  };
  parser.write(xml).close();
  return stories.sort(newestFirst);
}

async function download(feed, fetchImpl, signal, maxBytes) {
  const domains = [new URL(feed.url).hostname, ...feed.domains];
  let url = publicUrl(feed.url, domains);
  for (let hop = 0; url && hop <= 3; hop++) {
    signal.throwIfAborted();
    const res = await fetchImpl(url.href, {
      method: "GET", redirect: "manual", credentials: "omit", signal,
      headers: {
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9",
        "user-agent": "Botkins/1.0 (Public Headlines; +https://botkins.app)",
      },
    });
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      url = location && publicUrl(new URL(location, url), domains);
      continue;
    }
    const type = res.headers.get("content-type");
    if (res.status !== 200 || (res.url && !publicUrl(res.url, domains)) ||
        (type && !/xml|rss|atom|text\/plain/i.test(type)) || Number(res.headers.get("content-length")) > maxBytes) {
      res.body?.cancel().catch(() => {});
      throw new Error("Unexpected feed response.");
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error("Feed exceeds byte limit.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  throw new Error("Invalid feed URL or too many redirects.");
}

function newestFirst(a, b) {
  return b.publishedAt - a.publishedAt || a.publisher.localeCompare(b.publisher) || a.url.localeCompare(b.url);
}

function balanced(buckets, limit) {
  const titles = new Set(), urls = new Set(), picked = [];
  while (picked.length < limit && buckets.some(bucket => bucket.length)) {
    for (const bucket of buckets) {
      while (bucket.length && picked.length < limit) {
        const story = bucket.shift();
        const url = new URL(story.url);
        url.searchParams.sort();
        const key = url.hostname.replace(/^www\./, "").replace(/\.$/, "") + url.pathname.replace(/\/+$/, "") + url.search;
        const title = story.title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (urls.has(key) || titles.has(title)) continue;
        urls.add(key);
        if (title) titles.add(title);
        picked.push(story);
        break;
      }
    }
  }
  return picked.sort(newestFirst);
}

export async function fetchHeadlines({
  signal, fetchImpl = globalThis.fetch, feeds = PUBLIC_FEEDS, now = Date.now(),
  limit = 100, timeoutMs = 8000, maxBytes = 1024 * 1024,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");
  signal?.throwIfAborted();
  limit = Math.min(200, Math.trunc(limit));
  if (!(limit > 0) || !Array.isArray(feeds)) return [];
  const buckets = feeds.map(() => []);
  const queue = feeds.entries();
  async function worker() {
    for (const [index, feed] of queue) {
      signal?.throwIfAborted();
      if (typeof feed?.url !== "string" || typeof feed.publisher !== "string" || !Array.isArray(feed.domains)) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      // Race even a fetch implementation that ignores its signal.
      const aborted = new Promise((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
      try {
        const xml = await Promise.race([download(feed, fetchImpl, stop, maxBytes), aborted]);
        buckets[index] = parseFeed(xml, feed, now);
      } catch {
        // One unavailable or malformed feed must not suppress the other publishers.
        signal?.throwIfAborted();
      } finally {
        clearTimeout(timer);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, feeds.length) }, worker));
  signal?.throwIfAborted();
  return balanced(buckets, limit);
}

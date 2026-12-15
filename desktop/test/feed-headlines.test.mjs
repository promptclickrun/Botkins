// Offline unit tests and opt-in live smoke (BOTKINS_LIVE=1) for desktop/desktop/feed-headlines.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { fetchHeadlines, PUBLIC_FEEDS } from "../desktop/feed-headlines.mjs";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function rssDoc(items) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title>${items.join("")}</channel></rss>`;
}

function rssItem({ title, link, pubDate, description = "Ignored body excerpt." }) {
  return `<item><title>${title}</title><link>${link}</link><pubDate>${pubDate}</pubDate><description>${description}</description></item>`;
}

function atomDoc(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>${entries.join("")}</feed>`;
}

function xmlResponse(xml, headers = {}) {
  return new Response(xml, {
    status: 200,
    headers: { "content-type": "application/xml; charset=utf-8", ...headers },
  });
}

test("default catalog uses fixed HTTPS requests with no user signal and parses RSS + Atom without body/excerpt", async () => {
  assert.ok(PUBLIC_FEEDS.length >= 12, "expected a broad fixed roster of public feeds");
  const seenRequests = [];
  const freshRfc = new Date(Date.now() - 2 * HOUR).toUTCString();
  const freshIso = new Date(Date.now() - HOUR).toISOString();
  const bbcFeed = PUBLIC_FEEDS.find((f) => f.publisher === "BBC News");
  const vergeFeed = PUBLIC_FEEDS.find((f) => f.publisher === "The Verge");
  assert.ok(bbcFeed && vergeFeed);

  const fetchImpl = async (url, init) => {
    seenRequests.push({ url, init });
    if (url === bbcFeed.url) {
      return xmlResponse(
        rssDoc([
          rssItem({
            title: "World summit opens in Geneva",
            link: "https://www.bbc.co.uk/news/articles/c001?at_medium=RSS&amp;at_campaign=RSS#comments",
            pubDate: freshRfc,
            description: "Long excerpt that must not appear in output.",
          }),
        ]),
      );
    }
    if (url === vergeFeed.url) {
      return xmlResponse(
        atomDoc([
          `<entry>
            <source><title>Wrong Source Title</title><link rel="alternate" href="https://www.theverge.com/wrong"/></source>
            <title type="html">&lt;em&gt;Chip&lt;/em&gt; design reaches milestone</title>
            <link rel="enclosure" href="https://www.theverge.com/audio.mp3"/>
            <link rel="alternate" type="text/html" href="https://www.theverge.com/tech/chip-milestone?utm_source=rss"/>
            <published>${freshIso}</published>
            <summary>Summary that must be omitted.</summary>
          </entry>`,
        ]),
      );
    }
    return new Response("down", { status: 503 });
  };

  const stories = await fetchHeadlines({ fetchImpl });

  assert.equal(seenRequests.length, PUBLIC_FEEDS.length);
  for (const req of seenRequests) {
    const parsed = new URL(req.url);
    assert.equal(parsed.protocol, "https:");
    assert.equal(req.init.method, "GET");
    assert.equal(req.init.redirect, "manual");
    assert.equal(req.init.credentials, "omit");
    assert.equal("cookie" in req.init.headers, false);
    assert.equal("authorization" in req.init.headers, false);
  }

  assert.equal(stories.length, 2);
  for (const story of stories) {
    assert.deepEqual(Object.keys(story).sort(), ["feedUrl", "publishedAt", "publisher", "title", "url"]);
  }
  assert.equal(stories[0].publisher, "The Verge");
  assert.equal(stories[0].title, "Chip design reaches milestone");
  assert.equal(stories[0].url, "https://www.theverge.com/tech/chip-milestone");
  assert.equal(stories[0].feedUrl, vergeFeed.url);

  assert.equal(stories[1].publisher, "BBC News");
  assert.equal(stories[1].title, "World summit opens in Geneva");
  assert.equal(stories[1].url, "https://www.bbc.co.uk/news/articles/c001");
  assert.equal(stories[1].feedUrl, bbcFeed.url);
});

test("sanitizes titles to plain text <= 120 chars and guards entities, scripts, BiDi controls, and surrogate pairs", async () => {
  const feeds = [{ publisher: "Example News", url: "https://feeds.example.com/rss.xml", domains: ["example.com"] }];
  const pubDate = new Date(NOW - HOUR).toUTCString();
  const longWords = "Astronomers report a remarkably detailed observation of an exoplanet atmosphere with unexpected water vapor signatures across multiple wavelengths";
  const emojiTitle = "a".repeat(118) + "\u{1F680} rocket launch";

  const xml = rssDoc([
    rssItem({
      title: `<![CDATA[  <script>alert(1)</script>The <em>Market</em>&#8217;s &amp; Python &lt; 3.12<br/>Update\u202E\u0007\nNow  ]]>`,
      link: "https://www.example.com/story-1",
      pubDate,
    }),
    rssItem({
      title: `&amp;lt;b&amp;gt;NotDoubleDecoded&amp;lt;/b&amp;gt; &#146;quote&#146;`,
      link: "https://www.example.com/story-2",
      pubDate,
    }),
    rssItem({
      title: longWords,
      link: "https://www.example.com/story-3",
      pubDate,
    }),
    rssItem({
      title: emojiTitle,
      link: "https://www.example.com/story-4",
      pubDate,
    }),
    rssItem({
      title: `<script>onlyScript()</script>   `,
      link: "https://www.example.com/story-5",
      pubDate,
    }),
  ]);

  const stories = await fetchHeadlines({
    feeds,
    now: NOW,
    fetchImpl: async () => xmlResponse(xml),
  });

  const byUrl = new Map(stories.map((s) => [s.url, s.title]));
  assert.equal(stories.length, 4, "empty title after script removal must be dropped");
  assert.equal(byUrl.get("https://www.example.com/story-1"), "The Market\u2019s & Python < 3.12 Update Now");
  assert.equal(byUrl.get("https://www.example.com/story-2"), "&lt;b&gt;NotDoubleDecoded&lt;/b&gt; \u2019quote\u2019");

  const clipped = byUrl.get("https://www.example.com/story-3");
  assert.ok(clipped.length <= 120 && clipped.endsWith("\u2026"));
  assert.equal(clipped.includes("wavelengths"), false);

  const emojiClipped = byUrl.get("https://www.example.com/story-4");
  assert.ok(emojiClipped.length <= 120 && emojiClipped.endsWith("\u2026"));
  assert.equal(emojiClipped.isWellFormed(), true, "must not split a UTF-16 surrogate pair");
});

test("keeps older stories, skips future or undated items and prefers Atom published over updated", async () => {
  const feeds = [
    { publisher: "RSS Paper", url: "https://feeds.rsspaper.example/rss.xml", domains: ["rsspaper.example"] },
    { publisher: "Atom Paper", url: "https://feeds.atompaper.example/atom.xml", domains: ["atompaper.example"] },
  ];

  const rssXml = rssDoc([
    rssItem({ title: "Exact now", link: "https://rsspaper.example/now", pubDate: new Date(NOW).toUTCString() }),
    rssItem({ title: "Exact 72h edge", link: "https://rsspaper.example/edge", pubDate: new Date(NOW - 72 * HOUR).toUTCString() }),
    rssItem({ title: "Too old", link: "https://rsspaper.example/old", pubDate: new Date(NOW - 72 * HOUR - 1000).toUTCString() }),
    rssItem({ title: "Future item", link: "https://rsspaper.example/future", pubDate: new Date(NOW + 1000).toUTCString() }),
    `<item><title>Undated item</title><link>https://rsspaper.example/nodate</link></item>`,
    rssItem({ title: "Numeric garbage date", link: "https://rsspaper.example/numdate", pubDate: "2026" }),
  ]);

  const atomXml = atomDoc([
    `<entry>
      <title>Old article freshly edited</title>
      <link rel="alternate" href="https://atompaper.example/edited-old"/>
      <published>${new Date(NOW - 96 * HOUR).toISOString()}</published>
      <updated>${new Date(NOW - HOUR).toISOString()}</updated>
    </entry>`,
    `<entry>
      <title>Fresh Atom entry</title>
      <link rel="alternate" href="https://atompaper.example/fresh"/>
      <published>${new Date(NOW - 3 * HOUR).toISOString()}</published>
    </entry>`,
  ]);

  const stories = await fetchHeadlines({
    feeds,
    now: NOW,
    fetchImpl: async (url) => xmlResponse(url.includes("rsspaper") ? rssXml : atomXml),
  });

  assert.deepEqual(
    stories.map((s) => s.title),
    ["Exact now", "Fresh Atom entry", "Exact 72h edge", "Too old", "Old article freshly edited"],
  );
  assert.equal(stories[0].publishedAt, NOW);
  assert.equal(stories[2].publishedAt, NOW - 72 * HOUR);
});

test("keeps only HTTPS links on expected publisher domains and strips tracking parameters", async () => {
  const feeds = [{ publisher: "Daily Test", url: "https://feeds.dailytest.example/rss.xml", domains: ["dailytest.example"] }];
  const pubDate = new Date(NOW - HOUR).toUTCString();

  const xml = rssDoc([
    rssItem({
      title: "Valid subdomain with tracking and id",
      link: "https://science.dailytest.example/articles/1?utm_source=rss&amp;fbclid=abc&amp;mod=rsswn&amp;maca=en&amp;traffic_source=rss&amp;syn-25a6b1a6=1&amp;id=42#top",
      pubDate,
    }),
    rssItem({ title: "HTTP link rejected", link: "http://www.dailytest.example/articles/2", pubDate }),
    rssItem({ title: "Aggregator link rejected", link: "https://news.google.com/articles/3", pubDate }),
    rssItem({ title: "Lookalike suffix rejected", link: "https://evil-dailytest.example/articles/4", pubDate }),
    rssItem({ title: "Root homepage rejected", link: "https://www.dailytest.example/", pubDate }),
    rssItem({ title: "Creds in URL rejected", link: "https://user:pass@www.dailytest.example/articles/5", pubDate }),
    rssItem({ title: "Non-443 port rejected", link: "https://www.dailytest.example:8443/articles/6", pubDate }),
  ]);

  const stories = await fetchHeadlines({
    feeds,
    now: NOW,
    fetchImpl: async () => xmlResponse(xml),
  });

  assert.equal(stories.length, 1);
  assert.equal(stories[0].url, "https://science.dailytest.example/articles/1?id=42");
});

test("balances stories round-robin across sources up to limit and deduplicates by URL and normalized title", async () => {
  const feeds = [
    { publisher: "Noisy Wire", url: "https://feeds.noisy.example/rss.xml", domains: ["noisy.example"] },
    { publisher: "Science Desk", url: "https://feeds.science.example/rss.xml", domains: ["science.example"] },
    { publisher: "Arts Desk", url: "https://feeds.arts.example/rss.xml", domains: ["arts.example"] },
  ];

  const noisyItems = [];
  for (let i = 0; i < 40; i++) {
    noisyItems.push(
      rssItem({
        title: `Noisy headline number ${i}`,
        link: `https://www.noisy.example/story-${i}`,
        pubDate: new Date(NOW - (i + 1) * 60_000).toUTCString(),
      }),
    );
  }
  // Duplicate URL of story-1 with trailing slash, tracking param, and no www.
  noisyItems.push(
    rssItem({
      title: "Different text same URL",
      link: "https://noisy.example/story-1/?utm_medium=feed",
      pubDate: new Date(NOW - 500_000).toUTCString(),
    }),
  );

  const scienceItems = [
    // Exact normalized title duplicate of Noisy headline number 0.
    rssItem({
      title: "Noisy Headline Number 0!",
      link: "https://science.example/dup-wire",
      pubDate: new Date(NOW - 10_000).toUTCString(),
    }),
    ...Array.from({ length: 5 }, (_, i) =>
      rssItem({
        title: `Science discovery ${i}`,
        link: `https://science.example/disc-${i}`,
        pubDate: new Date(NOW - (i + 2) * HOUR).toUTCString(),
      }),
    ),
  ];

  const artsItems = Array.from({ length: 4 }, (_, i) =>
    rssItem({
      title: `Arts feature ${i}`,
      link: `https://arts.example/feat-${i}`,
      pubDate: new Date(NOW - (i + 1) * HOUR).toUTCString(),
    }),
  );

  const byFeed = new Map([
    [feeds[0].url, rssDoc(noisyItems)],
    [feeds[1].url, rssDoc(scienceItems)],
    [feeds[2].url, rssDoc(artsItems)],
  ]);

  const stories = await fetchHeadlines({
    feeds,
    now: NOW,
    limit: 15,
    fetchImpl: async (url) => xmlResponse(byFeed.get(url)),
  });

  assert.equal(stories.length, 15);
  const counts = Object.fromEntries(feeds.map((f) => [f.publisher, 0]));
  for (const s of stories) counts[s.publisher]++;
  assert.equal(counts["Science Desk"], 5, "all 5 unique science stories kept");
  assert.equal(counts["Arts Desk"], 4, "all 4 arts stories kept");
  assert.equal(counts["Noisy Wire"], 6, "noisy source fills only remaining quota");
  assert.equal(
    stories.some((s) => s.title === "Different text same URL"),
    false,
    "canonical URL duplicate dropped",
  );
  assert.equal(
    stories.some((s) => s.url === "https://science.example/dup-wire"),
    false,
    "cross-feed normalized title duplicate dropped",
  );
  for (let i = 1; i < stories.length; i++) {
    assert.ok(stories[i - 1].publishedAt >= stories[i].publishedAt, "result sorted newest-first");
  }
});

test("guards redirects, oversized streaming bodies, timeouts, content-type, partial outages, and caller aborts", async () => {
  const pubDate = new Date(NOW - HOUR).toUTCString();
  const validXml = (slug) => rssDoc([rssItem({ title: `Story ${slug}`, link: `https://ok.example/${slug}`, pubDate })]);

  let oversizeChunksPulled = 0;
  let oversizeCancelled = false;

  const feeds = [
    { publisher: "Valid Redirect", url: "https://feeds.ok.example/start", domains: ["ok.example"] },
    { publisher: "Too Many Redirects", url: "https://feeds.loop.example/0", domains: ["loop.example"] },
    { publisher: "HTTP Downgrade", url: "https://feeds.down.example/rss", domains: ["down.example"] },
    { publisher: "Cross-Origin Redirect", url: "https://feeds.hijack.example/rss", domains: ["hijack.example"] },
    { publisher: "SSRF Redirect", url: "https://feeds.ssrf.example/rss", domains: ["ssrf.example"] },
    { publisher: "Oversized Stream", url: "https://feeds.huge.example/rss", domains: ["huge.example"] },
    { publisher: "HTML Error Page", url: "https://feeds.html.example/rss", domains: ["html.example"] },
    { publisher: "Slow Timeout", url: "https://feeds.slow.example/rss", domains: ["slow.example"] },
    { publisher: "Malformed Comment", url: "https://feeds.broken.example/rss", domains: ["broken.example"] },
  ];

  const fetchImpl = async (url) => {
    if (url === "https://feeds.ok.example/start") {
      return new Response(null, { status: 301, headers: { location: "/hop1" } });
    }
    if (url === "https://feeds.ok.example/hop1") {
      return new Response(null, { status: 302, headers: { location: "https://www.ok.example/rss.xml" } });
    }
    if (url === "https://www.ok.example/rss.xml") {
      return xmlResponse(validXml("redirected"));
    }
    if (url.startsWith("https://feeds.loop.example/")) {
      const n = Number(url.slice(url.lastIndexOf("/") + 1));
      return new Response(null, { status: 302, headers: { location: `/${n + 1}` } });
    }
    if (url === "https://feeds.down.example/rss") {
      return new Response(null, { status: 301, headers: { location: "http://feeds.down.example/rss" } });
    }
    if (url === "https://feeds.hijack.example/rss") {
      return new Response(null, { status: 302, headers: { location: "https://evil.example/rss" } });
    }
    if (url === "https://feeds.ssrf.example/rss") {
      return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/admin" } });
    }
    if (url === "https://feeds.huge.example/rss") {
      const stream = new ReadableStream({
        pull(controller) {
          oversizeChunksPulled++;
          controller.enqueue(new Uint8Array(600));
        },
        cancel() {
          oversizeCancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/xml" } });
    }
    if (url === "https://feeds.html.example/rss") {
      return new Response("<html><body>Blocked</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (url === "https://feeds.slow.example/rss") {
      // Deliberately ignores signal to verify timeout race still unblocks.
      return new Promise(() => {});
    }
    if (url === "https://feeds.broken.example/rss") {
      return xmlResponse("<!-- unclosed comment <item><title>Never</title></item>");
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const stories = await fetchHeadlines({
    feeds,
    now: NOW,
    timeoutMs: 60,
    maxBytes: 1024,
    fetchImpl,
  });

  assert.equal(stories.length, 1);
  assert.equal(stories[0].publisher, "Valid Redirect");
  assert.equal(stories[0].url, "https://ok.example/redirected");
  assert.equal(oversizeCancelled, true, "oversized stream must be cancelled early");
  assert.ok(oversizeChunksPulled <= 3, `expected early stream abort, got ${oversizeChunksPulled} chunks`);

  // Caller AbortSignal must reject rather than returning an empty partial-outage array.
  const preAborted = new AbortController();
  preAborted.abort(new Error("caller cancelled"));
  await assert.rejects(
    () => fetchHeadlines({ feeds: [feeds[0]], signal: preAborted.signal, fetchImpl }),
    /caller cancelled/,
  );

  const midFlight = new AbortController();
  setTimeout(() => midFlight.abort(new Error("mid-flight cancel")), 25);
  await assert.rejects(
    () =>
      fetchHeadlines({
        feeds: [feeds[7]],
        signal: midFlight.signal,
        timeoutMs: 5000,
        fetchImpl,
      }),
    /mid-flight cancel/,
  );
});

test("live public feed smoke (opt-in via BOTKINS_LIVE=1)", { skip: process.env.BOTKINS_LIVE !== "1", timeout: 30_000 }, async (t) => {
  const before = Date.now();
  const stories = await fetchHeadlines();
  const after = Date.now();

  assert.ok(stories.length >= 40 && stories.length <= 100, `expected 40..100 live stories, got ${stories.length}`);
  const publishers = new Set(stories.map((s) => s.publisher));
  assert.ok(publishers.size >= 10, `expected broad source diversity, got ${publishers.size} publishers`);

  const domainByFeedUrl = new Map(PUBLIC_FEEDS.map((f) => [f.url, f.domains]));
  const seenUrls = new Set();
  let oldest = Infinity;
  let newest = -Infinity;

  for (const story of stories) {
    assert.deepEqual(Object.keys(story).sort(), ["feedUrl", "publishedAt", "publisher", "title", "url"]);
    assert.ok(story.title.length > 0 && story.title.length <= 120);
    assert.equal(/<\/?[a-z][^>]*>/i.test(story.title), false);
    assert.ok(Number.isInteger(story.publishedAt));
    assert.ok(Number.isFinite(story.publishedAt) && story.publishedAt <= after);

    const parsed = new URL(story.url);
    assert.equal(parsed.protocol, "https:");
    assert.equal(parsed.hash, "");
    const domains = domainByFeedUrl.get(story.feedUrl);
    assert.ok(domains?.some((d) => parsed.hostname === d || parsed.hostname.endsWith("." + d)));
    assert.equal(seenUrls.has(story.url), false);
    seenUrls.add(story.url);

    if (story.publishedAt < oldest) oldest = story.publishedAt;
    if (story.publishedAt > newest) newest = story.publishedAt;
  }

  t.diagnostic(
    `live smoke: stories=${stories.length} publishers=${publishers.size}/${PUBLIC_FEEDS.length} oldest=${new Date(oldest).toISOString()} newest=${new Date(newest).toISOString()}`,
  );
});

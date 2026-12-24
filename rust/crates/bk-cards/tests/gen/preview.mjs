import { LinkPreviews, isPrivateAddress, parsePreview } from "../../../../../desktop/desktop/linkpreview.mjs";
import { R, expand, rec, recAsync } from "./lib.mjs";

rec("preview", "private", [
  "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "192.0.0.8", "192.0.2.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "255.255.255.255", "198.18.0.1", "198.19.255.255", "198.20.0.1",
  "::1", "::", "fd00::1", "fe80::1", "fe80::1%en0", "fec0::1", "ff02::1", "::ffff:192.168.0.1", "::ffff:c0a8:1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "2001:db9::1", "not-an-ip", "", "1.2.3", "01.2.3.4", "256.1.1.1", "1.2.3.4.5", "[::1]", "0:0:0:0:0:ffff:8.8.8.8",
  "8.8.8.8", "172.32.0.1", "172.15.255.255", "100.128.0.1", "100.63.255.255", "2606:4700::1111", "93.184.216.34", "::ffff:8.8.8.8", "::ffff:0:8.8.8.8", "2001:4860:4860::8888", "fb00::1", "fe00::1", "fe40::1", "223.255.255.255",
], (a) => isPrivateAddress(a));

const pages = [
  [`<html><head><title>Fallback</title><meta property="og:title" content="Rates &amp; Fees"><meta name="description" content="Plain description"><meta property="og:image" content="/img.png"></head></html>`, "https://www.example.com/a"],
  ["<title>Only title</title>", "https://x.org/"],
  ["<title>  spaced &lt;b&gt; &quot;q&quot; &#39;s&#39; &apos;a&apos; &#x27;h&#x27; &amp;amp; &nbsp;</title>", "https://x.org/"],
  ["<META NAME='DESCRIPTION' CONTENT='Single quoted'><meta property=\"OG:SITE_NAME\" content=\"My Site\">", "https://www.x.org/p"],
  ["<meta property=\"og:title\" content=\"First\"><meta property=\"og:title\" content=\"Second\">", "https://x.org/"],
  ["<meta property=\"og:title\" content=\"   \"><meta name=\"twitter:title\" content=\"Tw\">", "https://x.org/"],
  ["<meta property=\"og:image\" content=\"../up.png\"><meta name=\"twitter:image\" content=\"https://cdn.x/t.png\">", "https://x.org/a/b/c"],
  ["<meta property=\"og:image:url\" content=\"//cdn.example/i.png\">", "https://x.org/"],
  ["<meta property=\"og:image\" content=\"http://[bad\">", "https://x.org/"],
  ["<meta content=\"no key\"><meta name=\"description\"><meta name=\"description\" content=''>", "https://x.org/"],
  ["<meta name=description content=unquoted>", "https://x.org/"],
  ["<meta name=\"description\" content=\"it's &amp; ok\">", "https://x.org/"],
  ["<meta name='description' content='say \"hi\"'>", "https://x.org/"],
  ["<meta property=\"og:title\" content=\"" + "t".repeat(300) + "\"><meta name=\"description\" content=\"" + "d".repeat(500) + "\"><meta property=\"og:site_name\" content=\"" + "s".repeat(100) + "\">", "https://x.org/"],
  ["<title>" + "x".repeat(600) + "</title>", "https://x.org/"],
  ["<title attr=1>With attr</title><title>Second</title>", "https://x.org/"],
  ["\n<meta\nname=\"description\"\ncontent=\"multi\nline\">", "https://x.org/"],
  ["", "https://x.org/"],
  ["<p>no meta</p>", "http://[::1]:8080/path"],
  [R("<meta ", "<meta ", 20), "https://x.org/"],
  [R("", "x", 65536, "<title>late</title>"), "https://x.org/"],
  [R("", "😀", 40000, "<title>late</title>"), "https://x.org/"],
  ["<title>😀".repeat(1) + "😀".repeat(150) + "</title>", "https://x.org/"],
  ["<meta property=\"og:title\" content=\"" + "é".repeat(250) + "\">", "https://xn--e1afmkfd.example/"],
  ["<title>t</title>", "not a url"],
];
rec("preview", "parse", pages, ([html, url]) => parsePreview(html, url));

// Previews through a table of fake pages: what each link gave, and which addresses were asked for.
const table = {
  "https://example.com/start": { status: 301, location: "/article" },
  "https://example.com/article": { body: '<meta property="og:title" content="Article"><meta property="og:image" content="https://example.com/i.png">' },
  "https://example.com/i.png": { body: "\x89PNG", headers: { "content-type": "image/png" } },
  "https://example.com/sneaky": { status: 302, location: "http://192.168.1.1/admin" },
  "https://example.com/meal": { body: "meal", headers: { "content-type": "image/webp; charset=binary" } },
  "https://example.com/active": { body: "<svg/>", headers: { "content-type": "image/svg+xml" } },
  "https://example.com/large": { body: R("", "a", 600000), headers: { "content-type": "image/jpeg" } },
  "https://example.com/place": { body: `<meta property="og:title" content="Sam's"><meta property="og:image" content="http://localhost/photo">` },
  "https://example.com/notitle": { body: `<meta property="og:image" content="https://example.com/i.png">` },
  "https://example.com/blank": { body: `<p>nothing</p>` },
  "https://example.com/text": { body: `hello`, headers: { "content-type": "text/plain" } },
  "https://example.com/xhtml": { body: `<title>X</title>`, headers: { "content-type": "application/xhtml+xml; charset=utf-8" } },
  "https://example.com/loop1": { status: 302, location: "/loop2" },
  "https://example.com/loop2": { status: 302, location: "/loop3" },
  "https://example.com/loop3": { status: 302, location: "/loop4" },
  "https://example.com/loop4": { status: 302, location: "/loop5" },
  "https://example.com/loop5": { body: "<title>deep</title>" },
  "https://example.com/gone": { status: 404 },
  "https://example.com/nolocation": { status: 302 },
  "https://example.com/pic.jpg": { body: "jpegbytes", headers: { "content-type": "image/jpeg" } },
  "https://example.com/dir/": { body: "gif", headers: { "content-type": "IMAGE/GIF" } },
  "https://example.com/empty.png": { body: "", headers: { "content-type": "image/png" } },
  "https://example.com/titleimg": { body: `<meta property="og:title" content="T"><meta property="og:image" content="https://example.com/active">` },
  "https://example.com/descimg": { body: `<meta name="description" content="D only">` },
};
const urls = [
  "https://example.com/start", "https://example.com/start", "http://127.0.0.1:8080/", "http://[::1]/", "http://printer.local/", "http://localhost:3000/", "file:///etc/passwd", "https://user:pw@example.com/", "https://example.com/sneaky",
  "https://example.com/meal", "https://example.com/active", "https://example.com/large", "https://printer/photo", "https://example.com/place", "https://example.com/notitle", "https://example.com/blank", "https://example.com/text", "https://example.com/xhtml",
  "https://example.com/loop1", "https://example.com/gone", "https://example.com/nolocation", "https://example.com/pic.jpg", "https://example.com/dir/", "https://example.com/empty.png", "https://example.com/titleimg", "https://example.com/descimg", "https://nothere.example.com/x",
  "not a url", "", 5, null, R("https://", "a", 5000), "http://host.internal/", "http://a.b.lan/", "http://x.home.arpa./", "http://10.0.0.1/", "http://2130706433/", "http://0x7f.1/", "https://EXAMPLE.com/start",
];
const calls = [];
const fetchPage = async (url) => {
  calls.push(url.href);
  const page = expand(table[url.href]);
  if (!page) return { status: 404, headers: {}, bytes: Buffer.alloc(0) };
  return { status: page.status ?? 200, location: page.location, headers: page.headers ?? { "content-type": "text/html" }, bytes: Buffer.from(page.body ?? "") };
};
const previews = new LinkPreviews({ fetchPage });
const rows = [];
for (const url of urls) rows.push({ got: await previews.preview(expand(url)), calls: calls.splice(0) });
rec("preview", "urls", urls, (url) => null);
rec("preview", "session", [0], () => ({ table, rows }));

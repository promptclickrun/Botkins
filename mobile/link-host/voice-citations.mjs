// Removes Markdown citation links before text is spoken (Read aloud, Talk mode, Live voice,
// Gadget). Inline prose links such as "See [the docs](https://...)" stay; parenthetical source
// citations such as "([CableTV](https://...), [Yahoo](https://...))", "([JustWatch](https://...))",
// bracketed numeric footnotes such as "[[1]](https://...)" or "[1]", and trailing citation pills
// appended directly after sentence punctuation are dropped.
//
// Mirrored byte-for-byte between mobile/link-host/ and desktop/desktop/link/ (npm run link:sync).

// One Markdown link: inline [label](url) (allowing one level of balanced parens in url) or
// reference [label][ref]. Never matches image syntax (![alt](url)).
const INLINE_LINK = String.raw`(?<!!)\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)`;
const REF_LINK = String.raw`(?<!!)\[[^\]\n]+\]\[[^\]\n]*\]`;
const ANY_LINK = `(?:${INLINE_LINK}|${REF_LINK})`;

// A citation item inside parentheses: a Markdown link or a bare URL (optionally angle-bracketed).
const BARE_URL = String.raw`<?https?:\/\/[^\s<>()]+>?`;
const CITATION_ITEM = `(?:${ANY_LINK}|${BARE_URL})`;
const CITATION_SEP = String.raw`[ \t]*(?:[,;·•|/]|[ \t]+(?:and|&)[ \t]+)[ \t]*`;
const CITATION_LEAD = String.raw`(?:(?:via|source|sources|from|per|see)[ \t]*:?[ \t]+)?`;

// Parenthetical citation group whose entire contents are citation links/URLs, e.g.:
//   ([JustWatch](https://...))
//   ([CableTV](https://...), [Yahoo](https://...))
//   (via [JustWatch](https://...))
//   (https://example.com/a)
// Lookbehind (?<!\]) prevents matching the "(https://...)" target of an inline link "[label](url)".
const PAREN_CITATION = new RegExp(
  String.raw`(?<!\])[ \t]*\(\s*` + CITATION_LEAD + CITATION_ITEM + `(?:` + CITATION_SEP + CITATION_ITEM + `)*` + String.raw`\s*\)`,
  "gi",
);

// Bracketed citation links: [[1]](url), [[JustWatch]](url), [[1](url)], [1](url), [1, 2](url).
const DOUBLE_BRACKET_LINK = String.raw`[ \t]*\[\[[^\]\n]+\]\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)`;
const DOUBLE_BRACKET_REF = String.raw`[ \t]*\[\[[^\]\n]+\]\]\[[^\]\n]*\]`;
const BRACKETED_LINK_CITATION = new RegExp(
  String.raw`(?:` + DOUBLE_BRACKET_LINK + `|` + DOUBLE_BRACKET_REF + `|` + String.raw`[ \t]*\[\s*` + ANY_LINK + `(?:` + CITATION_SEP + ANY_LINK + `)*` + String.raw`\s*\])`,
  "gi",
);
const NUMERIC_LINK_CITATION = new RegExp(
  String.raw`[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\((?:[^()\s]|\([^()\s]*\))+\)`,
  "g",
);
const NUMERIC_REF_CITATION = /[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\[[^\]\n]*\]/g;

// Plain bracketed numeric citations like [1], [1, 2], [1-3] (not followed by ( or [ so Markdown
// links are handled above, and not at the start of a line like a list or reference definition).
const PLAIN_NUMERIC_CITATION = /(?<=\S)[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\](?![(\[:])/g;

// Unparenthesized citation link(s) appended immediately after sentence-ending punctuation
// (e.g. "...in theaters only. [JustWatch](https://...)"), followed by end-of-line or another
// citation link. Kept strict so "Done. [Open the doc](https://...) to review." stays intact.
const TRAILING_PUNCT_CITATIONS = new RegExp(
  String.raw`([.!?…]["'”’]?)(?:[ \t]+` + ANY_LINK + `)+(?=[ \t]*(?:\n|$))`,
  "g",
);

/**
 * Strips citation links from Markdown before it is read aloud or handed to a live voice model,
 * keeping inline prose links and non-citation parenthetical remarks intact.
 */
export function stripCitationLinks(markdown) {
  let text = String(markdown ?? "");
  if (!text) return text;
  // Preserve fenced code blocks untouched so code syntax like `([a](b))` is never altered.
  const fences = [];
  text = text.replace(/(^|\n)([ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$))/g, (_all, lead, block) => {
    const token = `\u0000FENCE${fences.length}\u0000`;
    fences.push(block);
    return lead + token;
  });

  text = text
    .replace(PAREN_CITATION, "")
    .replace(BRACKETED_LINK_CITATION, "")
    .replace(NUMERIC_LINK_CITATION, "")
    .replace(NUMERIC_REF_CITATION, "")
    .replace(PLAIN_NUMERIC_CITATION, "")
    .replace(TRAILING_PUNCT_CITATIONS, "$1")
    // Clean up any space left before punctuation after removing a citation, e.g. "yet ." -> "yet."
    .replace(/[ \t]+([,.;:!?])/g, "$1");

  if (fences.length) {
    text = text.replace(/\u0000FENCE(\d+)\u0000/g, (_all, index) => fences[Number(index)] ?? "");
  }
  return text;
}

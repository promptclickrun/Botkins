// Removes Markdown citation links before text is spoken in the desktop renderer.
// Mirrors mobile/link-host/voice-citations.mjs (tested equal in test/voicedesk.test.mjs) so src/
// does not add a renderer-to-host import into desktop/.

const INLINE_LINK = String.raw`(?<!!)\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)`;
const REF_LINK = String.raw`(?<!!)\[[^\]\n]+\]\[[^\]\n]*\]`;
const ANY_LINK = `(?:${INLINE_LINK}|${REF_LINK})`;

const BARE_URL = String.raw`<?https?:\/\/[^\s<>()]+>?`;
const CITATION_ITEM = `(?:${ANY_LINK}|${BARE_URL})`;
const CITATION_SEP = String.raw`[ \t]*(?:[,;·•|/]|[ \t]+(?:and|&)[ \t]+)[ \t]*`;
const CITATION_LEAD = String.raw`(?:(?:via|source|sources|from|per|see)[ \t]*:?[ \t]+)?`;

const PAREN_CITATION = new RegExp(
  String.raw`(?<!\])[ \t]*\(\s*` + CITATION_LEAD + CITATION_ITEM + `(?:` + CITATION_SEP + CITATION_ITEM + `)*` + String.raw`\s*\)`,
  "gi",
);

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
const PLAIN_NUMERIC_CITATION = /(?<=\S)[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\](?![(\[:])/g;

const TRAILING_PUNCT_CITATIONS = new RegExp(
  String.raw`([.!?…]["'”’]?)(?:[ \t]+` + ANY_LINK + `)+(?=[ \t]*(?:\n|$))`,
  "g",
);

export function stripCitationLinks(markdown: string): string {
  let text = String(markdown ?? "");
  if (!text) return text;
  const fences: string[] = [];
  text = text.replace(/(^|\n)([ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$))/g, (_all, lead: string, block: string) => {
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
    .replace(/[ \t]+([,.;:!?])/g, "$1");

  if (fences.length) {
    text = text.replace(/\u0000FENCE(\d+)\u0000/g, (_all, index: string) => fences[Number(index)] ?? "");
  }
  return text;
}

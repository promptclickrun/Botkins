// Strictly inert static snapshot HTML exporter for Spaces panels (Continuity 13, spec §9).
//
// Security invariants:
// - ZERO executable code: CSP enforces `script-src 'none'`, `navigate-to 'none'`, `connect-src 'none'`,
//   `form-action 'none'`, `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`.
// - Output document emits ZERO `<script>` tags, ZERO `window.botkins` bridge, ZERO event handlers,
//   ZERO `<meta http-equiv="refresh">`, ZERO `<a href>`, ZERO `<form>`, ZERO external network URLs.
// - Original HTML blocks are tokenized and rebuilt through a strict inert tag/attribute allowlist
//   (`sanitizeInertHtml`) so an untrusted panel cannot exfiltrate baked state or SQLite rows via
//   script execution, meta refresh, form submission, or top-level navigation when opened standalone.
// - Live panels (`frames.mjs`) are untouched; this module is used only for static snapshot export.
import { LIGHT_VARS } from "./link/frame-look.mjs";

export const STATIC_SNAPSHOT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src 'none'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "navigate-to 'none'",
].join("; ");

const STRIP_WITH_CONTENT_TAGS = new Set([
  "script",
  "noscript",
  "style",
  "title",
  "head",
  "meta",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "audio",
  "video",
  "source",
  "track",
  "form",
  "template",
  "math",
  "foreignobject",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
  "handler",
  "listener",
  "use",
  "image",
  "feimage",
]);

const ALLOWED_HTML_TAGS = new Set([
  "div", "span", "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "section", "article", "header", "footer", "main", "aside", "nav",
  "ul", "ol", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
  "figure", "figcaption", "blockquote", "pre", "code",
  "strong", "b", "em", "i", "u", "s", "small", "sub", "sup", "mark",
  "br", "hr", "details", "summary", "time", "meter", "progress", "img",
]);

const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "col"]);

const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_NUMBER_RE = /^-?\d+(?:\.\d+)?(?:%|px|em|rem)?$/;
const SAFE_VIEWBOX_RE = /^-?\d+(?:\.\d+)?(?:\s+|,)-?\d+(?:\.\d+)?(?:\s+|,)\d+(?:\.\d+)?(?:\s+|,)\d+(?:\.\d+)?$/;
const SAFE_COLOR_RE = /^(?:none|currentColor|transparent|#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s]+\)|[a-z]{3,20})$/i;
const SAFE_PATH_RE = /^[0-9eE.+\-,\sMmLlHhVvCcSsQqTtAaZz]+$/;
const SAFE_POINTS_RE = /^[0-9.+\-,\s]+$/;
const SAFE_TRANSFORM_RE = /^(?:(?:translate|scale|rotate)\(\s*-?\d+(?:\.\d+)?(?:\s*[,\s]\s*-?\d+(?:\.\d+)?){0,2}\s*\)\s*)+$/;
const SAFE_TEXT_ANCHOR_RE = /^(?:start|middle|end)$/;
const SAFE_SCOPE_RE = /^(?:col|row|colgroup|rowgroup)$/;

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeBasicEntities(text) {
  return String(text ?? "")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/gi, "&");
}

function parseAttributes(rawAttrText) {
  const attrs = [];
  const n = rawAttrText.length;
  let i = 0;
  while (i < n) {
    while (i < n && /[\s/]/.test(rawAttrText[i])) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(rawAttrText[i])) i += 1;
    const name = rawAttrText.slice(nameStart, i).toLowerCase();
    if (!name) break;
    while (i < n && /\s/.test(rawAttrText[i])) i += 1;
    let value = "";
    if (rawAttrText[i] === "=") {
      i += 1;
      while (i < n && /\s/.test(rawAttrText[i])) i += 1;
      if (rawAttrText[i] === '"' || rawAttrText[i] === "'") {
        const quote = rawAttrText[i++];
        const valStart = i;
        while (i < n && rawAttrText[i] !== quote) i += 1;
        value = rawAttrText.slice(valStart, i);
        if (i < n && rawAttrText[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < n && !/[\s>]/.test(rawAttrText[i])) i += 1;
        value = rawAttrText.slice(valStart, i);
      }
    }
    attrs.push([name, decodeBasicEntities(value).trim()]);
  }
  return attrs;
}

function sanitizeAttribute(tag, name, value) {
  if (!name || name.startsWith("on") || name.includes(":")) return null;
  if (tag === "img") {
    if (name === "src") return SAFE_DATA_IMG_RE.test(value) ? value : null;
    if (name === "alt" || name === "title") return value.slice(0, 300);
    if ((name === "width" || name === "height") && SAFE_NUMBER_RE.test(value)) return value;
    return null;
  }
  if (ALLOWED_SVG_TAGS.has(tag)) {
    if (name === "viewbox" && SAFE_VIEWBOX_RE.test(value)) return { outName: "viewBox", outVal: value };
    if (name === "d" && SAFE_PATH_RE.test(value) && value.length <= 20_000) return value;
    if (name === "points" && SAFE_POINTS_RE.test(value) && value.length <= 10_000) return value;
    if ((name === "fill" || name === "stroke") && SAFE_COLOR_RE.test(value)) return value;
    if (name === "text-anchor" && SAFE_TEXT_ANCHOR_RE.test(value)) return value;
    if (name === "transform" && SAFE_TRANSFORM_RE.test(value)) return value;
    if (
      ["x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "width", "height", "stroke-width", "opacity"].includes(name) &&
      SAFE_NUMBER_RE.test(value)
    ) {
      return value;
    }
    if (name === "aria-label" || name === "title") return value.slice(0, 200);
    return null;
  }
  // Safe structural HTML attributes only: no href, no style, no action, no target, no event handlers.
  if (name === "title" || name === "aria-label") return value.slice(0, 200);
  if (name === "role" && /^[a-z-]{2,24}$/.test(value)) return value;
  if ((name === "colspan" || name === "rowspan") && /^\d{1,3}$/.test(value)) return value;
  if (name === "scope" && SAFE_SCOPE_RE.test(value)) return value;
  if ((name === "value" || name === "min" || name === "max") && SAFE_NUMBER_RE.test(value)) return value;
  if (name === "open" && tag === "details") return "";
  return null;
}

/**
 * Rebuilds raw panel HTML into strictly inert, allowlisted markup:
 * - Strips scripts, styles, meta/link/base/head/forms/frames/links/event handlers/comments.
 * - Drops all navigation targets (`href`, `action`, `meta http-equiv="refresh"`, etc.).
 * - Keeps only inert structural HTML and pure geometric SVG elements with validated attributes.
 */
export function sanitizeInertHtml(rawHtml) {
  const input = String(rawHtml ?? "");
  const n = input.length;
  let i = 0;
  let out = "";
  const openStack = [];
  /** When inside a stripped subtree (e.g. `<script>...</script>`), tracks `{ tag, depth }`. */
  let skipTag = null;
  let skipDepth = 0;

  while (i < n) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      if (!skipTag) out += escapeHtml(decodeBasicEntities(input.slice(i)));
      break;
    }
    if (lt > i) {
      if (!skipTag) out += escapeHtml(decodeBasicEntities(input.slice(i, lt)));
      i = lt;
    }

    // HTML comment: <!-- ... -->
    if (input.startsWith("<!--", i)) {
      const end = input.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    // Doctype / CDATA / declaration: <! ... > or <? ... >
    if (input[i + 1] === "!" || input[i + 1] === "?") {
      const end = input.indexOf(">", i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }

    // Scan tag until unquoted `>`
    let j = i + 1;
    let inQuote = "";
    while (j < n) {
      const ch = input[j];
      if (inQuote) {
        if (ch === inQuote) inQuote = "";
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= n) break;

    const rawTag = input.slice(i + 1, j).trim();
    i = j + 1;
    if (!rawTag) continue;

    const isClose = rawTag.startsWith("/");
    const body = isClose ? rawTag.slice(1).trim() : rawTag;
    const selfClose = !isClose && body.endsWith("/");
    const cleanedBody = selfClose ? body.slice(0, -1).trim() : body;
    const match = /^([A-Za-z][A-Za-z0-9:-]*)([\s\S]*)$/.exec(cleanedBody);
    if (!match) continue;
    const tag = match[1].toLowerCase();
    const attrText = match[2] ?? "";

    // Track stripped subtrees (script, style, form, iframe, meta, etc.)
    if (skipTag) {
      if (tag === skipTag) {
        if (isClose) {
          skipDepth -= 1;
          if (skipDepth <= 0) {
            skipTag = null;
            skipDepth = 0;
          }
        } else if (!selfClose && !VOID_TAGS.has(tag)) {
          skipDepth += 1;
        }
      }
      continue;
    }

    if (STRIP_WITH_CONTENT_TAGS.has(tag)) {
      if (!isClose && !selfClose && !VOID_TAGS.has(tag) && !["meta", "link", "base", "embed", "source", "track"].includes(tag)) {
        skipTag = tag;
        skipDepth = 1;
      }
      continue;
    }

    const allowed = ALLOWED_HTML_TAGS.has(tag) || ALLOWED_SVG_TAGS.has(tag);
    if (!allowed) {
      // Unwrap disallowed non-dangerous tags (e.g. <a>, <button>, <html>, <body>) so visible text remains inert.
      continue;
    }

    if (isClose) {
      const idx = openStack.lastIndexOf(tag);
      if (idx !== -1) {
        while (openStack.length > idx) {
          out += `</${openStack.pop()}>`;
        }
      }
      continue;
    }

    const renderedAttrs = [];
    for (const [attrName, attrVal] of parseAttributes(attrText)) {
      const safe = sanitizeAttribute(tag, attrName, attrVal);
      if (safe === null) continue;
      if (typeof safe === "object") {
        renderedAttrs.push(`${safe.outName}="${escapeHtml(safe.outVal)}"`);
      } else if (safe === "" && attrName === "open") {
        renderedAttrs.push("open");
      } else {
        renderedAttrs.push(`${attrName}="${escapeHtml(safe)}"`);
      }
    }
    if (tag === "svg" && !renderedAttrs.some((a) => a.startsWith("xmlns="))) {
      renderedAttrs.push('xmlns="http://www.w3.org/2000/svg"');
    }

    const attrStr = renderedAttrs.length ? " " + renderedAttrs.join(" ") : "";
    if (VOID_TAGS.has(tag)) {
      // Drop <img> if its src was stripped as unsafe.
      if (tag === "img" && !renderedAttrs.some((a) => a.startsWith("src="))) continue;
      out += `<${tag}${attrStr}>`;
    } else if (selfClose && ALLOWED_SVG_TAGS.has(tag)) {
      out += `<${tag}${attrStr}></${tag}>`;
    } else {
      out += `<${tag}${attrStr}>`;
      openStack.push(tag);
    }
  }

  while (openStack.length > 0) {
    out += `</${openStack.pop()}>`;
  }
  return out.trim();
}

function slugify(title) {
  const clean = String(title ?? "panel")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || "panel";
}

function renderStaticBlock(block) {
  switch (block?.type) {
    case "markdown":
      return `<div class="snap-block snap-markdown"><pre class="snap-prose">${escapeHtml(block.text)}</pre></div>`;
    case "metric":
      return `<div class="snap-block snap-metric"><small>${escapeHtml(block.label)}</small><strong>${escapeHtml(block.value)}</strong>${block.note ? `<small>${escapeHtml(block.note)}</small>` : ""}</div>`;
    case "list":
      return `<ul class="snap-block snap-list">${(block.items ?? []).map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
    case "table":
      return `<div class="snap-block snap-table"><table><thead><tr>${(block.columns ?? []).map((col) => `<th>${escapeHtml(col)}</th>`).join("")}</tr></thead><tbody>${(block.rows ?? []).map((row) => `<tr>${(row ?? []).map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    case "bars": {
      const items = block.items ?? [];
      const max = Math.max(1, ...items.map((item) => Number(item.value) || 0));
      return `<figure class="snap-block snap-bars"><figcaption>${escapeHtml(block.label)}</figcaption>${items
        .map((item) => {
          const pct = Math.max(0, Math.min(100, ((Number(item.value) || 0) / max) * 100));
          return `<div class="snap-bar-row"><span>${escapeHtml(item.label)}</span><div class="snap-bar-track"><div class="snap-bar-fill" style="width:${pct.toFixed(1)}%"></div></div><b>${escapeHtml(String(item.value))}</b></div>`;
        })
        .join("")}</figure>`;
    }
    case "progress": {
      const max = Number(block.max) > 0 ? Number(block.max) : 1;
      const val = Math.max(0, Math.min(max, Number(block.value) || 0));
      const pct = Math.round((val / max) * 100);
      return `<div class="snap-block snap-progress"><div class="snap-progress-head"><small>${escapeHtml(block.label)}</small><b>${pct}%</b></div><div class="snap-bar-track"><div class="snap-bar-fill" style="width:${pct}%"></div></div>${block.note ? `<small>${escapeHtml(block.note)}</small>` : ""}</div>`;
    }
    case "badges":
      return `<div class="snap-block snap-badges">${(block.items ?? []).map((item) => `<span class="snap-badge tone-${escapeHtml(item.tone || "neutral")}">${escapeHtml(item.label)}</span>`).join("")}</div>`;
    case "line": {
      const labels = block.labels ?? [];
      const series = block.series ?? [];
      return `<div class="snap-block snap-table"><div class="snap-caption">${escapeHtml(block.label)}</div><table><thead><tr><th>Series</th>${labels.map((l) => `<th>${escapeHtml(l)}</th>`).join("")}</tr></thead><tbody>${series.map((s) => `<tr><th>${escapeHtml(s.name)}</th>${(s.values ?? []).map((v) => `<td>${escapeHtml(String(v))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
    default:
      return "";
  }
}

function renderKeyValueSection(heading, value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (!entries.length) return "";
    return `<section class="snap-block snap-table"><div class="snap-caption">${escapeHtml(heading)}</div><table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody>${entries
      .map(([k, v]) => {
        const display = v !== null && typeof v === "object" ? JSON.stringify(v) : v == null ? "" : String(v);
        return `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(display)}</td></tr>`;
      })
      .join("")}</tbody></table></section>`;
  }
  return `<section class="snap-block"><div class="snap-caption">${escapeHtml(heading)}</div><pre class="snap-prose">${escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2))}</pre></section>`;
}

function renderBakedTablesHtml(tables) {
  const names = Object.keys(tables ?? {});
  if (!names.length) return "";
  return names
    .map((name) => {
      const t = tables[name];
      const cols = Array.isArray(t?.columns) ? t.columns : [];
      const rows = Array.isArray(t?.rows) ? t.rows : [];
      if (!cols.length) return "";
      return `<section class="snap-block snap-table"><div class="snap-caption">${escapeHtml(name)}${t?.truncated ? " (truncated)" : ""}</div><table><thead><tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td>${escapeHtml(r?.[c] == null ? "" : String(r[c]))}</td>`).join("")}</tr>`).join("")}</tbody></table></section>`;
    })
    .filter(Boolean)
    .join("");
}

const STATIC_STYLES = `
:root{${LIGHT_VARS};--snap-bg:#ffffff;--snap-surface:#f7f7f8;--snap-line:#e4e4e7;--snap-ink:#111113;--snap-muted:#66666e}
@media(prefers-color-scheme:dark){:root{--snap-bg:#111113;--snap-surface:#1a1a1e;--snap-line:#2c2c32;--snap-ink:#f4f4f6;--snap-muted:#a1a1aa}}
:where(:root){font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:var(--snap-ink);background:var(--snap-bg)}
:where(html,body){margin:0;padding:0}
.snap-shell{max-width:860px;margin:0 auto;padding:24px 20px 40px;display:flex;flex-direction:column;gap:16px}
.snap-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1px solid var(--snap-line);padding-bottom:12px}
.snap-head h1{margin:0;font-size:20px;line-height:1.25}
.snap-meta{font-size:12px;color:var(--snap-muted)}
.snap-block{background:var(--snap-surface);border:1px solid var(--snap-line);border-radius:12px;padding:14px 16px}
.snap-metric{display:flex;flex-direction:column;gap:4px}
.snap-metric strong{font-size:28px;line-height:1.15}
.snap-metric small,.snap-caption{font-size:12px;color:var(--snap-muted);margin-bottom:6px;display:block}
.snap-prose{margin:0;white-space:pre-wrap;font:inherit;word-break:break-word}
.snap-list{margin:0;padding-left:20px}
.snap-table{overflow-x:auto}
.snap-table table{width:100%;border-collapse:collapse;font-size:13px}
.snap-table th,.snap-table td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--snap-line)}
.snap-bars{margin:0;display:flex;flex-direction:column;gap:8px}
.snap-bar-row{display:grid;grid-template-columns:120px 1fr auto;gap:10px;align-items:center}
.snap-bar-track{height:8px;border-radius:999px;background:var(--snap-line);overflow:hidden}
.snap-bar-fill{height:100%;background:var(--snap-ink);border-radius:999px}
.snap-progress-head{display:flex;justify-content:space-between;margin-bottom:6px}
.snap-badges{display:flex;flex-wrap:wrap;gap:6px}
.snap-badge{font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--snap-line)}
.botkins-snapshot-tables{display:flex;flex-direction:column;gap:12px}
`;

/**
 * Returns true if ANY HTML block in `panel.blocks` has per-panel SQLite enabled.
 * Used identically by `spaces.read`, snapshot confirmation dialogs, and `buildStaticPanelSnapshot`.
 */
export function panelHasSqliteFrames(panel, frames) {
  if (!frames) return false;
  const blocks = Array.isArray(panel?.blocks) ? panel.blocks : [];
  return blocks.some((b) => b?.type === "html" && typeof b.frame === "string" && frames.hasSqlite?.(b.frame));
}

/**
 * Build a strictly inert, self-contained static HTML snapshot of a panel with current data baked in
 * and ALL scripts, active content, navigation, forms, and live bridge/DB access stripped.
 *
 * @param {{ panel: any, frames: any, capturedAt?: number, includeSqliteTables?: boolean }} input
 * @returns {{ name: string, title: string, html: string, capturedAt: number, includesSqlite: boolean }}
 */
export function buildStaticPanelSnapshot({ panel, frames, capturedAt = Date.now(), includeSqliteTables = true }) {
  const title = String(panel?.title ?? "Panel");
  const blocks = Array.isArray(panel?.blocks) ? panel.blocks : [];
  const state = panel?.state && typeof panel.state === "object" ? panel.state : {};
  const htmlBlocks = blocks.filter((b) => b?.type === "html" && typeof b.frame === "string");
  const nonHtmlBlocks = blocks.filter((b) => b?.type !== "html");

  const dateTag = new Date(capturedAt).toISOString().slice(0, 10);
  const name = `${slugify(title)}-snapshot-${dateTag}.html`;
  const stampText = new Date(capturedAt).toISOString().replace("T", " ").slice(0, 16) + " UTC";

  const sections = [];
  for (const block of nonHtmlBlocks) {
    const rendered = renderStaticBlock(block);
    if (rendered) sections.push(rendered);
  }

  let includesSqlite = false;
  const tableSections = [];

  for (let idx = 0; idx < htmlBlocks.length; idx += 1) {
    const hb = htmlBlocks[idx];
    const rawHtml = frames.html(hb.frame);
    const rawData = frames.data(hb.frame);
    const inertMarkup = sanitizeInertHtml(rawHtml);
    if (inertMarkup) {
      sections.push(`<section class="snap-block snap-html">${inertMarkup}</section>`);
    }
    if (rawData !== null && rawData !== undefined) {
      const label = htmlBlocks.length > 1 ? `Panel data (${idx + 1})` : "Panel data";
      const dataMarkup = renderKeyValueSection(label, rawData);
      if (dataMarkup) sections.push(dataMarkup);
    }
    if (includeSqliteTables && frames.hasSqlite?.(hb.frame)) {
      const tables = frames.sqlite.readStaticTables(hb.frame);
      if (tables && Object.keys(tables).length > 0) {
        includesSqlite = true;
        const renderedTables = renderBakedTablesHtml(tables);
        if (renderedTables) tableSections.push(renderedTables);
      }
    }
  }

  const stateMarkup = renderKeyValueSection("Saved state", state);
  if (stateMarkup) sections.push(stateMarkup);

  if (tableSections.length > 0) {
    sections.push(
      `<section class="botkins-snapshot-tables" aria-label="Snapshot database tables">` +
        `<div class="snap-meta">Snapshot database tables · ${escapeHtml(stampText)}</div>` +
        tableSections.join("") +
        `</section>`,
    );
  }

  const html =
    `<!doctype html><html lang="en"><head>` +
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_SNAPSHOT_CSP}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<meta name="botkins-snapshot" content="static">` +
    `<title>${escapeHtml(title)} · Static Snapshot</title>` +
    `<style>${STATIC_STYLES}</style>` +
    `</head><body><main class="snap-shell">` +
    `<header class="snap-head"><h1>${escapeHtml(title)}</h1><span class="snap-meta">Static snapshot · ${escapeHtml(stampText)}</span></header>` +
    sections.join("") +
    `</main></body></html>`;

  return { name, title, html, capturedAt, includesSqlite };
}

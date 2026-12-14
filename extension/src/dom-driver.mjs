// Content-side DOM driver injected into pages via `chrome.scripting.executeScript`.
// Runs in the extension's isolated world without attaching `chrome.debugger`, so pages
// containing other extensions' iframes (Proton Pass, 1Password, Bitwarden, Grammarly, etc.)
// work normally.

import { destinationAllowed, isSameSite } from "./site.mjs";
import { inspectTarget } from "../../desktop/desktop/browser/execution.mjs";
import { orderProof } from "../../desktop/desktop/browser/order-proof.mjs";
import { evaluateCardFillFrameUrl, isAllowedPaymentIframeHost } from "./payment-allowlist.mjs";

export const DRIVER_VERSION = "0.7.1";

const BLOCKED_IFRAME_SCHEMES = [
  "chrome-extension:",
  "moz-extension:",
  "safari-web-extension:",
  "chrome:",
  "edge:",
  "devtools:",
  "chrome-untrusted:",
  "javascript:",
];

const INTERACTIVE_TAGS = new Set(["a", "button", "input", "textarea", "select", "summary"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "listbox",
  "option",
  "textbox",
  "searchbox",
  "spinbutton",
  "slider",
  "treeitem",
]);
const SKIP_TEXT_TAGS = new Set(["script", "style", "noscript", "template", "title"]);
const MAX_SELECT_OPTIONS = 30;

function cleanText(str, maxLen = 0) {
  const out = String(str ?? "").replace(/\s+/g, " ").trim();
  return maxLen > 0 ? out.slice(0, maxLen) : out;
}

function getWin(node, fallbackWin) {
  return node?.ownerDocument?.defaultView || fallbackWin;
}

function isBlockedIframe(iframe) {
  const rawSrc = (iframe.getAttribute("src") || "").trim().toLowerCase();
  if (!rawSrc) return false;
  for (const scheme of BLOCKED_IFRAME_SCHEMES) {
    if (rawSrc.startsWith(scheme)) return true;
  }
  return false;
}

function isBlankOrSrcdocIframe(iframe) {
  if (iframe.hasAttribute("srcdoc")) return true;
  const rawSrc = (iframe.getAttribute("src") || "").trim().toLowerCase();
  return !rawSrc || rawSrc === "about:blank" || rawSrc === "about:srcdoc";
}

function tryGetIframeDocument(iframe, allowAllSameOrigin) {
  if (isBlockedIframe(iframe)) return null;
  if (!allowAllSameOrigin && !isBlankOrSrcdocIframe(iframe)) return null;
  try {
    const doc = iframe.contentDocument;
    if (!doc || !doc.documentElement) return null;
    const href = String(doc.location?.href || "").toLowerCase();
    for (const scheme of BLOCKED_IFRAME_SCHEMES) {
      if (href.startsWith(scheme)) return null;
    }
    return doc;
  } catch {
    return null;
  }
}

function isPasswordInput(el) {
  if (!el || el.tagName?.toLowerCase() !== "input") return false;
  const t = (el.type || el.getAttribute("type") || "").toLowerCase();
  return t === "password";
}

function isFileInput(el) {
  if (!el || el.tagName?.toLowerCase() !== "input") return false;
  const t = (el.type || el.getAttribute("type") || "").toLowerCase();
  return t === "file";
}

function isContentEditableEl(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const attr = el.getAttribute?.("contenteditable");
  return attr === "" || attr === "true" || attr === "plaintext-only";
}

function isSubmitControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "button") {
    const attr = (el.getAttribute("type") || "").toLowerCase();
    return !attr || attr === "submit";
  }
  if (tag === "input") {
    const t = (el.type || el.getAttribute("type") || "").toLowerCase();
    return t === "submit" || t === "image";
  }
  return false;
}

function isInteractiveElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input") {
    const t = (el.type || el.getAttribute("type") || "text").toLowerCase();
    return t !== "hidden";
  }
  if (tag === "a") {
    return el.hasAttribute("href") || el.getAttribute("role") === "link" || el.getAttribute("role") === "button";
  }
  if (INTERACTIVE_TAGS.has(tag)) return true;
  if (isContentEditableEl(el)) return true;
  const role = (el.getAttribute("role") || "").trim().toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  if (el.hasAttribute("onclick")) return true;
  return false;
}

function isElementHiddenByStyle(el, win) {
  if (!el || el.nodeType !== 1) return true;
  if (el.hidden || el.getAttribute("aria-hidden") === "true" && !isInteractiveElement(el)) return true;
  const elWin = getWin(el, win);
  const style = elWin?.getComputedStyle?.(el);
  if (!style) return false;
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
  return false;
}

function isElementVisible(el, win) {
  if (!el || el.nodeType !== 1) return false;
  if (el.hidden) return false;
  const elWin = getWin(el, win);
  const style = elWin?.getComputedStyle?.(el);
  if (style) {
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.type || "").toLowerCase() : "";
    const allowZeroOpacity = tag === "input" && (inputType === "checkbox" || inputType === "radio" || inputType === "file");
    if (!allowZeroOpacity && Number(style.opacity) === 0) return false;
  }
  const r = el.getBoundingClientRect?.();
  if (!r) return false;
  if (isFileInput(el)) return true;
  return r.width > 0 && r.height > 0;
}

function implicitRole(el) {
  const explicit = (el.getAttribute("role") || "").trim().toLowerCase();
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === "a" && el.hasAttribute("href")) return "link";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "textarea") return "textbox";
  if (tag === "select") return el.multiple || Number(el.size) > 1 ? "listbox" : "combobox";
  if (tag === "input") {
    const t = (el.type || "text").toLowerCase();
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
    if (t === "search") return "searchbox";
    if (t === "number") return "spinbutton";
    if (t === "range") return "slider";
    if (t === "file") return "button";
    return "textbox";
  }
  if (isContentEditableEl(el)) return "textbox";
  return tag;
}

function getLabelTextExcludingControl(labelEl, controlEl) {
  const parts = [];
  const walk = (node) => {
    if (!node || node === controlEl) return;
    if (node.nodeType === 3) {
      parts.push(node.nodeValue || "");
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (SKIP_TEXT_TAGS.has(tag) || tag === "input" || tag === "select" || tag === "textarea") return;
    for (const child of node.childNodes) walk(child);
  };
  walk(labelEl);
  return cleanText(parts.join(" "), 120);
}

function computeAccessibleName(el) {
  const root = el.getRootNode?.() || el.ownerDocument;
  const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
  if (labelledBy && root?.getElementById) {
    const pieces = [];
    for (const id of labelledBy.split(/\s+/)) {
      const refEl = root.getElementById(id);
      if (refEl) {
        const t = cleanText(refEl.innerText || refEl.textContent || "");
        if (t) pieces.push(t);
      }
    }
    if (pieces.length) return cleanText(pieces.join(" "), 120);
  }

  const ariaLabel = cleanText(el.getAttribute("aria-label") || "", 120);
  if (ariaLabel) return ariaLabel;

  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    if (el.labels && el.labels.length > 0) {
      const pieces = [];
      for (const lbl of el.labels) {
        const t = getLabelTextExcludingControl(lbl, el);
        if (t) pieces.push(t);
      }
      if (pieces.length) return cleanText(pieces.join(" "), 120);
    }
    if (el.id && root?.querySelector) {
      try {
        const lbl = root.querySelector(`label[for="${CSS?.escape ? CSS.escape(el.id) : el.id.replace(/"/g, '\\"')}"]`);
        if (lbl) {
          const t = getLabelTextExcludingControl(lbl, el);
          if (t) return t;
        }
      } catch {}
    }
    const parentLabel = el.closest?.("label");
    if (parentLabel) {
      const t = getLabelTextExcludingControl(parentLabel, el);
      if (t) return t;
    }
    if (tag === "input") {
      const t = (el.type || "").toLowerCase();
      if ((t === "submit" || t === "button" || t === "reset") && el.value) {
        return cleanText(el.value, 120);
      }
      if (t === "image" && el.alt) return cleanText(el.alt, 120);
    }
    const placeholder = cleanText(el.getAttribute("placeholder") || "", 120);
    if (placeholder) return placeholder;
    const title = cleanText(el.getAttribute("title") || "", 120);
    if (title) return title;
    const nameAttr = cleanText(el.getAttribute("name") || "", 120);
    if (nameAttr) return nameAttr;
    return "";
  }

  const text = cleanText(el.innerText || el.textContent || "", 120);
  if (text) return text;

  const imgAlt = cleanText(el.querySelector?.("img[alt]")?.getAttribute("alt") || "", 120);
  if (imgAlt) return imgAlt;

  return cleanText(el.getAttribute("title") || el.getAttribute("placeholder") || "", 120);
}

function cssPathWithinRoot(el) {
  if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) return "#" + el.id;
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && parts.length < 5) {
    let part = cur.tagName.toLowerCase();
    const testId = cur.getAttribute("data-testid");
    if (testId) {
      parts.unshift(part + "[data-testid=" + JSON.stringify(testId) + "]");
      break;
    }
    const nameAttr = cur.getAttribute("name");
    if (nameAttr && ["input", "textarea", "select", "button"].includes(part)) {
      part += "[name=" + JSON.stringify(nameAttr) + "]";
    } else {
      const parent = cur.parentElement;
      if (parent) {
        const sibs = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
      }
    }
    parts.unshift(part);
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

const SENSITIVE_FIELD_KINDS = new Set(["password", "secret", "code", "card-number", "card-cvv", "id-number"]);
const SECRET_INPUT_REFUSED_ERROR = "This input holds a securely filled value. Submit the form or navigate first.";

function getSecretStore(el, fallbackWin) {
  const elWin = getWin(el, fallbackWin);
  if (!elWin) return null;
  if (!elWin.__botkinsSecretElements) {
    try {
      Object.defineProperty(elWin, "__botkinsSecretElements", {
        value: new WeakMap(),
        configurable: true,
        enumerable: false,
        writable: true,
      });
    } catch {
      elWin.__botkinsSecretElements = new WeakMap();
    }
  }
  return elWin.__botkinsSecretElements;
}

function getSecretMeta(el, fallbackWin) {
  const elWin = getWin(el, fallbackWin);
  return elWin?.__botkinsSecretElements?.get(el) || null;
}

function markSecretElement(el, meta, fallbackWin) {
  const store = getSecretStore(el, fallbackWin);
  if (store) store.set(el, meta);
}

function unmarkSecretElement(el, fallbackWin) {
  const elWin = getWin(el, fallbackWin);
  elWin?.__botkinsSecretElements?.delete(el);
}

function isSensitiveSecretMeta(meta) {
  return Boolean(meta && (SENSITIVE_FIELD_KINDS.has(meta.kind) || meta.wasPassword));
}

function isSecretRedactedElement(el, fallbackWin) {
  if (!el || el.nodeType !== 1) return false;
  if (isPasswordInput(el)) return true;
  const meta = getSecretMeta(el, fallbackWin);
  if (!isSensitiveSecretMeta(meta)) return false;
  // Once an SPA empties a non-password input, the secret is gone from that input.
  if (String(el.value ?? "").length === 0) {
    unmarkSecretElement(el, fallbackWin);
    return false;
  }
  return true;
}

function isSecretProtectedElement(el, fallbackWin) {
  if (!el || el.nodeType !== 1) return false;
  const meta = getSecretMeta(el, fallbackWin);
  if (!isSensitiveSecretMeta(meta)) return false;
  if (String(el.value ?? "").length === 0) {
    unmarkSecretElement(el, fallbackWin);
    return false;
  }
  return true;
}

function isLiveFilledElement(el, topDoc) {
  if (!el) return false;
  try {
    if (!el.isConnected) return false;
    const ownerDoc = el.ownerDocument;
    if (!ownerDoc || !ownerDoc.defaultView) return false;
    if (ownerDoc !== topDoc) {
      const frameEl = ownerDoc.defaultView.frameElement;
      if (!frameEl || !frameEl.isConnected) return false;
    }
    return String(el.value ?? "").length > 0;
  } catch {
    return false;
  }
}

function getValueState(el, fallbackWin) {
  const tag = el.tagName.toLowerCase();
  const state = {};
  const secretRedacted = isSecretRedactedElement(el, fallbackWin);

  if (tag === "input") {
    const t = (el.type || "text").toLowerCase();
    if (t === "password" || secretRedacted) {
      // Never expose password or securely filled secret/code values in snapshots.
      const filled = Boolean(el.value && el.value.length > 0);
      state.hasValue = filled;
      state.valueState = filled ? "filled" : "empty";
    } else if (t === "checkbox" || t === "radio") {
      state.checked = Boolean(el.checked);
      if (el.indeterminate) state.indeterminate = true;
    } else if (t === "file") {
      state.filesCount = el.files?.length || 0;
      if (el.accept) state.accept = String(el.accept).slice(0, 120);
    } else if (t !== "submit" && t !== "button" && t !== "reset" && t !== "image") {
      state.value = String(el.value ?? "").slice(0, 200);
    }
  } else if (tag === "textarea") {
    if (secretRedacted) {
      const filled = Boolean(el.value && el.value.length > 0);
      state.hasValue = filled;
      state.valueState = filled ? "filled" : "empty";
    } else {
      state.value = String(el.value ?? "").slice(0, 200);
    }
  } else if (tag === "select") {
    state.value = String(el.value ?? "");
    const opts = [...(el.options || [])];
    const selectedOpts = opts.filter((o) => o.selected);
    if (el.multiple) {
      state.multiple = true;
      state.selectedText = selectedOpts.map((o) => cleanText(o.text, 80));
    } else if (selectedOpts[0]) {
      state.selectedText = cleanText(selectedOpts[0].text, 80);
    }
    state.options = opts.slice(0, MAX_SELECT_OPTIONS).map((o) => ({
      value: String(o.value ?? ""),
      text: cleanText(o.text, 80),
      ...(o.selected && { selected: true }),
      ...(o.disabled && { disabled: true }),
    }));
  } else if (isContentEditableEl(el)) {
    state.value = cleanText(el.innerText || el.textContent || "", 200);
  }

  const ariaChecked = el.getAttribute("aria-checked");
  if (ariaChecked === "true" || ariaChecked === "false" || ariaChecked === "mixed") {
    if (state.checked === undefined) state.checked = ariaChecked === "true" ? true : ariaChecked === "false" ? false : "mixed";
  }
  const ariaExpanded = el.getAttribute("aria-expanded");
  if (ariaExpanded === "true" || ariaExpanded === "false") state.expanded = ariaExpanded === "true";
  const ariaSelected = el.getAttribute("aria-selected");
  if (ariaSelected === "true" || ariaSelected === "false") state.selected = ariaSelected === "true";
  const ariaPressed = el.getAttribute("aria-pressed");
  if (ariaPressed === "true" || ariaPressed === "false") state.pressed = ariaPressed === "true";

  return state;
}

function walkTree(root, visitor, opts) {
  const { allowAllSameOrigin = false, includeBlankIframes = true, offsetX = 0, offsetY = 0, inShadow = false } = opts;
  const children = root.children || [];
  for (let i = 0; i < children.length; i++) {
    const el = children[i];
    if (!el || el.nodeType !== 1) continue;
    const tag = el.tagName.toLowerCase();

    if (tag === "iframe") {
      if (allowAllSameOrigin || includeBlankIframes) {
        const subDoc = tryGetIframeDocument(el, allowAllSameOrigin);
        if (subDoc) {
          const r = el.getBoundingClientRect?.() || { left: 0, top: 0 };
          walkTree(subDoc.documentElement, visitor, {
            allowAllSameOrigin,
            includeBlankIframes,
            offsetX: offsetX + r.left,
            offsetY: offsetY + r.top,
            inShadow,
          });
        }
      }
      continue;
    }

    const cont = visitor(el, { offsetX, offsetY, inShadow });
    if (cont === false) continue;

    if (el.shadowRoot) {
      walkTree(el.shadowRoot, visitor, {
        allowAllSameOrigin,
        includeBlankIframes,
        offsetX,
        offsetY,
        inShadow: true,
      });
    }
    if (el.children && el.children.length > 0) {
      walkTree(el, visitor, {
        allowAllSameOrigin,
        includeBlankIframes,
        offsetX,
        offsetY,
        inShadow,
      });
    }
  }
}

function collectVisibleText(root, win, opts) {
  const { allowAllSameOrigin = false, includeBlankIframes = true, maxChars = 50000 } = opts;
  const chunks = [];
  let total = 0;

  const visitNode = (node) => {
    if (total >= maxChars + 512) return;
    if (!node) return;
    if (node.nodeType === 3) {
      const txt = node.nodeValue;
      if (txt && txt.trim()) {
        chunks.push(txt);
        total += txt.length;
      }
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9) return;

    if (node.nodeType === 1) {
      const tag = node.tagName.toLowerCase();
      if (SKIP_TEXT_TAGS.has(tag)) return;
      if (isSecretRedactedElement(node, win)) return;
      if (tag === "iframe") {
        if (allowAllSameOrigin || includeBlankIframes) {
          const subDoc = tryGetIframeDocument(node, allowAllSameOrigin);
          if (subDoc?.body) {
            chunks.push("\n");
            visitNode(subDoc.body);
            chunks.push("\n");
          }
        }
        return;
      }
      if (isElementHiddenByStyle(node, win)) return;
      const isBlock = /^(div|p|section|article|main|header|footer|nav|aside|li|tr|h[1-6]|br|hr|form|fieldset|table|ul|ol|dd|dt)$/i.test(tag);
      if (isBlock) chunks.push("\n");
      if (node.shadowRoot) {
        for (const child of node.shadowRoot.childNodes) visitNode(child);
      }
      for (const child of node.childNodes) visitNode(child);
      if (isBlock) chunks.push("\n");
      return;
    }

    for (const child of node.childNodes) visitNode(child);
  };

  visitNode(root);
  return chunks
    .join(" ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function querySelectorDeep(doc, selector, opts = {}) {
  if (!selector) return null;
  try {
    const direct = doc.querySelector(selector);
    if (direct) return direct;
  } catch {
    return null;
  }

  let found = null;
  walkTree(
    doc.documentElement || doc,
    (el) => {
      if (found) return false;
      if (el.shadowRoot) {
        try {
          const hit = el.shadowRoot.querySelector(selector);
          if (hit) {
            found = hit;
            return false;
          }
        } catch {}
      }
      return true;
    },
    { allowAllSameOrigin: Boolean(opts.allowAllSameOrigin), includeBlankIframes: true },
  );
  if (found) return found;

  // Also check inlined same-origin iframes (e.g. srcdoc / about:blank).
  walkTree(
    doc.documentElement || doc,
    (el) => {
      if (found) return false;
      try {
        if (el.matches?.(selector)) {
          found = el;
          return false;
        }
      } catch {}
      return true;
    },
    { allowAllSameOrigin: Boolean(opts.allowAllSameOrigin), includeBlankIframes: true },
  );
  return found;
}

function elementFromPointDeep(doc, x, y) {
  let currentDoc = doc;
  let cx = x;
  let cy = y;
  let el = currentDoc.elementFromPoint?.(cx, cy) || null;
  let depth = 0;
  while (el && depth++ < 16) {
    if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === "function") {
      const inner = el.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === el) break;
      el = inner;
      continue;
    }
    if (el.tagName?.toLowerCase() === "iframe") {
      if (isBlockedIframe(el)) return { el: null, blockedIframe: true };
      try {
        const subDoc = el.contentDocument;
        if (subDoc && typeof subDoc.elementFromPoint === "function") {
          const r = el.getBoundingClientRect();
          cx = cx - r.left;
          cy = cy - r.top;
          currentDoc = subDoc;
          const inner = currentDoc.elementFromPoint(cx, cy);
          if (!inner) break;
          el = inner;
          continue;
        }
      } catch {
        return { el, crossOriginIframe: true };
      }
      return { el, crossOriginIframe: true };
    }
    break;
  }
  return { el };
}

function getActiveElementDeep(doc) {
  let el = doc.activeElement;
  let depth = 0;
  while (el && depth++ < 16) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (el.tagName?.toLowerCase() === "iframe" && !isBlockedIframe(el)) {
      try {
        const subActive = el.contentDocument?.activeElement;
        if (subActive && subActive !== el.contentDocument.body) {
          el = subActive;
          continue;
        }
      } catch {}
    }
    break;
  }
  return el;
}

function setNativeValue(el, nextValue, fallbackWin) {
  const elWin = getWin(el, fallbackWin);
  const prevValue = el.value;
  const tag = el.tagName.toLowerCase();
  const proto =
    tag === "textarea"
      ? elWin?.HTMLTextAreaElement?.prototype
      : tag === "select"
        ? elWin?.HTMLSelectElement?.prototype
        : elWin?.HTMLInputElement?.prototype;
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
  if (desc && typeof desc.set === "function") {
    desc.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  // Reset React's internal value tracker so controlled inputs always fire onChange.
  const tracker = el._valueTracker;
  if (tracker && typeof tracker.setValue === "function") {
    tracker.setValue(prevValue);
  }
}

function makePointerEvent(elWin, type, init) {
  const Ctor = typeof elWin?.PointerEvent === "function" ? elWin.PointerEvent : elWin?.MouseEvent || Event;
  return new Ctor(type, init);
}

function makeMouseEvent(elWin, type, init) {
  const Ctor = typeof elWin?.MouseEvent === "function" ? elWin.MouseEvent : Event;
  return new Ctor(type, init);
}

function makeInputEvent(elWin, type, init) {
  const Ctor = typeof elWin?.InputEvent === "function" ? elWin.InputEvent : elWin?.Event || Event;
  return new Ctor(type, init);
}

function makeKeyboardEvent(elWin, type, init) {
  const Ctor = typeof elWin?.KeyboardEvent === "function" ? elWin.KeyboardEvent : elWin?.Event || Event;
  return new Ctor(type, init);
}

function dispatchSubmitOnForm(el) {
  const form = el.form || el.closest?.("form");
  if (!form) return false;
  if (typeof form.requestSubmit === "function") {
    try {
      if (isSubmitControl(el) && el.form === form) {
        form.requestSubmit(el);
      } else {
        form.requestSubmit();
      }
      return true;
    } catch {
      // Fall back to submit event if submitter isn't valid in form.
    }
  }
  const ev = new (getWin(form, globalThis).Event || Event)("submit", { bubbles: true, cancelable: true });
  if (form.dispatchEvent(ev) && typeof form.submit === "function") {
    form.submit();
  }
  return true;
}

function dispatchPointerClickSequence(el, win, coords, doubleClick) {
  const elWin = getWin(el, win);
  const r = el.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
  const clientX = Number.isFinite(coords?.x) ? coords.x : r.left + r.width / 2;
  const clientY = Number.isFinite(coords?.y) ? coords.y : r.top + r.height / 2;
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: elWin,
    clientX,
    clientY,
    screenX: clientX,
    screenY: clientY,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
  };

  el.dispatchEvent(makePointerEvent(elWin, "pointerover", base));
  el.dispatchEvent(makePointerEvent(elWin, "pointerenter", { ...base, bubbles: false, composed: false }));
  el.dispatchEvent(makeMouseEvent(elWin, "mouseover", base));
  el.dispatchEvent(makeMouseEvent(elWin, "mouseenter", { ...base, bubbles: false, composed: false }));
  el.dispatchEvent(makePointerEvent(elWin, "pointermove", base));
  el.dispatchEvent(makeMouseEvent(elWin, "mousemove", base));

  const passes = doubleClick ? 2 : 1;
  const submitBtn = isSubmitControl(el) && Boolean(el.form || el.closest?.("form")) && !el.disabled;

  for (let i = 1; i <= passes; i++) {
    el.dispatchEvent(makePointerEvent(elWin, "pointerdown", { ...base, button: 0, buttons: 1, detail: i }));
    el.dispatchEvent(makeMouseEvent(elWin, "mousedown", { ...base, button: 0, buttons: 1, detail: i }));
    if (i === 1 && typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
      } catch {}
    }
    el.dispatchEvent(makePointerEvent(elWin, "pointerup", { ...base, button: 0, buttons: 0, detail: i }));
    el.dispatchEvent(makeMouseEvent(elWin, "mouseup", { ...base, button: 0, buttons: 0, detail: i }));

    if (submitBtn) {
      const form = el.form || el.closest?.("form");
      let activationHandled = false;
      const markHandled = () => {
        activationHandled = true;
      };
      if (form && i === passes) {
        form.addEventListener("submit", markHandled, { capture: true, once: true });
        form.addEventListener("invalid", markHandled, { capture: true, once: true });
      }
      let notPrevented = true;
      try {
        const clickEv = makeMouseEvent(elWin, "click", { ...base, button: 0, buttons: 0, detail: i });
        notPrevented = el.dispatchEvent(clickEv);
      } finally {
        if (form && i === passes) {
          form.removeEventListener("submit", markHandled, { capture: true });
          form.removeEventListener("invalid", markHandled, { capture: true });
        }
      }
      if (notPrevented && !activationHandled && i === passes) {
        dispatchSubmitOnForm(el);
      }
    } else if (i === 1 && typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(makeMouseEvent(elWin, "click", { ...base, button: 0, buttons: 0, detail: i }));
    }
  }

  if (doubleClick) {
    el.dispatchEvent(makeMouseEvent(elWin, "dblclick", { ...base, button: 0, buttons: 0, detail: 2 }));
  }

  return { x: Math.round(clientX), y: Math.round(clientY) };
}

function selectOptionOnElement(el, opts, win) {
  const elWin = getWin(el, win);
  const options = [...(el.options || [])];
  if (!options.length) {
    return { ok: false, found: true, error: "Select element has no options." };
  }

  let match = null;
  if (typeof opts.index === "number" && Number.isInteger(opts.index) && opts.index >= 0 && opts.index < options.length) {
    match = options[opts.index];
  }
  const wantValue = opts.value != null ? String(opts.value) : null;
  const wantText = opts.label != null ? String(opts.label) : opts.text != null ? String(opts.text) : null;

  if (!match && wantValue != null) {
    match = options.find((o) => o.value === wantValue) || null;
  }
  if (!match && wantText != null) {
    const needle = cleanText(wantText).toLowerCase();
    match =
      options.find((o) => cleanText(o.text).toLowerCase() === needle) ||
      options.find((o) => cleanText(o.label || o.text).toLowerCase() === needle) ||
      options.find((o) => cleanText(o.value).toLowerCase() === needle) ||
      null;
  }
  if (!match && wantValue != null && !opts.expectedDoc) {
    const needle = cleanText(wantValue).toLowerCase();
    match =
      options.find((o) => cleanText(o.text).toLowerCase() === needle) ||
      options.find((o) => /^\d+$/.test(needle) && /^\d+$/.test(cleanText(o.value)) && Number(o.value) === Number(needle)) ||
      null;
  }
  if (!match) {
    return { ok: false, found: true, error: `Option not found in <select>: ${JSON.stringify(wantValue ?? wantText ?? opts.index)}` };
  }
  if (match.matches(":disabled")) {
    return { ok: false, found: true, error: "Option is disabled." };
  }

  if (el.multiple) {
    match.selected = true;
  } else {
    setNativeValue(el, match.value, elWin);
    match.selected = true;
  }
  el.dispatchEvent(makeInputEvent(elWin, "input", { bubbles: true, composed: true }));
  el.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));
  if (!el.isConnected || !el.contains(match) || !match.selected) return { ok: false, found: true, error: "Selection did not persist." };

  return {
    ok: true,
    found: true,
    selected: true,
    value: el.value,
    text: cleanText(match.text, 120),
  };
}

export function createDomDriver(win = globalThis) {
  const refs = new Map(); // ref -> Element (persists until next snapshot)
  const elementIds = new WeakMap();
  let nextId = 0;
  const docToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const secretEntries = new Map(); // Element -> { kind, wasPassword }
  let docHadSensitiveFill = false;

  function pruneSecretEntries() {
    const doc = win.document;
    for (const [el] of [...secretEntries.entries()]) {
      if (!isLiveFilledElement(el, doc)) {
        secretEntries.delete(el);
        unmarkSecretElement(el, win);
      }
    }
  }

  function hasActiveSecretFields() {
    pruneSecretEntries();
    if (secretEntries.size === 0) {
      docHadSensitiveFill = false;
      return false;
    }
    if (docHadSensitiveFill) {
      for (const meta of secretEntries.values()) {
        if (isSensitiveSecretMeta(meta)) {
          return true;
        }
      }
      // All sensitive (password/secret/code) inputs have been emptied or removed by the SPA.
      secretEntries.clear();
      docHadSensitiveFill = false;
      return false;
    }
    return true;
  }

  function secretStatus(opts = {}) {
    const expectedToken = typeof opts.docToken === "string" ? opts.docToken : "";
    if (expectedToken && expectedToken !== docToken) {
      return { ok: true, sameDoc: false, active: false, docToken };
    }
    const active = hasActiveSecretFields();
    return { ok: true, sameDoc: true, active, docToken };
  }

  function resolveElement({ ref, selector, text, allowAllSameOrigin = false }) {
    const doc = win.document;
    if (ref) {
      const direct = refs.get(ref);
      if (direct && direct.isConnected) return direct;
      return null;
    }
    if (selector) {
      return querySelectorDeep(doc, selector, { allowAllSameOrigin });
    }
    if (text) {
      const needle = cleanText(text).toLowerCase();
      if (!needle) return null;
      let exact = null;
      let partial = null;
      walkTree(
        doc.documentElement || doc,
        (el) => {
          if (exact) return false;
          if (!isInteractiveElement(el) && el.tagName.toLowerCase() !== "label") return true;
          if (!isElementVisible(el, win)) return true;
          const label = computeAccessibleName(el).toLowerCase();
          if (!label) return true;
          if (label === needle) {
            exact = el;
            return false;
          }
          if (!partial && label.includes(needle)) {
            partial = el;
          }
          return true;
        },
        { allowAllSameOrigin, includeBlankIframes: true },
      );
      return exact || partial;
    }
    return null;
  }

  function snapshot(opts = {}) {
    const doc = win.document;
    const maxChars = Math.min(Math.max(Number(opts.maxChars) || 12000, 1000), 50000);
    const maxElements = Math.min(Math.max(Number(opts.maxElements) || 200, 1), 400);
    const allowAllSameOrigin = Boolean(opts.traverseSameOriginIframes);
    const includeBlankIframes = opts.includeBlankIframes !== false;

    for (const prevEl of refs.values()) {
      try {
        prevEl.removeAttribute?.("data-botkins-ref");
      } catch {}
    }
    refs.clear();
    const elements = [];

    if (doc.documentElement) {
      walkTree(
        doc.documentElement,
        (el, ctx) => {
          if (elements.length >= maxElements) return false;
          if (!isInteractiveElement(el)) return true;
          if (!isElementVisible(el, win)) return true;

          if (!elementIds.has(el)) elementIds.set(el, "e" + ++nextId);
          const ref = elementIds.get(el);
          refs.set(ref, el);
          try {
            el.setAttribute("data-botkins-ref", ref);
          } catch {}

          const r = el.getBoundingClientRect();
          const box = {
            x: Math.round(r.left + ctx.offsetX),
            y: Math.round(r.top + ctx.offsetY),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
          const tag = el.tagName.toLowerCase();
          const role = implicitRole(el);
          const name = computeAccessibleName(el);
          const valueState = getValueState(el, win);

          const entry = {
            ref,
            tag,
            role,
            selector: cssPathWithinRoot(el),
            x: Math.round(box.x + box.width / 2),
            y: Math.round(box.y + box.height / 2),
            box,
          };

          if (tag === "input" && el.type) entry.type = el.type.toLowerCase();
          else if (tag === "button" && el.getAttribute("type")) entry.type = el.getAttribute("type").toLowerCase();

          if (tag === "input" || tag === "textarea" || tag === "select") {
            const rawName = (el.getAttribute("name") || "").trim();
            const rawId = (el.id || "").trim();
            const rawAc = (el.getAttribute("autocomplete") || "").trim();
            const acToken = parseAutocompleteToken(rawAc);
            if (rawName) entry.inputName = rawName.slice(0, 128);
            if (rawId) entry.id = rawId.slice(0, 128);
            if (acToken) entry.autocomplete = acToken.slice(0, 128);
            const cleanId = rawId && !rawId.startsWith("_") ? rawId : "";
            const fieldKey = rawName || cleanId || acToken || rawId || (tag === "input" && el.type ? el.type.toLowerCase() : tag);
            if (fieldKey) entry.fieldKey = fieldKey.slice(0, 128);
          }

          if (name) {
            entry.name = name;
            entry.text = name;
          } else if (tag !== "input" && tag !== "textarea" && tag !== "select") {
            const vis = cleanText(el.innerText || el.textContent || "", 120);
            if (vis) entry.text = vis;
          }

          Object.assign(entry, valueState);

          if (tag === "a" && el.href) entry.href = String(el.href).slice(0, 200);
          if ((tag === "input" || tag === "textarea") && el.placeholder) {
            entry.placeholder = cleanText(el.placeholder, 120);
          }
          if (el.disabled || el.getAttribute("aria-disabled") === "true") entry.disabled = true;
          if (el.required || el.getAttribute("aria-required") === "true") entry.required = true;
          if (el.readOnly || el.getAttribute("aria-readonly") === "true") entry.readonly = true;
          if (ctx.inShadow) entry.inShadow = true;

          elements.push(entry);
          return true;
        },
        { allowAllSameOrigin, includeBlankIframes },
      );
    }

    const textRoot = doc.body || doc.documentElement;
    const rawText = textRoot ? collectVisibleText(textRoot, win, { allowAllSameOrigin, includeBlankIframes, maxChars }) : "";

    return {
      ok: true,
      docToken,
      url: String(win.location?.href || ""),
      title: String(doc.title || ""),
      isTop: win === win.top,
      viewport: {
        width: Number(win.innerWidth || 0),
        height: Number(win.innerHeight || 0),
        scrollX: Math.round(Number(win.scrollX || 0)),
        scrollY: Math.round(Number(win.scrollY || 0)),
      },
      text: rawText.slice(0, maxChars),
      truncated: rawText.length > maxChars,
      elements,
    };
  }

  function blocked(el, action, point) {
    const state = inspectTarget(el, {}, action, point);
    if (!state.matched) return { ok: false, found: true, retry: true, error: state.error || "Target unavailable." };
  }

  function click(opts = {}) {
    const doc = win.document;
    let el = null;
    let coords = null;

    if (Number.isFinite(Number(opts.x)) && Number.isFinite(Number(opts.y)) && !opts.ref && !opts.selector && !opts.text) {
      const x = Number(opts.x);
      const y = Number(opts.y);
      const hit = elementFromPointDeep(doc, x, y);
      if (hit.blockedIframe) {
        return {
          ok: false,
          found: false,
          error: "Target coordinates land on another browser extension's iframe (e.g. a password manager overlay).",
        };
      }
      if (hit.crossOriginIframe || !hit.el) {
        return { ok: false, found: false, needsCdp: true, reason: "coordinate-target", x, y };
      }
      el = hit.el;
      coords = { x, y };
    } else {
      el = resolveElement(opts);
      if (!el) return { ok: false, found: false, error: "Element not found for click." };
    }

    const refusal = blocked(el, "click", coords);
    if (refusal) return refusal;
    if (isFileInput(el)) {
      const r = el.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
      return {
        ok: false,
        found: true,
        needsCdp: true,
        reason: "file-input",
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        error: "File inputs require trusted click or CDP file upload.",
      };
    }

    const pos = dispatchPointerClickSequence(el, win, coords, Boolean(opts.doubleClick));
    return {
      ok: true,
      found: true,
      clicked: true,
      tag: el.tagName.toLowerCase(),
      x: pos.x,
      y: pos.y,
    };
  }

  function type(opts = {}) {
    const doc = win.document;
    const strText = String(opts.text ?? "");
    const clear = Boolean(opts.clear);
    const submit = Boolean(opts.submit);

    let el = null;
    if (opts.ref || opts.selector) {
      el = resolveElement(opts);
      if (!el) return { ok: false, found: false, error: "Input element not found." };
    } else {
      el = getActiveElementDeep(doc);
      if (!el || el === doc.body || el === doc.documentElement) {
        return { ok: false, found: false, error: "No focused input element." };
      }
    }

    if (isSecretProtectedElement(el, win)) {
      return {
        ok: false,
        found: true,
        secretProtected: true,
        error: SECRET_INPUT_REFUSED_ERROR,
      };
    }
    if (isFileInput(el)) {
      return {
        ok: false,
        found: true,
        needsCdp: true,
        reason: "file-input",
        error: "File inputs cannot be filled by typing; use CDP DOM.setFileInputFiles.",
      };
    }
    const refusal = blocked(el, "type");
    if (refusal) return refusal;

    const elWin = getWin(el, win);
    if (typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
      } catch {}
    }

    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      const selRes = selectOptionOnElement(el, { value: strText, text: strText }, elWin);
      if (!selRes.ok) return selRes;
      return { ok: true, found: true, typed: true, selected: true, length: strText.length, value: selRes.value };
    }

    if (tag === "input" || tag === "textarea") {
      const existing = String(el.value ?? "");
      let nextValue;
      let caretPos = null;
      if (clear) {
        nextValue = strText;
        caretPos = strText.length;
      } else {
        let canSelect = false;
        try {
          canSelect = typeof el.selectionStart === "number" && typeof el.selectionEnd === "number";
        } catch {}
        if (canSelect) {
          const start = el.selectionStart;
          const end = el.selectionEnd;
          nextValue = existing.slice(0, start) + strText + existing.slice(end);
          caretPos = start + strText.length;
        } else {
          nextValue = existing + strText;
        }
      }

      const keyChar = strText.length > 0 ? strText[strText.length - 1] : clear ? "Backspace" : "Unidentified";
      const inputType = clear && strText.length === 0 ? "deleteContentBackward" : "insertText";

      const accepted = el.dispatchEvent(makeKeyboardEvent(elWin, "keydown", { key: keyChar, bubbles: true, cancelable: true, composed: true })) && el.dispatchEvent(
        makeInputEvent(elWin, "beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType,
          data: strText.length > 0 ? strText : null,
        }),
      );

      if (!accepted || !el.isConnected || el.readOnly || el.matches(":disabled") || el.maxLength >= 0 && nextValue.length > el.maxLength) {
        return { ok: false, found: true, error: "Input rejected by the page." };
      }
      setNativeValue(el, nextValue, elWin);
      if (caretPos != null && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(caretPos, caretPos);
        } catch {}
      }

      el.dispatchEvent(
        makeInputEvent(elWin, "input", {
          bubbles: true,
          composed: true,
          inputType,
          data: strText.length > 0 ? strText : null,
        }),
      );
      el.dispatchEvent(makeKeyboardEvent(elWin, "keyup", { key: keyChar, bubbles: true, composed: true }));
      el.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));
      if (!el.isConnected || el.value !== nextValue) return { ok: false, found: true, error: "Input did not retain the requested value." };
    } else if (isContentEditableEl(el)) {
      const inputType = clear && strText.length === 0 ? "deleteContentBackward" : "insertText";
      const accepted = el.dispatchEvent(
        makeInputEvent(elWin, "beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType,
          data: strText.length > 0 ? strText : null,
        }),
      );
      if (!accepted || !el.isConnected) return { ok: false, found: true, error: "Input rejected by the page." };
      const nextText = clear ? strText : (el.textContent || "") + strText;
      el.textContent = nextText;
      el.dispatchEvent(
        makeInputEvent(elWin, "input", {
          bubbles: true,
          composed: true,
          inputType,
          data: strText.length > 0 ? strText : null,
        }),
      );
      el.dispatchEvent(makeKeyboardEvent(elWin, "keyup", { key: strText.slice(-1) || "Unidentified", bubbles: true, composed: true }));
      el.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));
      if (!el.isConnected || el.textContent !== nextText) return { ok: false, found: true, error: "Input did not retain the requested text." };
    } else {
      return { ok: false, found: true, needsCdp: true, reason: "non-editable", error: "Element is not editable via DOM." };
    }

    if (submit) {
      const enterInit = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      const kd = makeKeyboardEvent(elWin, "keydown", enterInit);
      const notPrevented = el.dispatchEvent(kd);
      el.dispatchEvent(makeKeyboardEvent(elWin, "keypress", { ...enterInit, charCode: 13 }));
      if (notPrevented && tag !== "textarea") {
        dispatchSubmitOnForm(el);
      }
      el.dispatchEvent(makeKeyboardEvent(elWin, "keyup", enterInit));
    }

    return { ok: true, found: true, typed: true, length: strText.length };
  }

  function select(opts = {}) {
    const el = resolveElement(opts);
    if (!el) return { ok: false, found: false, error: "Select element not found." };
    if (isSecretProtectedElement(el, win)) {
      return {
        ok: false,
        found: true,
        secretProtected: true,
        error: SECRET_INPUT_REFUSED_ERROR,
      };
    }
    if (el.tagName.toLowerCase() !== "select") {
      return { ok: false, found: true, error: `Element <${el.tagName.toLowerCase()}> is not a <select>.` };
    }
    const refusal = blocked(el, "select");
    if (refusal) return refusal;
    try {
      el.focus?.({ preventScroll: true });
    } catch {}
    return selectOptionOnElement(el, opts, win);
  }

  function press(opts = {}) {
    const doc = win.document;
    const target = getActiveElementDeep(doc) || doc.body || doc.documentElement;
    if (!target) return { ok: false, needsCdp: true, error: "No target element for key press." };
    if (isSecretProtectedElement(target, win) && !["Enter", "Tab", "Escape"].includes(opts.key)) {
      return { ok: false, secretProtected: true, error: SECRET_INPUT_REFUSED_ERROR };
    }

    const elWin = getWin(target, win);
    const modifiers = Number(opts.modifiers) || 0;
    const init = {
      key: String(opts.key || "Enter"),
      code: String(opts.code || opts.key || "Enter"),
      keyCode: Number(opts.windowsVirtualKeyCode) || 0,
      which: Number(opts.windowsVirtualKeyCode) || 0,
      altKey: Boolean(modifiers & 1),
      ctrlKey: Boolean(modifiers & 2),
      metaKey: Boolean(modifiers & 4),
      shiftKey: Boolean(modifiers & 8),
      bubbles: true,
      cancelable: true,
      composed: true,
    };

    const kd = makeKeyboardEvent(elWin, "keydown", init);
    const notPrevented = target.dispatchEvent(kd);

    const printable = typeof opts.text === "string" && opts.text.length > 0 && !init.ctrlKey && !init.metaKey && !init.altKey;
    if (notPrevented && (printable || init.key === "Enter")) {
      const charCode = init.key === "Enter" ? 13 : opts.text.charCodeAt(0);
      target.dispatchEvent(makeKeyboardEvent(elWin, "keypress", { ...init, charCode }));
    }

    if (notPrevented) {
      const tag = target.tagName?.toLowerCase() || "";
      const role = (target.getAttribute?.("role") || "").toLowerCase();

      if (init.key === "Enter") {
        if (tag === "input" && !["button", "submit", "reset", "checkbox", "radio"].includes((target.type || "").toLowerCase())) {
          dispatchSubmitOnForm(target);
        } else if (tag === "button" || tag === "a" || role === "button" || role === "link") {
          if (isSubmitControl(target) && (target.form || target.closest?.("form"))) {
            dispatchSubmitOnForm(target);
          } else {
            target.click?.();
          }
        }
      } else if (init.key === " " || init.code === "Space") {
        if (
          tag === "button" ||
          role === "button" ||
          role === "checkbox" ||
          (tag === "input" && ["checkbox", "radio", "button", "submit"].includes((target.type || "").toLowerCase()))
        ) {
          target.click?.();
        }
      } else if ((init.ctrlKey || init.metaKey) && init.key.toLowerCase() === "a") {
        if ((tag === "input" || tag === "textarea") && typeof target.select === "function") {
          target.select();
        }
      } else if (init.key === "Backspace" && (tag === "input" || tag === "textarea") && !target.readOnly && !target.disabled) {
        const val = String(target.value ?? "");
        let start = val.length;
        let end = val.length;
        try {
          if (typeof target.selectionStart === "number" && typeof target.selectionEnd === "number") {
            start = target.selectionStart;
            end = target.selectionEnd;
          }
        } catch {}
        const nextVal = start !== end ? val.slice(0, start) + val.slice(end) : start > 0 ? val.slice(0, start - 1) + val.slice(end) : val;
        if (nextVal !== val) {
          setNativeValue(target, nextVal, elWin);
          target.dispatchEvent(makeInputEvent(elWin, "input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
        }
      } else if (init.key === "Tab") {
        const focusables = [];
        walkTree(
          doc.documentElement || doc,
          (el) => {
            if (!isElementVisible(el, win)) return true;
            if (el.disabled) return true;
            const t = el.tagName.toLowerCase();
            const tabIdx = el.getAttribute("tabindex");
            const isFocusable =
              ["input", "textarea", "select", "button", "summary"].includes(t) ||
              (t === "a" && el.hasAttribute("href")) ||
              isContentEditableEl(el) ||
              (tabIdx !== null && Number(tabIdx) >= 0);
            if (isFocusable && tabIdx !== "-1") focusables.push(el);
            return true;
          },
          { allowAllSameOrigin: false, includeBlankIframes: true },
        );
        if (focusables.length) {
          const curIdx = focusables.indexOf(target);
          const nextIdx = init.shiftKey
            ? curIdx <= 0
              ? focusables.length - 1
              : curIdx - 1
            : curIdx < 0 || curIdx >= focusables.length - 1
              ? 0
              : curIdx + 1;
          focusables[nextIdx]?.focus?.();
        }
      }
    }

    target.dispatchEvent(makeKeyboardEvent(elWin, "keyup", init));
    return { ok: true, pressed: String(opts.rawKey || opts.key || "") };
  }

  function scroll(opts = {}) {
    const doc = win.document;
    const dir = opts.direction || "down";
    const amount = Math.min(Math.max(Number(opts.amount) || 600, 50), 10000);
    let target = null;
    if (opts.ref || opts.selector) {
      target = resolveElement(opts);
      if (!target) return { ok: false, found: false, error: "Scroll target element not found." };
    }
    const scroller = target || doc.scrollingElement || doc.documentElement || doc.body;
    if (!scroller) return { ok: false, error: "No scrollable element available." };

    if (dir === "top") {
      scroller.scrollTop = 0;
    } else if (dir === "bottom") {
      scroller.scrollTop = scroller.scrollHeight;
    } else if (dir === "up") {
      if (typeof scroller.scrollBy === "function") scroller.scrollBy(0, -amount);
      else scroller.scrollTop = Math.max(0, (scroller.scrollTop || 0) - amount);
    } else {
      if (typeof scroller.scrollBy === "function") scroller.scrollBy(0, amount);
      else scroller.scrollTop = (scroller.scrollTop || 0) + amount;
    }

    return {
      ok: true,
      found: true,
      scrollX: Math.round(target ? scroller.scrollLeft : scroller.scrollLeft || win.scrollX || 0),
      scrollY: Math.round(target ? scroller.scrollTop : scroller.scrollTop || win.scrollY || 0),
      scrollHeight: Number(scroller.scrollHeight || 0),
    };
  }

  function checkWait(opts = {}) {
    const doc = win.document;
    const sel = opts.selector || "";
    const txt = opts.text || "";
    const allowAllSameOrigin = Boolean(opts.traverseSameOriginIframes);
    if (sel || opts.ref) {
      // querySelectorDeep treats malformed selectors as absent. Absence must not
      // make an invalid hidden-state assertion succeed.
      if (sel) {
        try { doc.querySelector(sel); } catch { return { ok: false, error: "Invalid selector." }; }
      }
      const el = resolveElement({ selector: sel, ref: opts.ref, allowAllSameOrigin });
      if (el && isSecretRedactedElement(el, win) && (opts.value != null || opts.checked != null || opts.textEquals != null || opts.selectedLabel != null)) {
        return { ok: false, protected: true };
      }
      const result = inspectTarget(el, opts);
      if (!result.matched) return { ...result, found: !!el, ok: !result.stale && !result.protected };
    }
    if (txt) {
      const textRoot = doc.body || doc.documentElement;
      const visible = textRoot ? collectVisibleText(textRoot, win, { allowAllSameOrigin, includeBlankIframes: true, maxChars: 200000 }) : "";
      if (!visible.includes(txt)) return { ok: true, matched: false };
    }
    return { ok: true, matched: true };
  }

  function probe(opts = {}) {
    if (opts.focused) {
      const doc = win.document;
      const el = getActiveElementDeep(doc);
      const found = Boolean(el && el !== doc.body && el !== doc.documentElement);
      return { ok: true, found };
    }
    const el = resolveElement(opts);
    return { ok: true, found: Boolean(el) };
  }

  function isSameOriginSecureDoc(doc, expectedOrigin, ownerDoc) {
    if (!doc) return false;
    try {
      const origin = String(doc.location?.origin || "");
      if (origin && origin === expectedOrigin) return true;
      const href = String(doc.location?.href || "").toLowerCase();
      if ((href === "about:blank" || href === "about:srcdoc") && ownerDoc) {
        return String(ownerDoc.location?.origin || "") === expectedOrigin;
      }
    } catch {}
    return false;
  }

  function walkSecureTree(root, doc, expectedOrigin, visitor, opts = {}) {
    if (!root) return;
    const traverseIframes = opts.traverseIframes !== false;
    const children = root.children || [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el || el.nodeType !== 1) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "iframe") {
        if (!traverseIframes) continue;
        if (isBlockedIframe(el)) continue;
        try {
          const subDoc = el.contentDocument;
          if (subDoc && subDoc.documentElement && isSameOriginSecureDoc(subDoc, expectedOrigin, doc)) {
            walkSecureTree(subDoc.documentElement, subDoc, expectedOrigin, visitor, opts);
          }
        } catch {}
        continue;
      }
      if (visitor(el, doc) === false) continue;
      if (el.shadowRoot) {
        walkSecureTree(el.shadowRoot, doc, expectedOrigin, visitor, opts);
      }
      if (el.children && el.children.length > 0) {
        walkSecureTree(el, doc, expectedOrigin, visitor, opts);
      }
    }
  }

  function isSecureFieldTypeCompatible(el, kind) {
    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      return ["text", "card-expiry", "card-holder", "date"].includes(kind);
    }
    if (tag !== "input" && tag !== "textarea") return false;
    const inputType = tag === "input" ? (el.type || "text").toLowerCase() : "";
    const disallowed = new Set([
      "hidden",
      "submit",
      "button",
      "reset",
      "image",
      "file",
      "checkbox",
      "radio",
      "range",
      "color",
      "datetime-local",
      "time",
      "week",
    ]);
    if (tag === "input" && disallowed.has(inputType)) return false;
    if (kind === "password") {
      return tag === "input" && inputType === "password";
    }
    if (kind === "code" || kind === "card-cvv") {
      return tag === "input" && ["text", "tel", "number", "password", "search"].includes(inputType);
    }
    if (kind === "card-number") {
      return tag === "input" && ["text", "tel", "number", "password", "search"].includes(inputType);
    }
    if (kind === "card-expiry") {
      return tag === "input" && ["text", "tel", "number", "month", "search"].includes(inputType);
    }
    if (kind === "id-number") {
      return tag === "input" && ["text", "tel", "number", "password", "search"].includes(inputType);
    }
    if (kind === "date") {
      return tag === "input" && ["date", "month", "text", "tel", "number"].includes(inputType);
    }
    if (kind === "secret") {
      return tag === "textarea" || (tag === "input" && ["password", "text", "search"].includes(inputType));
    }
    // kind === "text" or "card-holder" (default)
    return tag === "textarea" || (tag === "input" && ["text", "email", "tel", "search", "url", "number"].includes(inputType));
  }

  const isLoopbackHost = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

  // The approved origin must hold for this frame AND the top frame, over HTTPS
  // (loopback HTTP only when the host opted in with allowLocalHttp).
  function secureFrameOriginOk(expectedOrigin, allowLocalHttp) {
    try {
      const loc = win.location;
      if (!loc || String(loc.origin || "") !== expectedOrigin) return false;
      if (loc.username || loc.password) return false;
      if (loc.protocol !== "https:" && !(allowLocalHttp && loc.protocol === "http:" && isLoopbackHost(loc.hostname))) return false;
      if (win !== win.top && String(win.top.location.origin || "") !== expectedOrigin) return false;
      return true;
    } catch {
      return false;
    }
  }

  // Read attributes and form ownership through the prototypes so a page cannot clobber
  // `form.action` (e.g. with <input name="action">) to hide an off-site destination.
  const elementProto = (typeof Element !== "undefined" ? Element.prototype : null) || win?.Element?.prototype || null;
  const secureGetAttr = (el, name) => {
    if (!el) return null;
    if (elementProto && typeof elementProto.getAttribute === "function") {
      try {
        return elementProto.getAttribute.call(el, name);
      } catch {}
    }
    return typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
  };
  const secureHasAttr = (el, name) => {
    if (!el) return false;
    if (elementProto && typeof elementProto.hasAttribute === "function") {
      try {
        return Boolean(elementProto.hasAttribute.call(el, name));
      } catch {}
    }
    if (typeof el.hasAttribute === "function") return Boolean(el.hasAttribute(name));
    return secureGetAttr(el, name) !== null;
  };
  const secureTagOf = (el) => {
    if (!el) return "";
    const getter = elementProto ? Object.getOwnPropertyDescriptor(elementProto, "tagName")?.get : null;
    if (getter) {
      try {
        return String(getter.call(el) || "").toLowerCase();
      } catch {}
    }
    return String(el.tagName || "").toLowerCase();
  };

  // A workflow credential a bot attached carries `destinations` (desktop/workflow-credential-destinations.mjs):
  // for the length of one secureFill, every page it is filled on and every form target must be on that list.
  let scopedDestinations = null;
  let scopedLocalHttp = false;

  function isSameSiteSubmitDestination(rawAttr, targetDoc, expectedOrigin) {
    try {
      const trimmed = rawAttr === null || rawAttr === undefined ? "" : String(rawAttr).trim();
      const docUrl = targetDoc?.URL || "";
      // Per HTML, a missing or empty action/formaction submits to the document URL (not <base href>).
      const resolvedUrl = trimmed ? new URL(trimmed, targetDoc?.baseURI || docUrl) : new URL(docUrl);
      if (scopedDestinations && !destinationAllowed(resolvedUrl, scopedDestinations, { allowLocalHttp: scopedLocalHttp })) return false;
      return isSameSite(resolvedUrl, expectedOrigin);
    } catch {
      return false;
    }
  }

  function secureFormOf(el, targetDoc, targetWin) {
    if (!el) return null;
    if (secureHasAttr(el, "form")) {
      const formId = secureGetAttr(el, "form");
      if (!formId) return null;
      // A form= reference resolves in the control's own tree scope (its shadow root or the document).
      const scope = secureRootOf(el) || targetDoc;
      const byId = scope?.getElementById?.(formId) ?? targetDoc?.getElementById?.(formId);
      return byId && secureTagOf(byId) === "form" ? byId : null;
    }
    const tag = secureTagOf(el);
    const proto = tag === "input" ? targetWin?.HTMLInputElement?.prototype
      : tag === "button" ? targetWin?.HTMLButtonElement?.prototype
      : tag === "textarea" ? targetWin?.HTMLTextAreaElement?.prototype
      : tag === "select" ? targetWin?.HTMLSelectElement?.prototype
      : null;
    const getter = proto ? Object.getOwnPropertyDescriptor(proto, "form")?.get : null;
    if (getter) {
      const own = getter.call(el);
      if (own && secureTagOf(own) === "form") return own;
    }
    if (elementProto && typeof elementProto.closest === "function") {
      try {
        const closest = elementProto.closest.call(el, "form");
        return closest && secureTagOf(closest) === "form" ? closest : null;
      } catch {}
    }
    const closest = typeof el.closest === "function" ? el.closest("form") : null;
    return closest && secureTagOf(closest) === "form" ? closest : null;
  }

  function isSecureSubmitControl(el) {
    const tag = secureTagOf(el);
    const t = (secureGetAttr(el, "type") || "").trim().toLowerCase();
    if (tag === "button") return !t || (t !== "button" && t !== "reset");
    if (tag === "input") return t === "submit" || t === "image";
    return false;
  }

  /** The tree a node lives in: its shadow root, or its document. Read through the prototype so a page can't override it. */
  function secureRootOf(el) {
    try {
      const getRoot = win?.Node?.prototype?.getRootNode ?? (typeof Node !== "undefined" ? Node.prototype.getRootNode : null);
      if (getRoot) return getRoot.call(el);
    } catch {}
    try {
      return el?.getRootNode?.() ?? el?.ownerDocument ?? null;
    } catch {
      return el?.ownerDocument ?? null;
    }
  }

  /** Every `button` and `input` in a tree scope, including those in nested shadow roots below it. */
  function secureControlsIn(root, out = [], depth = 0) {
    if (!root || depth > 32) return out;
    let all = [];
    try {
      all = root.querySelectorAll ? root.querySelectorAll("*") : [];
    } catch {}
    for (const el of all) {
      const tag = secureTagOf(el);
      if (tag === "button" || tag === "input") out.push(el);
      if (el.shadowRoot) secureControlsIn(el.shadowRoot, out, depth + 1);
    }
    return out;
  }

  // The form's submitters (button, input type=submit and type=image), including external `form=` ones, found in the
  // form's own tree scope (a shadow root or the document) and the shadow roots below it, plus the document itself.
  function secureSubmittersOf(form, elDoc, elWin) {
    const scopes = new Set();
    const formRoot = secureRootOf(form);
    if (formRoot) scopes.add(formRoot);
    if (elDoc) scopes.add(elDoc);
    const seen = new Set();
    const out = [];
    for (const scope of scopes) {
      for (const ctrl of secureControlsIn(scope)) {
        if (seen.has(ctrl)) continue;
        seen.add(ctrl);
        if (isSecureSubmitControl(ctrl) && secureFormOf(ctrl, ctrl.ownerDocument || elDoc, elWin) === form) out.push(ctrl);
      }
    }
    return out;
  }

  /** The method a submission would use: the submitter's formmethod, else the form's method. Unknown values mean GET. */
  /** The browser's own getter for `prop` on `el`, read from this isolated world's prototype (a page can't replace it). */
  function nativeReflected(el, ctorName, prop) {
    for (const scope of [globalThis, getWin(el, win)]) {
      try {
        const getter = Object.getOwnPropertyDescriptor(scope?.[ctorName]?.prototype ?? {}, prop)?.get;
        if (getter) return { ok: true, value: getter.call(el) };
      } catch {}
    }
    return { ok: false, value: "" };
  }

  /** An enumerated method value as the HTML spec reads it: ASCII case-insensitive, with no trimming. Anything else is GET. */
  function specMethod(raw) {
    const m = String(raw ?? "").replace(/[A-Z]/g, (c) => c.toLowerCase());
    return m === "post" ? "post" : m === "dialog" ? "dialog" : "get";
  }

  /**
   * The method a native submission would use: the submitter's formmethod when it has that attribute, else the
   * form's method. Read through the browser's reflecting getters (`formMethod`, `method`), so a padded or odd
   * value (" post ", "POST\t") counts as the browser counts it, as GET. Only if no getter is reachable is the
   * attribute matched by the spec's rule.
   */
  function secureMethodOf(form, submitter) {
    if (submitter && secureHasAttr(submitter, "formmethod")) {
      const ctor = secureTagOf(submitter) === "button" ? "HTMLButtonElement" : "HTMLInputElement";
      const own = nativeReflected(submitter, ctor, "formMethod");
      return specMethod(own.ok ? own.value : secureGetAttr(submitter, "formmethod"));
    }
    const own = nativeReflected(form, "HTMLFormElement", "method");
    return specMethod(own.ok ? own.value : secureGetAttr(form, "method"));
  }

  const forcedPostForms = new WeakSet();
  const secureSetAttr = (el, name, value) => {
    try {
      if (elementProto && typeof elementProto.setAttribute === "function") return elementProto.setAttribute.call(el, name, value);
    } catch {}
    try {
      el.setAttribute(name, value);
    } catch {}
  };

  /**
   * A scoped credential's field must never travel in a URL. A native GET submission (a form with no method, method=get,
   * or a submitter's formmethod=get) would put every named field, the secret too, in the address, history and server
   * logs. So only an effective GET (on the form or a submitter) is set to POST, and a capture listener does the same
   * for any submitter added later before the browser reads the method (the method is read after the submit event).
   * method=dialog and formmethod=dialog are left alone: a dialog submission closes the dialog and sends nothing, and
   * turning it into POST would create a network send the page never asked for. A login done in JavaScript (fetch
   * with FormData) and an ordinary POST form work as before.
   */
  function secureForcePost(el, elDoc, elWin) {
    const form = secureFormOf(el, elDoc, elWin);
    if (!form) return;
    if (secureMethodOf(form, null) === "get") secureSetAttr(form, "method", "post");
    for (const ctrl of secureSubmittersOf(form, elDoc, elWin)) {
      if (secureHasAttr(ctrl, "formmethod") && secureMethodOf(form, ctrl) === "get") secureSetAttr(ctrl, "formmethod", "post");
    }
    if (forcedPostForms.has(form)) return;
    forcedPostForms.add(form);
    try {
      form.addEventListener(
        "submit",
        (event) => {
          if (secureMethodOf(form, null) === "get") secureSetAttr(form, "method", "post");
          const submitter = event?.submitter;
          try {
            Object.defineProperty(form, "__botkinsLastSubmitter", { value: submitter || null, configurable: true });
          } catch {}
          if (submitter && secureHasAttr(submitter, "formmethod") && secureMethodOf(form, submitter) === "get") {
            secureSetAttr(submitter, "formmethod", "post");
          }
        },
        true,
      );
      // Backstop: the entry list is built after the method is read. If a page script switched the form or its
      // submitter back to GET after the listener above, take the filled fields' values out of that list, so they
      // never reach the URL. A POST submission keeps them.
      form.addEventListener(
        "formdata",
        (event) => {
          const submitter = form.__botkinsLastSubmitter || null;
          const anyGet = secureMethodOf(form, null) === "get" ||
            secureSubmittersOf(form, form.ownerDocument, getWin(form, win)).some((c) => secureMethodOf(form, c) === "get") ||
            (submitter && secureMethodOf(form, submitter) === "get");
          if (!anyGet) return;
          for (const [filledEl] of secretEntries) {
            let owned = false;
            try {
              owned = secureFormOf(filledEl, filledEl.ownerDocument, getWin(filledEl, win)) === form;
            } catch {}
            const name = owned ? secureGetAttr(filledEl, "name") : null;
            if (name) {
              try {
                event.formData.delete(name);
              } catch {}
            }
          }
        },
        true,
      );
    } catch {}
  }

  /** True when no native submission of `el`'s form would use GET. */
  function secureNoQueryLeak(el, elDoc, elWin) {
    const form = secureFormOf(el, elDoc, elWin);
    if (!form) return true;
    if (secureMethodOf(form, null) === "get") return false;
    for (const ctrl of secureSubmittersOf(form, elDoc, elWin)) {
      if (secureMethodOf(form, ctrl) === "get") return false;
    }
    return true;
  }

  // Where submitting the filled field would send it must be on the approved page's site
  // (same scheme and registrable domain): the form's action and every submitter's formaction.
  // No form or no action submits to the page itself, which passes.
  function secureSubmitDestinationOk(el, expectedOrigin) {
    const elDoc = el.ownerDocument;
    const elWin = getWin(el, win);
    if (secureHasAttr(el, "form") && !secureFormOf(el, elDoc, elWin)) return false;
    const form = secureFormOf(el, elDoc, elWin);
    if (!form) return isSameSiteSubmitDestination(null, elDoc, expectedOrigin);
    if (!isSameSiteSubmitDestination(secureGetAttr(form, "action"), elDoc, expectedOrigin)) return false;
    for (const ctrl of secureSubmittersOf(form, elDoc, elWin)) {
      if (secureHasAttr(ctrl, "formaction") &&
          !isSameSiteSubmitDestination(secureGetAttr(ctrl, "formaction"), elDoc, expectedOrigin)) return false;
    }
    return true;
  }

  const FORMLESS_SUBMIT_RE = /^(sign\s*in|log\s*in|login|submit|continue|next)$/i;

  function findFormlessSubmitButton(elDoc, elWin, expectedOrigin) {
    if (!elDoc?.querySelectorAll) return null;
    const controls = elDoc.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]');
    const matches = [];
    for (const ctrl of controls) {
      if (ctrl.disabled || !isElementVisible(ctrl, elWin)) continue;
      const tag = secureTagOf(ctrl);
      if (tag === "a" || tag === "area") continue;
      const label = String(ctrl.innerText || ctrl.value || secureGetAttr(ctrl, "aria-label") || "").replace(/\s+/g, " ").trim();
      if (!FORMLESS_SUBMIT_RE.test(label)) continue;
      if (secureHasAttr(ctrl, "formaction") && !isSameSiteSubmitDestination(secureGetAttr(ctrl, "formaction"), elDoc, expectedOrigin)) continue;
      if (secureFormOf(ctrl, elDoc, elWin) && !secureSubmitDestinationOk(ctrl, expectedOrigin)) continue;
      matches.push(ctrl);
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function secureSubmit(lastEl, expectedOrigin) {
    const elDoc = lastEl.ownerDocument;
    const elWin = getWin(lastEl, win);
    const form = secureFormOf(lastEl, elDoc, elWin);
    const submitBtn = form
      ? secureSubmittersOf(form, elDoc, elWin).find((c) => !c.disabled && isElementVisible(c, elWin))
      : findFormlessSubmitButton(elDoc, elWin, expectedOrigin);
    if (submitBtn) {
      dispatchPointerClickSequence(submitBtn, elWin, null, false);
      return;
    }
    const enterInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const notPrevented = lastEl.dispatchEvent(makeKeyboardEvent(elWin, "keydown", enterInit));
    lastEl.dispatchEvent(makeKeyboardEvent(elWin, "keypress", { ...enterInit, charCode: 13 }));
    if (notPrevented && secureTagOf(lastEl) !== "textarea") dispatchSubmitOnForm(lastEl);
    lastEl.dispatchEvent(makeKeyboardEvent(elWin, "keyup", enterInit));
  }

  const PASSWORD_KEYS = new Set(["password", "current-password", "new-password", "pass", "passwd", "session_password"]);
  const USERNAME_KEYS = new Set(["username", "email", "login", "session_key"]);
  const OTP_KEYS = new Set(["otp", "totp", "code", "one-time-code"]);

  function parseAutocompleteToken(raw) {
    if (!raw) return "";
    const modifiers = new Set(["on", "off", "webauthn", "shipping", "billing", "home", "work", "mobile", "fax", "pager"]);
    const tokens = String(raw).trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i];
      if (tok.startsWith("section-") || modifiers.has(tok)) continue;
      return /^[a-z_][a-z0-9_.-]{0,127}$/.test(tok) ? tok : "";
    }
    return "";
  }

  function secureFill(opts = {}) {
    const fields = Array.isArray(opts.fields) ? opts.fields : [];
    const expectedOrigin = String(opts.origin || "").trim();
    const allowLocalHttp = opts.allowLocalHttp === true;
    const resolved = [];
    scopedDestinations = Array.isArray(opts.destinations) ? opts.destinations.filter((d) => typeof d === "string") : null;
    scopedLocalHttp = allowLocalHttp;
    // The live page (and the top page) must be on the step's list, not only on the approved origin.
    const scopedPageOk = () => {
      if (!scopedDestinations) return true;
      try {
        if (!destinationAllowed(String(win.location.href), scopedDestinations, { allowLocalHttp })) return false;
        if (win !== win.top && !destinationAllowed(String(win.top.location.href), scopedDestinations, { allowLocalHttp })) return false;
        return true;
      } catch {
        return false;
      }
    };
    try {
      if (!expectedOrigin || !secureFrameOriginOk(expectedOrigin, allowLocalHttp)) {
        return {
          ok: false,
          code: "origin_mismatch",
          error: "Tab origin does not match the approved origin.",
        };
      }
      if (!scopedPageOk()) {
        return { ok: false, code: "destination_not_allowed", error: "This page is not one of the step's allowed destinations." };
      }

      const doc = win.document;
      if (!doc?.documentElement) {
        return { ok: true, filled: [], missing: fields.map((f) => String(f?.key || "")).filter(Boolean) };
      }

      const candidates = [];
      walkSecureTree(doc.documentElement, doc, expectedOrigin, (el, ownerDoc) => {
        const tag = el.tagName.toLowerCase();
        if (tag !== "input" && tag !== "textarea" && tag !== "select") return true;
        if (tag === "input" && (el.type || "").toLowerCase() === "hidden") return true;
        if (el.disabled || el.readOnly) return true;
        const elWin = getWin(el, win);
        if (!isElementVisible(el, elWin)) return true;
        const inputType = tag === "textarea" ? "textarea" : tag === "select" ? "select" : (el.getAttribute("type") || "text").trim().toLowerCase();
        candidates.push({
          el,
          ownerDoc,
          tag,
          name: el.getAttribute("name") || "",
          id: el.id || "",
          autocomplete: parseAutocompleteToken(el.getAttribute("autocomplete")),
          type: inputType,
        });
        return true;
      });

      const STEP_1_HINT = "No password input visible; submit/continue then fill password.";
      const USERNAME_NAME_RE = /(?:^|[._-])(user(?:name)?|login|email|e-mail|account|acct|identifier|session_key|userid|member)(?:$|[._-])/i;
      const PASSWORD_NAME_RE = /(?:^|[._-])(pass(?:word|wd|code)?|pwd|pin|secret)(?:$|[._-])/i;
      const SAFE_FIELD_KEY_RE = /^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$/;
      const getForm = (el) => el?.form || (typeof el?.closest === "function" ? el.closest("form") : null);
      const getAvailableFieldKeys = () => {
        const seen = new Set();
        const out = [];
        for (const c of candidates) {
          const k = c.name || c.id || c.autocomplete || c.type;
          if (k && SAFE_FIELD_KEY_RE.test(k) && !seen.has(k)) {
            seen.add(k);
            out.push(k);
          }
        }
        return out;
      };
      const isMasqueradingPassword = (c) => {
        if (c.type === "password" || c.tag !== "input") return false;
        return (
          PASSWORD_NAME_RE.test(c.name) ||
          PASSWORD_NAME_RE.test(c.id) ||
          c.autocomplete === "current-password" ||
          c.autocomplete === "new-password"
        );
      };

      const missing = [];
      const usedEls = new Set();
      let stepHint = "";

      if (opts.autoMap === true) {
        const validFields = fields.filter((f) => typeof f?.value === "string" && f.value.length > 0);
        const totpField = validFields.find((f) => f.source === "totp" || f.kind === "code");
        const usernameField = validFields.find((f) => f.source === "username");
        const passwordField = validFields.find((f) => f.source === "value" || f.kind === "password");

        if (totpField) {
          const otpMatches = candidates.filter((c) => c.tag !== "select" && c.autocomplete === "one-time-code");
          if (otpMatches.length > 1) {
            return {
              ok: false,
              code: "ambiguous_field",
              ambiguousRole: "totp",
              availableFieldKeys: getAvailableFieldKeys(),
              error: "Multiple one-time-code inputs match.",
            };
          }
          if (otpMatches.length === 0) {
            return {
              ok: false,
              code: "no_matching_field",
              availableFieldKeys: getAvailableFieldKeys(),
              error: "No matching one-time-code input found.",
            };
          }
          usedEls.add(otpMatches[0].el);
          resolved.push({
            key: String(totpField.key || "totp"),
            kind: String(totpField.kind || "code"),
            value: totpField.value,
            el: otpMatches[0].el,
            ownerDoc: otpMatches[0].ownerDoc,
          });
        } else {
          const pwMatches = passwordField ? candidates.filter((c) => c.type === "password") : [];
          if (pwMatches.length > 1) {
            return {
              ok: false,
              code: "ambiguous_field",
              ambiguousRole: "password",
              availableFieldKeys: getAvailableFieldKeys(),
              error: "Multiple password inputs match.",
            };
          }
          if (passwordField && pwMatches.length === 0) {
            const masqueradePw = candidates.filter(isMasqueradingPassword);
            if (masqueradePw.length > 0) {
              return {
                ok: false,
                code: "password_type_mismatch",
                availableFieldKeys: getAvailableFieldKeys(),
                error: "Refused to fill password into a non-password input.",
              };
            }
          }

          const matchedPw = pwMatches.length === 1 ? pwMatches[0] : null;
          let matchedUser = null;

          if (usernameField) {
            const allUserPool = candidates.filter(
              (c) =>
                c.type !== "password" &&
                c.tag !== "select" &&
                c.tag !== "textarea" &&
                c.autocomplete !== "one-time-code" &&
                !isMasqueradingPassword(c) &&
                (c.type === "email" || c.type === "text" || c.type === "tel"),
            );
            const pwForm = matchedPw ? getForm(matchedPw.el) : null;
            const formPool = pwForm ? allUserPool.filter((c) => getForm(c.el) === pwForm) : [];
            const pool = formPool.length > 0 ? formPool : allUserPool;

            const tiers = [
              pool.filter((c) => c.autocomplete === "username" || c.autocomplete === "email"),
              pool.filter((c) => c.type === "email"),
              pool.filter((c) => USERNAME_NAME_RE.test(c.name) || USERNAME_NAME_RE.test(c.id)),
              // Allow an unnamed text fallback only when it is the sole text input inside matchedPw's own <form>.
              ...(formPool.length === 1 ? [formPool] : []),
            ];
            for (const matches of tiers) {
              if (matches.length === 0) continue;
              if (matches.length > 1) {
                return {
                  ok: false,
                  code: "ambiguous_field",
                  ambiguousRole: "username",
                  availableFieldKeys: getAvailableFieldKeys(),
                  error: "Multiple username inputs match.",
                };
              }
              matchedUser = matches[0];
              break;
            }
          }

          if (matchedUser) {
            usedEls.add(matchedUser.el);
            resolved.push({
              key: String(usernameField.key || "username"),
              kind: String(usernameField.kind || "text"),
              value: usernameField.value,
              el: matchedUser.el,
              ownerDoc: matchedUser.ownerDoc,
            });
          }
          if (matchedPw && passwordField) {
            usedEls.add(matchedPw.el);
            resolved.push({
              key: String(passwordField.key || "password"),
              kind: "password",
              value: passwordField.value,
              el: matchedPw.el,
              ownerDoc: matchedPw.ownerDoc,
            });
          } else if (matchedUser && !matchedPw && passwordField) {
            stepHint = STEP_1_HINT;
          } else if (!matchedUser && !matchedPw) {
            return {
              ok: false,
              code: "no_matching_field",
              availableFieldKeys: getAvailableFieldKeys(),
              error: "No matching login input found.",
            };
          }
        }
      } else {
        for (const field of fields) {
          const key = String(field?.key || "");
          const lower = key.toLowerCase();
          const kind = String(field?.kind || "text");
          const value = typeof field?.value === "string" ? field.value : "";
          if (!key) continue;

          const avail = candidates.filter((c) => !usedEls.has(c.el));
          if (field?.autoMap === true && (field?.source === "totp" || kind === "code")) {
            const otpMatches = avail.filter((c) => c.tag !== "select" && c.autocomplete === "one-time-code");
            if (otpMatches.length > 1) {
              return {
                ok: false,
                code: "ambiguous_field",
                ambiguousRole: "totp",
                availableFieldKeys: getAvailableFieldKeys(),
                error: "Multiple one-time-code inputs match.",
              };
            }
            if (otpMatches.length === 0) {
              missing.push(key);
              continue;
            }
            usedEls.add(otpMatches[0].el);
            resolved.push({ key, kind, value, el: otpMatches[0].el, ownerDoc: otpMatches[0].ownerDoc });
            continue;
          }

          let matched = avail.filter((c) => c.name === key);
          if (matched.length === 0) matched = avail.filter((c) => c.id === key);
          if (matched.length === 0) matched = avail.filter((c) => c.autocomplete === lower);
          if (matched.length === 0 && PASSWORD_KEYS.has(lower)) {
            const acMatch = avail.filter((c) => c.type === "password" && (c.autocomplete === "current-password" || c.autocomplete === "new-password"));
            if (acMatch.length === 1) matched = acMatch;
            else {
              const pwOnly = avail.filter((c) => c.type === "password");
              if (pwOnly.length === 1) matched = pwOnly;
            }
          }
          if (matched.length === 0 && USERNAME_KEYS.has(lower)) {
            const acMatch = avail.filter((c) => c.type !== "password" && (c.autocomplete === "username" || c.autocomplete === "email"));
            if (acMatch.length === 1) matched = acMatch;
            else {
              const emailOnly = avail.filter((c) => c.type === "email");
              if (emailOnly.length === 1) matched = emailOnly;
            }
          }
          if (matched.length === 0 && OTP_KEYS.has(lower)) {
            const acMatch = avail.filter((c) => c.autocomplete === "one-time-code");
            if (acMatch.length === 1) matched = acMatch;
          }
          if (matched.length === 0) {
            const byType = avail.filter((c) => c.type === lower);
            if (byType.length === 1) matched = byType;
          }
          if (matched.length === 0 && kind === "password") {
            const pwOnly = avail.filter((c) => c.type === "password");
            if (pwOnly.length === 1) matched = pwOnly;
          }
          if (matched.length === 0) {
            missing.push(key);
            continue;
          }

          const compatible = matched.find((c) => isSecureFieldTypeCompatible(c.el, kind));
          if (!compatible) {
            if (kind === "password") {
              return {
                ok: false,
                code: "password_type_mismatch",
                error: `Refused to fill password field "${key}" into a non-password input.`,
              };
            }
            return {
              ok: false,
              code: "type_mismatch",
              error: `Refused to fill field "${key}" into an incompatible input type.`,
            };
          }

          usedEls.add(compatible.el);
          resolved.push({ key, kind, value, el: compatible.el, ownerDoc: compatible.ownerDoc });
        }
      }

      // Re-verify this frame's and the top frame's origin immediately before writing values.
      if (!secureFrameOriginOk(expectedOrigin, allowLocalHttp)) {
        return {
          ok: false,
          code: "origin_mismatch",
          error: "Tab origin changed before filling.",
        };
      }
      // A scoped credential: the page, each field's own document and each field's form target must all be on
      // the step's list before any value is written, so nothing is typed into a page that could post it elsewhere.
      if (scopedDestinations) {
        if (!scopedPageOk()) {
          return { ok: false, code: "destination_not_allowed", error: "This page is not one of the step's allowed destinations." };
        }
        for (const item of resolved) {
          let docUrl = "";
          try {
            docUrl = String(item.ownerDoc?.URL || "");
          } catch {}
          const blankChild = docUrl === "about:blank" || docUrl === "about:srcdoc";
          if ((!blankChild && !destinationAllowed(docUrl, scopedDestinations, { allowLocalHttp })) || !secureSubmitDestinationOk(item.el, expectedOrigin)) {
            return { ok: false, code: "destination_not_allowed", error: "A field's page or form target is not one of the step's allowed destinations." };
          }
          secureForcePost(item.el, item.el.ownerDocument, getWin(item.el, win));
          if (!secureNoQueryLeak(item.el, item.el.ownerDocument, getWin(item.el, win))) {
            return { ok: false, code: "get_submission", error: "The form would put this field in the page address (method GET), so it was not filled." };
          }
        }
      }

      const filled = [];
      for (const item of resolved) {
        if (!isSameOriginSecureDoc(item.ownerDoc, expectedOrigin, doc)) {
          return {
            ok: false,
            code: "origin_mismatch",
            error: "Frame origin no longer matches the approved origin.",
          };
        }
        const el = item.el;
        const elWin = getWin(el, win);
        if (typeof el.scrollIntoView === "function") {
          try {
            el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          } catch {}
        }
        if (typeof el.focus === "function") {
          try {
            el.focus({ preventScroll: true });
          } catch {}
        }
        if (el.tagName.toLowerCase() === "select") {
          const selRes = selectOptionOnElement(el, { value: item.value, text: item.value }, elWin);
          if (!selRes.ok) {
            return {
              ok: false,
              code: "type_mismatch",
              error: `Refused to fill select field "${item.key}": matching option not found.`,
            };
          }
          filled.push(item.key);
          continue;
        }
        setNativeValue(el, item.value, elWin);
        const meta = { kind: item.kind, wasPassword: isPasswordInput(el) };
        secretEntries.set(el, meta);
        if (isSensitiveSecretMeta(meta)) {
          docHadSensitiveFill = true;
          markSecretElement(el, meta, elWin);
        }
        el.dispatchEvent(
          makeInputEvent(elWin, "input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
          }),
        );
        el.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));
        filled.push(item.key);
      }

      let submitted = false;
      let submitRefused = "";
      if (opts.submit === true && resolved.length > 0) {
        const lastEl = resolved[resolved.length - 1].el;
        if (!secureFrameOriginOk(expectedOrigin, allowLocalHttp) || !scopedPageOk()) {
          submitRefused = "origin_changed";
        } else if (!resolved.every((item) => secureSubmitDestinationOk(item.el, expectedOrigin))) {
          submitRefused = "cross_site_action";
        } else if (
          scopedDestinations &&
          !resolved.every((item) => (secureForcePost(item.el, item.el.ownerDocument, getWin(item.el, win)), secureNoQueryLeak(item.el, item.el.ownerDocument, getWin(item.el, win))))
        ) {
          submitRefused = "get_submission";
        } else {
          secureSubmit(lastEl, expectedOrigin);
          submitted = true;
        }
      }

      const secretActive = filled.length > 0 ? hasActiveSecretFields() : false;
      return {
        ok: true,
        filled,
        missing,
        docToken,
        secretActive,
        submitted,
        ...(submitRefused && { submitRefused }),
        ...(stepHint && { stepHint }),
      };
    } finally {
      scopedDestinations = null;
      scopedLocalHttp = false;
      for (const item of resolved) {
        item.value = "";
        item.el = null;
        item.ownerDoc = null;
      }
      resolved.length = 0;
      for (const field of fields) {
        if (field && typeof field === "object") {
          field.value = "";
        }
      }
    }
  }

  function isStripeHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "stripe.com" || h.endsWith(".stripe.com");
  }

  function isAllowedLptFrame(allowLocalHttp) {
    try {
      const loc = win.location;
      if (!loc) return false;
      if (loc.protocol === "https:" && isStripeHost(loc.hostname)) return true;
      if (allowLocalHttp && (loc.protocol === "http:" || loc.protocol === "https:") && isLoopbackHost(loc.hostname)) return true;
      return false;
    } catch {
      return false;
    }
  }

  const PREFIXED_SYMBOL_TO_CURRENCY = {
    "us$": "usd",
    "ca$": "cad",
    "c$": "cad",
    "au$": "aud",
    "a$": "aud",
    "mx$": "mxn",
    "sg$": "sgd",
    "s$": "sgd",
    "hk$": "hkd",
    "nz$": "nzd",
  };
  const SYMBOL_TO_CURRENCIES = {
    "$": new Set(["usd", "cad", "aud", "mxn", "sgd", "hkd", "nzd"]),
    "€": new Set(["eur"]),
    "£": new Set(["gbp"]),
    "¥": new Set(["jpy", "cny"]),
  };
  const ZERO_DECIMAL_CURRENCIES = new Set([
    "jpy", "krw", "vnd", "clp", "bif", "djf", "gnf", "kmf", "mga", "pyg", "rwf", "ugx", "vuv", "xaf", "xof", "xpf",
  ]);
  const ISO_CODES_RE = /\b(USD|CAD|AUD|MXN|SGD|EUR|GBP|JPY|CHF|HKD|NZD|SEK|NOK|DKK|PLN|BRL|INR|CNY|KRW)\b/gi;

  const AMOUNT_NUM_SRC = "(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.[0-9]{1,2})?(?![0-9.,])";
  const SYM_AMOUNT_RE = new RegExp(
    `(?<![A-Za-z0-9])(US\\$|CA\\$|AU\\$|MX\\$|SG\\$|HK\\$|NZ\\$|A\\$|C\\$|S\\$|[$€£¥])\\s*(${AMOUNT_NUM_SRC})`,
    "gi",
  );
  const AFTER_CODE_RE = new RegExp(
    `(?<![0-9.,])(${AMOUNT_NUM_SRC})\\s*(USD|CAD|AUD|MXN|SGD|EUR|GBP|JPY|CHF|HKD|NZD|SEK|NOK|DKK|PLN|BRL|INR|CNY|KRW)\\b`,
    "gi",
  );
  const BEFORE_CODE_RE = new RegExp(
    `\\b(USD|CAD|AUD|MXN|SGD|EUR|GBP|JPY|CHF|HKD|NZD|SEK|NOK|DKK|PLN|BRL|INR|CNY|KRW)\\s*(${AMOUNT_NUM_SRC})`,
    "gi",
  );

  function minorUnitsFromNumberString(numStr, cur) {
    if (!numStr) return null;
    const stripped = numStr.replace(/,/g, "");
    if (!/^\d+(?:\.\d{1,2})?$/.test(stripped)) return null;
    const val = Number(stripped);
    if (!Number.isFinite(val) || val < 0) return null;
    if (ZERO_DECIMAL_CURRENCIES.has(cur)) {
      if (/\.\d*[1-9]/.test(stripped)) return null;
      return Math.round(val);
    }
    return Math.round(val * 100);
  }

  function parseMinorUnitsFromText(raw, currency = "usd") {
    if (typeof raw !== "string") return null;
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned) return null;
    const cur = String(currency || "usd").trim().toLowerCase();

    // If any explicit ISO currency code appears in the text, it must match the expected currency.
    const isoMatches = [...cleaned.matchAll(ISO_CODES_RE)].map((m) => m[1].toLowerCase());
    if (isoMatches.length > 0 && isoMatches.some((code) => code !== cur)) {
      return null;
    }

    const foundValues = new Set();

    // 1. Prefixed or single currency symbol followed by full amount (e.g. $35.00, $1000.00, US$1,234.56, €19.99, ¥500)
    const symMatches = [...cleaned.matchAll(SYM_AMOUNT_RE)];
    for (const m of symMatches) {
      const sym = m[1].toLowerCase();
      if (sym in PREFIXED_SYMBOL_TO_CURRENCY) {
        if (PREFIXED_SYMBOL_TO_CURRENCY[sym] !== cur) return null;
      } else if (sym in SYMBOL_TO_CURRENCIES) {
        if (!SYMBOL_TO_CURRENCIES[sym].has(cur)) return null;
      } else {
        return null;
      }
      const minor = minorUnitsFromNumberString(m[2], cur);
      if (minor === null) return null;
      foundValues.add(minor);
    }

    // Also reject malformed symbol-prefixed amounts (e.g. "$12.345" or "$1,23.45") that failed AMOUNT_NUM_SRC.
    if (symMatches.length === 0 && /(?:US\$|CA\$|AU\$|MX\$|SG\$|HK\$|NZ\$|A\$|C\$|S\$|[$€£¥])\s*[0-9]/i.test(cleaned)) {
      return null;
    }

    // 2. Explicit ISO code after or before amount (e.g. "35.00 USD", "1000.00 USD", "USD 35.00", "500 JPY")
    if (foundValues.size === 0) {
      for (const m of cleaned.matchAll(AFTER_CODE_RE)) {
        if (m[2].toLowerCase() !== cur) return null;
        const minor = minorUnitsFromNumberString(m[1], cur);
        if (minor === null) return null;
        foundValues.add(minor);
      }
      for (const m of cleaned.matchAll(BEFORE_CODE_RE)) {
        if (m[1].toLowerCase() !== cur) return null;
        const minor = minorUnitsFromNumberString(m[2], cur);
        if (minor === null) return null;
        foundValues.add(minor);
      }
    }

    // Require an unambiguous single currency amount in this element.
    if (foundValues.size !== 1) return null;
    return [...foundValues][0];
  }

  function isSubtotalElement(el) {
    if (!el) return false;
    const parts = [
      typeof el.id === "string" ? el.id : "",
      typeof el.className === "string" ? el.className : "",
      el.getAttribute?.("data-testid") || "",
      el.getAttribute?.("aria-label") || "",
      el.getAttribute?.("name") || "",
      cleanText(el.innerText || el.textContent || "", 160),
    ];
    return parts.some((p) => /\bsub[-\s]?total\b|subtotal/i.test(p));
  }

  function hasConflictingCurrencyAttr(el, currency) {
    if (!el?.getAttribute) return false;
    const cur = String(currency || "usd").trim().toLowerCase();
    for (const attr of ["data-stripe-currency", "data-currency", "data-checkout-currency"]) {
      const val = el.getAttribute(attr);
      if (val && val.trim().toLowerCase() !== cur) return true;
    }
    return false;
  }

  function queryElements(root, sel) {
    if (!root) return [];
    try {
      if (typeof root.querySelectorAll === "function") {
        const list = Array.from(root.querySelectorAll(sel) || []);
        if (list.length > 0) return list;
      }
    } catch {}
    try {
      const single = root.querySelector?.(sel);
      return single ? [single] : [];
    } catch {
      return [];
    }
  }

  function isElementHiddenForTotal(el) {
    if (!el) return true;
    if (el.hidden) return true;
    if (typeof el.getBoundingClientRect === "function") {
      try {
        return !isElementVisible(el, win);
      } catch {}
    }
    return false;
  }

  function collectTotalsInScope(
    scope,
    currency,
    { includeButtons = true, specificButton = null, excludeOtherForms = false, targetForm = null } = {},
  ) {
    const values = new Set();
    const seen = new Set();
    let hasStructuredOrContainer = false;
    let conflict = false;

    const attrSelectors = [
      "[data-stripe-total-amount]",
      "[data-checkout-total]",
      "[data-total-cents]",
      "[data-amount-cents]",
      "[data-testid='order-total']",
      "[data-testid='checkout-total']",
      "[data-testid='payment-total']",
    ];
    const commonSelectors = [
      ".OrderSummary-totalAmount",
      ".ProductSummary-totalAmount",
      "[class*='totalAmount' i]",
      "[class*='order-total' i]",
      "[class*='checkout-total' i]",
      "[aria-label*='total' i]",
      "#total-amount",
      "#order-total",
    ];

    const inspectTotalEl = (el, allowStructuredAttr) => {
      if (!el || seen.has(el) || isSubtotalElement(el)) return;
      if (excludeOtherForms) {
        const elForm = secureFormOf(el, el.ownerDocument || win.document, win) || el.closest?.("form") || null;
        if (elForm && elForm !== targetForm) return;
      }
      seen.add(el);
      if (hasConflictingCurrencyAttr(el, currency)) {
        conflict = true;
        return;
      }
      let structuredVal = null;
      if (allowStructuredAttr) {
        for (const attr of ["data-stripe-total-amount", "data-checkout-total", "data-total-cents", "data-amount-cents"]) {
          const rawAttr = el.getAttribute?.(attr);
          if (rawAttr !== null && rawAttr !== undefined && /^\d+$/.test(rawAttr.trim())) {
            structuredVal = Number(rawAttr.trim());
            break;
          }
        }
      }
      const rawText = String(el.innerText || el.textContent || "").trim();
      if (structuredVal === null && isElementHiddenForTotal(el)) return;
      const textVal = rawText ? parseMinorUnitsFromText(rawText, currency) : null;
      if (structuredVal !== null) {
        if (textVal !== null && textVal !== structuredVal) {
          conflict = true;
          return;
        }
        // Reject structured attribute whose visible text shows a conflicting currency symbol/code.
        if (
          rawText &&
          textVal === null &&
          (/(?:US\$|CA\$|AU\$|MX\$|SG\$|HK\$|NZ\$|A\$|C\$|S\$|[$€£¥])\s*[0-9]/i.test(rawText) || ISO_CODES_RE.test(rawText))
        ) {
          ISO_CODES_RE.lastIndex = 0;
          conflict = true;
          return;
        }
        ISO_CODES_RE.lastIndex = 0;
        hasStructuredOrContainer = true;
        values.add(structuredVal);
        return;
      }
      if (textVal !== null) {
        hasStructuredOrContainer = true;
        values.add(textVal);
      }
    };

    for (const sel of attrSelectors) {
      for (const el of queryElements(scope, sel)) inspectTotalEl(el, true);
    }
    for (const sel of commonSelectors) {
      for (const el of queryElements(scope, sel)) inspectTotalEl(el, false);
    }

    const inspectButton = (btn) => {
      if (!btn || seen.has(btn) || isSubtotalElement(btn)) return;
      if (isElementHiddenForTotal(btn)) return;
      if (hasConflictingCurrencyAttr(btn, currency)) {
        conflict = true;
        return;
      }
      const txt = cleanText(btn.innerText || btn.textContent || btn.value || "", 120);
      if (/\b(pay|subscribe|place order|complete)\b/i.test(txt)) {
        const parsed = parseMinorUnitsFromText(txt, currency);
        if (parsed !== null) values.add(parsed);
      }
    };

    if (specificButton) {
      inspectButton(specificButton);
    } else if (includeButtons) {
      for (const btn of queryElements(scope, "button, input[type='submit']")) {
        inspectButton(btn);
      }
    }

    return { values, hasStructuredOrContainer, conflict };
  }

  function isButtonLike(el) {
    if (!el || !el.tagName) return false;
    const tag = String(el.tagName).toLowerCase();
    return tag === "button" || (tag === "input" && String(el.type || "").toLowerCase() === "submit") || el.getAttribute?.("role") === "button";
  }

  function readCheckoutTotal(doc, currency = "usd", submitTarget = null) {
    if (!doc) return null;
    const specificButton = isButtonLike(submitTarget) ? submitTarget : null;

    if (submitTarget) {
      const form = secureFormOf(submitTarget, doc, win) || submitTarget.closest?.("form") || null;
      const container =
        (form || submitTarget).closest?.(
          "[data-testid*='checkout' i], [class*='checkout' i], [id*='checkout' i], [data-testid*='order-summary' i], [class*='order-summary' i], [id*='order-summary' i], [data-testid*='payment' i], [class*='payment' i], [id*='payment' i]",
        ) || null;

      if (form) {
        const formRes = collectTotalsInScope(form, currency, { includeButtons: false, specificButton });
        if (formRes.conflict) return null;
        if (formRes.hasStructuredOrContainer) {
          return formRes.values.size === 1 ? [...formRes.values][0] : null;
        }
        if (container && container !== form) {
          const containerRes = collectTotalsInScope(container, currency, {
            includeButtons: false,
            specificButton,
            excludeOtherForms: true,
            targetForm: form,
          });
          if (containerRes.conflict) return null;
          if (containerRes.values.size === 1) return [...containerRes.values][0];
          if (containerRes.values.size > 1) return null;
        }
        return formRes.values.size === 1 ? [...formRes.values][0] : null;
      }

      if (container) {
        const containerRes = collectTotalsInScope(container, currency, {
          includeButtons: false,
          specificButton,
          excludeOtherForms: true,
          targetForm: null,
        });
        if (containerRes.conflict) return null;
        return containerRes.values.size === 1 ? [...containerRes.values][0] : null;
      }

      if (specificButton) {
        const btnRes = collectTotalsInScope(specificButton, currency, { includeButtons: false, specificButton });
        if (btnRes.conflict) return null;
        return btnRes.values.size === 1 ? [...btnRes.values][0] : null;
      }

      // Never fall back to document-wide scanning when a submit target is present.
      return null;
    }

    const docRes = collectTotalsInScope(doc, currency, { includeButtons: true, specificButton: null });
    if (docRes.conflict) return null;
    return docRes.values.size === 1 ? [...docRes.values][0] : null;
  }

  function findPaySubmitButton(doc) {
    if (!doc) return null;
    const explicit = [
      "button[data-testid='hosted-payment-submit-button']",
      "button[data-testid='pay-button']",
      "button[type='submit']",
      "input[type='submit']",
    ];
    for (const sel of explicit) {
      try {
        const list = doc.querySelectorAll(sel);
        for (const btn of list) {
          if (btn.disabled || !isElementVisible(btn, win)) continue;
          return btn;
        }
      } catch {}
    }
    try {
      const buttons = doc.querySelectorAll("button, [role='button']");
      for (const btn of buttons) {
        if (btn.disabled || !isElementVisible(btn, win)) continue;
        const txt = cleanText(btn.innerText || btn.textContent || "", 80).toLowerCase();
        if (/^(pay|subscribe|complete order|place order|checkout)\b/.test(txt)) return btn;
      }
    } catch {}
    return null;
  }

  function inspectLinkPayDom(opts = {}) {
    const doc = win.document;
    const allowLocalHttp = opts.allowLocalHttp === true;
    if (!doc?.documentElement) return { ok: true, supported: false, isStripeFrame: false };
    const isStripeFrame = isAllowedLptFrame(allowLocalHttp);
    let merchantAccountId = null;
    try {
      const el = doc.querySelector("[data-stripe-merchant-account]");
      const attr = el?.getAttribute("data-stripe-merchant-account")?.trim();
      if (attr && /^acct_[A-Za-z0-9_]+$/.test(attr)) merchantAccountId = attr;
    } catch {}
    const hasLptInput = Boolean(
      doc.querySelector("input[name='link_pay_token'], input[data-stripe-link-pay-token], input#link_pay_token"),
    );
    const pageTotal = readCheckoutTotal(doc, opts.currency || "usd");
    return {
      ok: true,
      // Strictly require an allowed *.stripe.com frame (or loopback when allowLocalHttp is set).
      supported: Boolean(merchantAccountId && isStripeFrame),
      isStripeFrame,
      ...(merchantAccountId && { merchantAccountId }),
      hasLptInput,
      ...(pageTotal !== null && { pageTotal }),
      merchantName: cleanText(doc.title || "", 120),
    };
  }

  function verifyCheckoutTotal(opts = {}) {
    const doc = win.document;
    if (!doc?.documentElement) return { ok: false, error: "No document available." };
    const currency = opts.currency || "usd";
    const expectedAmount = Number.isInteger(opts.expectedAmount) ? opts.expectedAmount : null;
    const pageTotal = readCheckoutTotal(doc, currency);
    if (pageTotal === null) {
      return { ok: true, pageTotal: null, matches: false, submitRefused: "total_unreadable" };
    }
    if (expectedAmount !== null && pageTotal !== expectedAmount) {
      return { ok: true, pageTotal, matches: false, submitRefused: "amount_mismatch" };
    }
    return { ok: true, pageTotal, matches: true };
  }

  function markPaymentLocked() {
    docHadSensitiveFill = true;
    return { ok: true, docToken };
  }

  const CARD_FIELD_KINDS = {
    number: "card-number",
    expiry: "card-expiry",
    expMonth: "card-expiry",
    expYear: "card-expiry",
    cvc: "card-cvv",
    cardholderName: "card-holder",
    postalCode: "text",
  };

  function isFrameTopWindow() {
    try {
      return win === win.top;
    } catch {
      return false;
    }
  }

  function isAllowedCardFillFrame(opts = {}) {
    const isTopFrame = isFrameTopWindow();
    const allowLocalHttp = opts.allowLocalHttp === true;
    const extraTestOrigins =
      allowLocalHttp && typeof opts.allowedLoopbackOrigin === "string" && opts.allowedLoopbackOrigin
        ? [opts.allowedLoopbackOrigin]
        : [];
    const href = (() => {
      try {
        return String(win.location?.href || "");
      } catch {
        return "";
      }
    })();
    const verdict = evaluateCardFillFrameUrl(href, {
      isTopFrame,
      allowLocalHttp,
      extraTestOrigins,
    });
    if (!verdict.allowed) {
      return {
        ok: false,
        code: "disallowed_payment_iframe",
        error: "Refused virtual card fill: frame origin is not on the payment iframe allow-list.",
      };
    }
    let currentOrigin = "";
    try {
      currentOrigin = String(win.location?.origin || "");
    } catch {}
    if (typeof opts.expectedFrameOrigin === "string" && opts.expectedFrameOrigin) {
      if (currentOrigin !== opts.expectedFrameOrigin) {
        return {
          ok: false,
          code: "origin_mismatch",
          error: "Frame origin changed before filling virtual card.",
        };
      }
    }
    if (isTopFrame && typeof opts.expectedTopOrigin === "string" && opts.expectedTopOrigin) {
      if (currentOrigin !== opts.expectedTopOrigin) {
        return {
          ok: false,
          code: "origin_mismatch",
          error: "Tab origin changed before filling virtual card.",
        };
      }
    }
    return { ok: true, isTopFrame, reason: verdict.reason, origin: currentOrigin };
  }

  function cardSubmitDestinationOk(el, expectedOrigin, clickedSubmitter = null) {
    if (!el || !expectedOrigin) return false;
    const elDoc = el.ownerDocument || win.document;
    const elWin = getWin(el, win);
    const checkUrl = (raw) => {
      try {
        const trimmed = raw === null || raw === undefined ? "" : String(raw).trim();
        const docUrl = elDoc?.URL || win.location?.href || "";
        const resolved = trimmed ? new URL(trimmed, elDoc?.baseURI || docUrl) : new URL(docUrl);
        if (resolved.username || resolved.password) return false;
        // Require exact origin match (scheme + host + port) or an allow-listed HTTPS payment iframe origin.
        if (resolved.origin === expectedOrigin) return true;
        return (
          resolved.protocol === "https:" &&
          (!resolved.port || resolved.port === "443") &&
          isAllowedPaymentIframeHost(resolved.hostname)
        );
      } catch {
        return false;
      }
    };
    const submitter = clickedSubmitter || el;
    if (submitter && secureHasAttr(submitter, "formaction") && !checkUrl(secureGetAttr(submitter, "formaction"))) {
      return false;
    }
    if (el !== submitter && secureHasAttr(el, "formaction") && !checkUrl(secureGetAttr(el, "formaction"))) {
      return false;
    }
    const formAttr = secureHasAttr(submitter, "form") ? String(secureGetAttr(submitter, "form") || "").trim() : "";
    const form = secureFormOf(submitter, elDoc, elWin);
    if (formAttr && !form) return false;
    if (!form) {
      return checkUrl("");
    }
    if (!checkUrl(secureGetAttr(form, "action"))) return false;
    for (const ctrl of secureSubmittersOf(form, elDoc, elWin)) {
      if (secureHasAttr(ctrl, "formaction") && !checkUrl(secureGetAttr(ctrl, "formaction"))) return false;
    }
    return true;
  }

  function labelTextForControl(el, ownerDoc) {
    const parts = [];
    try {
      const id = el.id;
      if (id && ownerDoc?.querySelectorAll) {
        for (const lbl of ownerDoc.querySelectorAll("label[for]")) {
          if (lbl.getAttribute("for") === id) {
            parts.push(cleanText(lbl.textContent || "", 80));
          }
        }
      }
      const wrapping = el.closest?.("label");
      if (wrapping) parts.push(cleanText(wrapping.textContent || "", 80));
    } catch {}
    return parts.filter(Boolean).join(" ");
  }

  function classifyCardControl(el, ownerDoc, { inPaymentIframe }) {
    const rawAc = String(el.getAttribute("autocomplete") || "").trim().toLowerCase();
    const acTokens = rawAc ? rawAc.split(/\s+/) : [];
    const hasAc = (tok) => acTokens.includes(tok);

    // 1. Standard HTML autocomplete tokens (highest confidence, score 100)
    if (hasAc("cc-number")) return { field: "number", score: 100 };
    if (hasAc("cc-exp")) return { field: "expiry", score: 100 };
    if (hasAc("cc-exp-month")) return { field: "expMonth", score: 100 };
    if (hasAc("cc-exp-year")) return { field: "expYear", score: 100 };
    if (hasAc("cc-csc")) return { field: "cvc", score: 100 };
    if (hasAc("cc-name")) return { field: "cardholderName", score: 100 };
    if (hasAc("postal-code")) return { field: "postalCode", score: 90 };

    // 2. Payment processor stable attributes (Stripe Elements, Adyen, Braintree, Square)
    const stable = [
      el.getAttribute("data-elements-stable-field-name"),
      el.getAttribute("data-fieldtype"),
      el.getAttribute("data-braintree-name"),
      el.getAttribute("data-testid"),
    ]
      .filter(Boolean)
      .join(" ")
      .trim()
      .toLowerCase();

    if (stable) {
      if (/\b(cardnumber|encryptedcardnumber|credit-card-number|card-number)\b/.test(stable)) {
        return { field: "number", score: 95 };
      }
      if (/\b(encryptedexpirymonth|expiration-month|exp-month|expmonth)\b/.test(stable)) {
        return { field: "expMonth", score: 95 };
      }
      if (/\b(encryptedexpiryyear|expiration-year|exp-year|expyear)\b/.test(stable)) {
        return { field: "expYear", score: 95 };
      }
      if (/\b(cardexpiry|encryptedexpirydate|expiration-date|expiration|card-expiry)\b/.test(stable)) {
        return { field: "expiry", score: 95 };
      }
      if (/\b(cardcvc|encryptedsecuritycode|cvv|cvc|security-code)\b/.test(stable)) {
        return { field: "cvc", score: 95 };
      }
      if (/\b(cardholder|card-holder|cardholdername|holdername)\b/.test(stable)) {
        return { field: "cardholderName", score: 95 };
      }
      if (/\b(postalcode|postal-code|zip)\b/.test(stable)) {
        return { field: "postalCode", score: 85 };
      }
    }

    // 3. Name, id, aria-label, placeholder, and associated label
    const name = String(el.getAttribute("name") || "").trim();
    const id = String(el.id || "").trim();
    const aria = String(el.getAttribute("aria-label") || "").trim();
    const placeholder = String(el.getAttribute("placeholder") || "").trim();
    const label = labelTextForControl(el, ownerDoc);
    const ident = `${name} ${id}`.toLowerCase();
    const desc = `${name} ${id} ${aria} ${placeholder} ${label}`.toLowerCase();

    if (
      /\b(card[-_\s]?num(?:ber)?|cc[-_\s]?num(?:ber)?|credit[-_\s]?card[-_\s]?num(?:ber)?|cardnumber|pan)\b/.test(desc) ||
      (inPaymentIframe && /^(number|card|card_number|cardnumber)$/i.test(name || id))
    ) {
      return { field: "number", score: 80 };
    }
    if (
      /\b(exp(?:iry|iration)?[-_\s]?month|cc[-_\s]?exp[-_\s]?month|card[-_\s]?exp[-_\s]?month|expmonth|exp_month)\b/.test(desc) ||
      (inPaymentIframe && /^(month|mm)$/i.test(name || id))
    ) {
      return { field: "expMonth", score: 80 };
    }
    if (
      /\b(exp(?:iry|iration)?[-_\s]?year|cc[-_\s]?exp[-_\s]?year|card[-_\s]?exp[-_\s]?year|expyear|exp_year)\b/.test(desc) ||
      (inPaymentIframe && /^(year|yy|yyyy)$/i.test(name || id))
    ) {
      return { field: "expYear", score: 80 };
    }
    if (
      /\b(card[-_\s]?exp(?:iry|iration)?|cc[-_\s]?exp(?:iry|iration)?|exp(?:iry|iration)[-_\s]?date|expdate|expiry|expiration)\b/.test(desc) ||
      /^mm\s*\/\s*yy(?:yy)?$/i.test(placeholder)
    ) {
      return { field: "expiry", score: 80 };
    }
    if (
      /\b(cvc|cvv|cvv2|csc|security[-_\s]?code|verification[-_\s]?value|card[-_\s]?code)\b/.test(desc)
    ) {
      return { field: "cvc", score: 80 };
    }
    if (
      /\b(card[-_\s]?holder|cardholder|name[-_\s]?on[-_\s]?card|cc[-_\s]?name|holder[-_\s]?name)\b/.test(desc) ||
      (inPaymentIframe && /^(name|card_name)$/i.test(ident.trim()))
    ) {
      return { field: "cardholderName", score: 75 };
    }
    if (/\b(billing[-_\s]?zip|billing[-_\s]?postal|postal[-_\s]?code|zip[-_\s]?code|postcode)\b/.test(desc)) {
      return { field: "postalCode", score: 70 };
    }
    return null;
  }

  function findCardControls(doc, frameOrigin, { inPaymentIframe }) {
    const bestByField = new Map();
    const usedEls = new Set();
    const scored = [];
    // Never recurse into nested <iframe> elements during card inspect/fill: each recipient frame
    // must be enumerated and pinned individually by documentId via webNavigation.getAllFrames.
    walkSecureTree(
      doc.documentElement,
      doc,
      frameOrigin,
      (el, ownerDoc) => {
        const tag = el.tagName.toLowerCase();
        if (tag !== "input" && tag !== "select") return true;
        if (tag === "input" && (el.type || "").toLowerCase() === "hidden") return true;
        if (el.disabled || el.readOnly) return true;
        const elWin = getWin(el, win);
        if (!isElementVisible(el, elWin)) return true;
        const match = classifyCardControl(el, ownerDoc, { inPaymentIframe });
        if (!match) return true;
        const kind = CARD_FIELD_KINDS[match.field];
        if (!kind || !isSecureFieldTypeCompatible(el, kind)) return true;
        scored.push({ field: match.field, kind, score: match.score, el, ownerDoc });
        return true;
      },
      { traverseIframes: false },
    );
    scored.sort((a, b) => b.score - a.score);
    for (const item of scored) {
      if (bestByField.has(item.field) || usedEls.has(item.el)) continue;
      bestByField.set(item.field, item);
      usedEls.add(item.el);
    }
    return bestByField;
  }

  function formatCardExpiryForControl(el, expMonth, expYear) {
    const mm = String(expMonth).padStart(2, "0");
    const yyyy = String(expYear);
    const yy = yyyy.slice(-2);
    const inputType = String(el.type || "text").toLowerCase();
    if (inputType === "month") return `${yyyy}-${mm}`;
    const placeholder = String(el.getAttribute("placeholder") || "");
    const maxLen = Number(el.maxLength);
    if (/yyyy/i.test(placeholder) && !/\byy\b/i.test(placeholder.replace(/yyyy/gi, ""))) {
      return `${mm}/${yyyy}`;
    }
    if (Number.isInteger(maxLen) && maxLen >= 7 && !/mm\s*\/\s*yy\b/i.test(placeholder)) {
      return `${mm}/${yyyy}`;
    }
    return `${mm}/${yy}`;
  }

  function selectCardMonth(el, expMonth, elWin) {
    const mm = String(expMonth).padStart(2, "0");
    const m = String(expMonth);
    const candidates = [
      { value: mm },
      { value: m },
      { text: mm },
      { text: m },
    ];
    for (const c of candidates) {
      const res = selectOptionOnElement(el, c, elWin);
      if (res.ok) return true;
    }
    // Fallback: prefix match like "04 - April" or "4 - Apr"
    const options = Array.from(el.options || []);
    const hit = options.find((opt) => {
      const v = String(opt.value || "").trim();
      const t = String(opt.textContent || "").trim();
      return v === mm || v === m || new RegExp(`^0?${m}\\b`).test(t);
    });
    if (hit) {
      return selectOptionOnElement(el, { value: hit.value }, elWin).ok;
    }
    return false;
  }

  function selectCardYear(el, expYear, elWin) {
    const yyyy = String(expYear);
    const yy = yyyy.slice(-2);
    for (const c of [{ value: yyyy }, { value: yy }, { text: yyyy }, { text: yy }]) {
      const res = selectOptionOnElement(el, c, elWin);
      if (res.ok) return true;
    }
    return false;
  }

  // Phase 1 (no secrets sent): inspect an allow-listed frame for matching card fields.
  function inspectCardFields(opts = {}) {
    const guard = isAllowedCardFillFrame(opts);
    if (!guard.ok) return guard;
    const doc = win.document;
    if (!doc?.documentElement) {
      return { ok: true, fields: [], isTopFrame: guard.isTopFrame };
    }
    let frameOrigin = "";
    try {
      frameOrigin = String(win.location?.origin || "");
    } catch {}
    const controls = findCardControls(doc, frameOrigin, { inPaymentIframe: !guard.isTopFrame });
    const fields = [...controls.keys()];
    const pageTotal = readCheckoutTotal(doc, opts.currency || "usd");
    return {
      ok: true,
      isTopFrame: guard.isTopFrame,
      fields,
      ...(pageTotal !== null && { pageTotal }),
    };
  }

  // Phase 3: fill ONLY the subset of card fields sent to this verified frame.
  // Never persists or echoes card values; marks sensitive inputs (card-number, card-cvv)
  // and zeroes the card payload in finally.
  function fillCardFields(opts = {}) {
    const card = opts.card && typeof opts.card === "object" ? opts.card : null;
    const resolved = [];
    try {
      const guard = isAllowedCardFillFrame(opts);
      if (!guard.ok) return guard;
      if (!card) {
        return { ok: false, code: "missing_card", error: "Virtual card payload is required." };
      }
      const doc = win.document;
      if (!doc?.documentElement) {
        return { ok: false, code: "no_document", error: "No document available." };
      }
      let frameOrigin = "";
      try {
        frameOrigin = String(win.location?.origin || "");
      } catch {}

      const controls = findCardControls(doc, frameOrigin, { inPaymentIframe: !guard.isTopFrame });

      const plan = [];
      if (typeof card.number === "string" && card.number && controls.has("number")) {
        plan.push({ field: "number", value: card.number, control: controls.get("number") });
      }
      const hasExpMonth = Number.isInteger(card.expMonth) && card.expMonth >= 1 && card.expMonth <= 12;
      const hasExpYear = Number.isInteger(card.expYear) && card.expYear >= 2000;
      if (hasExpMonth && hasExpYear) {
        if (controls.has("expiry")) {
          const ctrl = controls.get("expiry");
          plan.push({
            field: "expiry",
            value: formatCardExpiryForControl(ctrl.el, card.expMonth, card.expYear),
            control: ctrl,
          });
        } else {
          if (controls.has("expMonth")) {
            plan.push({
              field: "expMonth",
              expMonth: card.expMonth,
              value: String(card.expMonth).padStart(2, "0"),
              control: controls.get("expMonth"),
            });
          }
          if (controls.has("expYear")) {
            const ctrl = controls.get("expYear");
            const yyyy = String(card.expYear);
            const yy = yyyy.slice(-2);
            const maxLen = Number(ctrl.el.maxLength);
            const placeholder = String(ctrl.el.getAttribute("placeholder") || "");
            const useTwoDigit =
              (Number.isInteger(maxLen) && maxLen === 2) ||
              (/^yy$/i.test(placeholder.trim()) && !/yyyy/i.test(placeholder));
            plan.push({
              field: "expYear",
              expYear: card.expYear,
              value: useTwoDigit ? yy : yyyy,
              control: ctrl,
            });
          }
        }
      }
      if (typeof card.cvc === "string" && card.cvc && controls.has("cvc")) {
        plan.push({ field: "cvc", value: card.cvc, control: controls.get("cvc") });
      }
      if (typeof card.cardholderName === "string" && card.cardholderName && controls.has("cardholderName")) {
        plan.push({ field: "cardholderName", value: card.cardholderName, control: controls.get("cardholderName") });
      }
      if (typeof card.postalCode === "string" && card.postalCode && controls.has("postalCode")) {
        plan.push({ field: "postalCode", value: card.postalCode, control: controls.get("postalCode") });
      }

      if (plan.length === 0) {
        return { ok: true, filled: false, filledFields: [], docToken, secretActive: hasActiveSecretFields() };
      }

      // Verify form action and submitter formaction in EVERY frame (top frame and payment iframes)
      // before writing any card digits.
      const expectedFrameOrigin =
        (typeof opts.expectedFrameOrigin === "string" && opts.expectedFrameOrigin) || frameOrigin;
      for (const item of plan) {
        if (!cardSubmitDestinationOk(item.control.el, expectedFrameOrigin)) {
          return {
            ok: true,
            filled: false,
            filledFields: [],
            submitted: false,
            submitRefused: "cross_site_action",
            docToken,
          };
        }
      }

      const filledFields = [];
      for (const item of plan) {
        const el = item.control.el;
        const ownerDoc = item.control.ownerDoc;
        const kind = item.control.kind;
        if (!isSameOriginSecureDoc(ownerDoc, frameOrigin, doc)) {
          return {
            ok: false,
            code: "origin_mismatch",
            error: "Frame origin no longer matches the allowed origin.",
          };
        }
        const elWin = getWin(el, win);
        resolved.push(item);

        if (typeof el.scrollIntoView === "function") {
          try {
            el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          } catch {}
        }
        if (typeof el.focus === "function") {
          try {
            el.focus({ preventScroll: true });
          } catch {}
        }

        if (opts.order && !orderProof(opts.order)?.verified) {
          return { ok: true, filled: false, submitted: false, submitRefused: "order_mismatch" };
        }
        if (el.tagName.toLowerCase() === "select") {
          const ok =
            item.field === "expMonth"
              ? selectCardMonth(el, item.expMonth, elWin)
              : item.field === "expYear"
                ? selectCardYear(el, item.expYear, elWin)
                : selectOptionOnElement(el, { value: item.value, text: item.value }, elWin).ok;
          if (!ok) {
            return {
              ok: false,
              code: "type_mismatch",
              error: `Refused to fill card select field "${item.field}": matching option not found.`,
            };
          }
          filledFields.push(item.field);
          continue;
        }

        setNativeValue(el, item.value, elWin);
        const meta = { kind, wasPassword: isPasswordInput(el) };
        secretEntries.set(el, meta);
        if (isSensitiveSecretMeta(meta)) {
          docHadSensitiveFill = true;
          markSecretElement(el, meta, elWin);
        }
        el.dispatchEvent(
          makeInputEvent(elWin, "input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
          }),
        );
        el.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));
        filledFields.push(item.field);
      }

      return {
        ok: true,
        filled: filledFields.length > 0,
        filledFields,
        docToken,
        secretActive: hasActiveSecretFields(),
      };
    } finally {
      for (const item of resolved) {
        item.value = "";
        if (item.control) {
          item.control.el = null;
          item.control.ownerDoc = null;
        }
      }
      resolved.length = 0;
      if (card) {
        if ("number" in card) {
          card.number = "";
          delete card.number;
        }
        if ("cvc" in card) {
          card.cvc = "";
          delete card.cvc;
        }
        if ("cardholderName" in card) {
          card.cardholderName = "";
          delete card.cardholderName;
        }
        if ("postalCode" in card) {
          card.postalCode = "";
          delete card.postalCode;
        }
        if ("expMonth" in card) card.expMonth = 0;
        if ("expYear" in card) card.expYear = 0;
      }
      if (opts && typeof opts === "object") {
        delete opts.card;
      }
    }
  }

  function fillLinkPayDom(opts = {}) {
    const token = typeof opts.token === "string" ? opts.token : "";
    const allowLocalHttp = opts.allowLocalHttp === true;
    const currency = opts.currency || "usd";
    const expectedAmount = Number.isInteger(opts.expectedAmount) ? opts.expectedAmount : null;
    const expectedMerchant = typeof opts.merchantAccountId === "string" ? opts.merchantAccountId.trim() : "";
    try {
      if (!token) {
        return { ok: false, code: "missing_token", error: "A Link Pay Token is required." };
      }
      if (!isAllowedLptFrame(allowLocalHttp)) {
        return {
          ok: false,
          code: "disallowed_frame",
          error: "Link Pay Token DOM fallback is restricted to *.stripe.com frames.",
        };
      }
      const doc = win.document;
      if (!doc?.documentElement) return { ok: false, code: "no_document", error: "No document available." };
      let frameOrigin = "";
      try {
        frameOrigin = String(win.location?.origin || "");
      } catch {}
      if (typeof opts.expectedFrameOrigin === "string" && opts.expectedFrameOrigin && frameOrigin !== opts.expectedFrameOrigin) {
        return {
          ok: false,
          code: "origin_mismatch",
          error: "Frame origin changed before filling Link Pay Token.",
        };
      }

      const merchantEl = doc.querySelector("[data-stripe-merchant-account]");
      const pageMerchant = merchantEl?.getAttribute("data-stripe-merchant-account")?.trim() || "";
      if (expectedMerchant && pageMerchant && pageMerchant !== expectedMerchant) {
        return {
          ok: false,
          code: "merchant_mismatch",
          error: "Page merchant account does not match the approved spend request.",
        };
      }

      const input = doc.querySelector(
        "input[name='link_pay_token'], input[data-stripe-link-pay-token], input#link_pay_token",
      );
      if (!input) {
        return { ok: false, code: "no_lpt_input", error: "No link_pay_token input found in this frame." };
      }
      const btn = findPaySubmitButton(doc);
      if (frameOrigin && !cardSubmitDestinationOk(input, frameOrigin, btn || input)) {
        return {
          ok: true,
          filled: false,
          method: "stripe_dom",
          submitted: false,
          submitRefused: "cross_site_action",
        };
      }

      // Verify ±0 checkout total BEFORE injecting the Link Pay Token when submit is requested.
      const pageTotal = readCheckoutTotal(doc, currency, btn || input);
      if (opts.submit === true && opts.skipPreVerify !== true) {
        if (pageTotal === null) {
          return {
            ok: true,
            filled: false,
            method: "stripe_dom",
            pageTotal: null,
            submitted: false,
            submitRefused: "total_unreadable",
          };
        }
        if (expectedAmount !== null && pageTotal !== expectedAmount) {
          return {
            ok: true,
            filled: false,
            method: "stripe_dom",
            pageTotal,
            submitted: false,
            submitRefused: "amount_mismatch",
          };
        }
      }

      const elWin = getWin(input, win);
      if (opts.order && !orderProof(opts.order)?.verified) {
        return { ok: true, filled: false, submitted: false, submitRefused: "order_mismatch" };
      }
      setNativeValue(input, token, elWin);
      const meta = { kind: "secret", wasPassword: false };
      secretEntries.set(input, meta);
      docHadSensitiveFill = true;
      markSecretElement(input, meta, elWin);
      input.dispatchEvent(makeInputEvent(elWin, "input", { bubbles: true, composed: true, inputType: "insertText" }));
      input.dispatchEvent(new (elWin?.Event || Event)("change", { bubbles: true }));

      let submitted = false;
      let submitRefused = "";
      if (opts.submit === true) {
        if (btn) {
          if (frameOrigin && !cardSubmitDestinationOk(btn, frameOrigin, btn)) {
            submitRefused = "cross_site_action";
          } else {
            dispatchPointerClickSequence(btn, elWin, null, false);
            submitted = true;
          }
        } else if (dispatchSubmitOnForm(input)) {
          submitted = true;
        } else {
          submitRefused = "no_submit_button";
        }
      }

      return {
        ok: true,
        filled: true,
        method: "stripe_dom",
        docToken,
        secretActive: true,
        ...(pageTotal !== null && { pageTotal }),
        submitted,
        ...(submitRefused && { submitRefused }),
      };
    } finally {
      if (opts && typeof opts === "object") opts.token = "";
    }
  }

  function submitCheckoutVerified(opts = {}) {
    const doc = win.document;
    const currency = opts.currency || "usd";
    const expectedAmount = Number.isInteger(opts.expectedAmount) ? opts.expectedAmount : null;
    if (!doc?.documentElement) return { ok: false, error: "No document available." };

    let frameOrigin = "";
    try {
      frameOrigin = String(win.location?.origin || "");
    } catch {}
    const expectedOrigin =
      (typeof opts.expectedFrameOrigin === "string" && opts.expectedFrameOrigin) ||
      (isFrameTopWindow() && typeof opts.expectedTopOrigin === "string" && opts.expectedTopOrigin) ||
      "";
    if (expectedOrigin) {
      if (frameOrigin !== expectedOrigin) {
        return { ok: true, submitted: false, submitRefused: "origin_changed" };
      }
      if (isFrameTopWindow() && !secureFrameOriginOk(expectedOrigin, opts.allowLocalHttp === true)) {
        return { ok: true, submitted: false, submitRefused: "origin_changed" };
      }
    }

    const btn = findPaySubmitButton(doc);
    const formTarget = !btn
      ? doc.querySelector(
          "input[name='link_pay_token'], input[data-stripe-link-pay-token], input#link_pay_token, input[autocomplete*='cc-number'], input[data-elements-stable-field-name='cardNumber']",
        )
      : null;
    const submitTarget = btn || formTarget || null;
    if (!submitTarget) {
      return { ok: true, submitted: false, submitRefused: "no_submit_button" };
    }

    // Require a fresh, unambiguous live amount + currency tied to the submitting checkout form/container.
    if (opts.order) {
      if (!btn || !isFrameTopWindow() || !cardSubmitDestinationOk(btn, expectedOrigin, btn) ||
          opts.order.phase !== "submit" || opts.order.expectedAmount !== expectedAmount ||
          orderProof(opts.order, btn)?.verified !== true) {
        return { ok: true, submitted: false, submitRefused: "order_mismatch" };
      }
      // No intermediate pointer handlers may change the price or replace the target.
      btn.click();
      return { ok: true, submitted: true, pageTotal: expectedAmount };
    }
    // Never fall back to a stale preVerifiedTotal or document-wide scan.
    const pageTotal = readCheckoutTotal(doc, currency, submitTarget);
    if (pageTotal === null) {
      return { ok: true, submitted: false, submitRefused: "total_unreadable", pageTotal: null };
    }
    if (expectedAmount !== null && pageTotal !== expectedAmount) {
      return { ok: true, submitted: false, submitRefused: "amount_mismatch", pageTotal };
    }

    const destinationOrigin = expectedOrigin || frameOrigin;
    if (btn) {
      if (destinationOrigin && !cardSubmitDestinationOk(btn, destinationOrigin, btn)) {
        return { ok: true, submitted: false, submitRefused: "cross_site_action", pageTotal };
      }
      dispatchPointerClickSequence(btn, win, null, false);
      return { ok: true, submitted: true, pageTotal };
    }
    if (formTarget) {
      if (destinationOrigin && !cardSubmitDestinationOk(formTarget, destinationOrigin)) {
        return { ok: true, submitted: false, submitRefused: "cross_site_action", pageTotal };
      }
      if (dispatchSubmitOnForm(formTarget)) {
        return { ok: true, submitted: true, pageTotal };
      }
    }
    return { ok: true, submitted: false, submitRefused: "no_submit_button", pageTotal };
  }

  function dispatch(action, payload = {}) {
    if (payload.expectedDoc && payload.expectedDoc !== docToken) return { ok: false, stale: true, error: "Document changed. Take a new snapshot." };
    switch (action) {
      case "batchState":
        return { docToken, url: win.location.href, dialog: Array.from(win.document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog]')).some(el => isElementVisible(el, win)) };
      case "snapshot":
        return snapshot(payload);
      case "click":
        return click(payload);
      case "type":
        return type(payload);
      case "select":
        return select(payload);
      case "press":
        return press(payload);
      case "scroll":
        return scroll(payload);
      case "checkWait":
        return checkWait(payload);
      case "probe":
        return probe(payload);
      case "secureFill":
        return secureFill(payload);
      case "secretStatus":
        return secretStatus(payload);
      case "inspectLinkPayDom":
        return inspectLinkPayDom(payload);
      case "verifyCheckoutTotal":
        return verifyCheckoutTotal(payload);
      case "markPaymentLocked":
        return markPaymentLocked(payload);
      case "fillLinkPayDom":
        return fillLinkPayDom(payload);
      case "inspectCardFields":
        return inspectCardFields(payload);
      case "fillCardFields":
        return fillCardFields(payload);
      case "submitCheckoutVerified":
        return submitCheckoutVerified(payload);
      default:
        return { ok: false, error: `Unknown DOM driver action: ${action}` };
    }
  }

  return {
    version: DRIVER_VERSION,
    docToken,
    refs,
    snapshot,
    click,
    type,
    select,
    press,
    scroll,
    checkWait,
    probe,
    secureFill,
    secretStatus,
    inspectLinkPayDom,
    verifyCheckoutTotal,
    markPaymentLocked,
    fillLinkPayDom,
    inspectCardFields,
    fillCardFields,
    submitCheckoutVerified,
    readCheckoutTotal,
    parseMinorUnitsFromText,
    dispatch,
  };
}

export function installDomDriver(win = globalThis) {
  if (win.__botkinsDomDriver?.version === DRIVER_VERSION) {
    return win.__botkinsDomDriver;
  }
  const driver = createDomDriver(win);
  win.__botkinsDomDriver = driver;
  return driver;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  installDomDriver(window);
}

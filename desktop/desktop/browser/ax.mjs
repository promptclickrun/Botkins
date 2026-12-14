// Accessibility-tree snapshot builder, action highlight overlay, and event-based page settle,
// adapted from @browser_use/pi (MIT, see LICENSE-browser-use-pi.txt).

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

export const FORM_CONTROL_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "spinbutton",
  "slider",
]);

const AUTOCOMPLETE_MODIFIERS = new Set([
  "on",
  "off",
  "webauthn",
  "shipping",
  "billing",
  "home",
  "work",
  "mobile",
  "fax",
  "pager",
]);

const MAX_ELEMENTS = 180;
const MAX_NAME_LEN = 120;
const MAX_VALUE_LEN = 120;
const MAX_META_LEN = 128;

function cleanText(value, max = MAX_NAME_LEN) {
  if (typeof value !== "string") return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function axProp(node, name) {
  if (!Array.isArray(node?.properties)) return undefined;
  const hit = node.properties.find((p) => p?.name === name);
  return hit?.value?.value;
}

/** Extracts the semantic token from an HTML autocomplete attribute (e.g. "section-login username" -> "username"). */
export function parseAutocompleteToken(raw) {
  if (!raw) return "";
  const tokens = String(raw).trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const tok = tokens[i];
    if (tok.startsWith("section-") || AUTOCOMPLETE_MODIFIERS.has(tok)) continue;
    return /^[a-z_][a-z0-9_.-]{0,127}$/.test(tok) ? tok : "";
  }
  return "";
}

function parseDomAttributes(attrs) {
  const map = {};
  if (!Array.isArray(attrs)) return map;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const key = String(attrs[i] || "").toLowerCase();
    if (key) map[key] = String(attrs[i + 1] ?? "");
  }
  return map;
}

function lookupDomMeta(domMeta, backendNodeId) {
  if (!domMeta) return null;
  if (domMeta instanceof Map) return domMeta.get(backendNodeId) ?? null;
  if (typeof domMeta === "object") return domMeta[backendNodeId] ?? domMeta[String(backendNodeId)] ?? null;
  return null;
}

/**
 * Reads DOM metadata (tag, inputType, inputName, id, autocomplete, and boolean password hasValue)
 * for candidate form-control backendNodeIds via CDP without ever returning raw password values.
 */
export async function readFormControlMetadata(
  cdp,
  sessionId,
  axNodes,
  { signal, secretWorldContextId = null, secretLocked = false } = {},
) {
  const nodes = Array.isArray(axNodes) ? axNodes : [];
  const candidateIds = [];
  const seen = new Set();
  for (const node of nodes) {
    if (candidateIds.length >= MAX_ELEMENTS) break;
    if (!node || node.ignored) continue;
    if (axProp(node, "hidden") === true) continue;
    const role = String(node.role?.value || "").toLowerCase();
    if (!FORM_CONTROL_ROLES.has(role) && role !== "password") continue;
    const backendNodeId = node.backendDOMNodeId;
    if (!Number.isInteger(backendNodeId) || backendNodeId <= 0 || seen.has(backendNodeId)) continue;
    seen.add(backendNodeId);
    candidateIds.push(backendNodeId);
  }

  const domMeta = new Map();
  if (!candidateIds.length) return domMeta;

  await Promise.all(
    candidateIds.map(async (backendNodeId) => {
      try {
        const res = await cdp.send("DOM.describeNode", { backendNodeId }, { sessionId, signal, timeoutMs: 2500 });
        const domNode = res?.node;
        if (!domNode) {
          if (secretLocked) domMeta.set(backendNodeId, { isSecret: true, secretConfirmed: false });
          return;
        }
        const tag = String(domNode.localName || domNode.nodeName || "").toLowerCase();
        const attrs = parseDomAttributes(domNode.attributes);
        const inputType = tag === "input" ? (attrs.type || "text").trim().toLowerCase() : "";
        const entry = {
          tag,
          ...(inputType && { inputType }),
          ...(attrs.name && { inputName: attrs.name.trim() }),
          ...(attrs.id && { id: attrs.id.trim() }),
          ...(attrs.autocomplete && { autocomplete: attrs.autocomplete.trim() }),
        };
        if (inputType === "password" || secretLocked || secretWorldContextId != null) {
          if (secretLocked && secretWorldContextId == null) {
            entry.isSecret = true;
            entry.secretConfirmed = false;
          } else {
            let objectId = null;
            let secretConfirmed = false;
            try {
              const resolveParams = secretWorldContextId != null
                ? { backendNodeId, executionContextId: secretWorldContextId }
                : { backendNodeId };
              const resolved = await cdp.send("DOM.resolveNode", resolveParams, { sessionId, signal, timeoutMs: 1500 });
              objectId = resolved?.object?.objectId ?? null;
              if (objectId) {
                const check = await cdp.send(
                  "Runtime.callFunctionOn",
                  {
                    objectId,
                    functionDeclaration: `function() {
                      const store = globalThis.__botkinsSecretElements;
                      const isSecret = Boolean(store && store.has(this));
                      const hasValue = Boolean(this && typeof this.value === "string" && this.value.length > 0);
                      return { isSecret, hasValue };
                    }`,
                    returnByValue: true,
                  },
                  { sessionId, signal, timeoutMs: 1500 },
                );
                const val = check?.result?.value;
                if (val === true) {
                  if (inputType === "password") entry.hasValue = true;
                } else if (val && typeof val === "object" && typeof val.isSecret === "boolean") {
                  secretConfirmed = true;
                  if (val.isSecret === true) entry.isSecret = true;
                  if ((inputType === "password" || val.isSecret === true) && val.hasValue === true) {
                    entry.hasValue = true;
                  }
                }
              }
            } catch {
              // Fail closed below when secretLocked is active; never fail snapshot on one node.
            } finally {
              if (objectId) {
                await cdp.send("Runtime.releaseObject", { objectId }, { sessionId, timeoutMs: 1000 }).catch(() => {});
              }
            }
            if (secretLocked) {
              entry.secretConfirmed = secretConfirmed;
              if (!secretConfirmed) entry.isSecret = true;
            }
          }
        }
        domMeta.set(backendNodeId, entry);
      } catch {
        if (secretLocked) domMeta.set(backendNodeId, { isSecret: true, secretConfirmed: false });
      }
    }),
  );

  return domMeta;
}

/**
 * Formats a CDP `Accessibility.getFullAXTree` response into compact interactive elements
 * with stable `e1`, `e2`, ... refs, `*` new-element markers, form metadata, password redaction,
 * and `backendNodeId` lookup map.
 */
export function buildCompactAxState(
  axNodes,
  { prevRefKeys = null, maxElements = MAX_ELEMENTS, domMeta = null, secretLocked = false, refForNode } = {},
) {
  const nodes = Array.isArray(axNodes) ? axNodes : [];
  const elements = [];
  const refMap = new Map();
  const refKeys = new Set();
  const keyCounts = new Map();

  for (const node of nodes) {
    if (elements.length >= maxElements) break;
    if (!node || node.ignored) continue;
    const role = String(node.role?.value || "").toLowerCase();
    if (!INTERACTIVE_ROLES.has(role) && role !== "password") continue;
    const backendNodeId = node.backendDOMNodeId;
    if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) continue;
    if (axProp(node, "hidden") === true) continue;

    const meta = lookupDomMeta(domMeta, backendNodeId) || node.domMeta || null;
    const tag = String(meta?.tag || "").trim().toLowerCase();
    const rawInputType = String(meta?.inputType ?? meta?.type ?? axProp(node, "inputType") ?? "").trim().toLowerCase();
    const rawName = String(meta?.inputName ?? meta?.name ?? axProp(node, "name") ?? "").trim().slice(0, MAX_META_LEN);
    const rawId = String(meta?.id ?? axProp(node, "id") ?? "").trim().slice(0, MAX_META_LEN);
    const rawAc = String(meta?.autocomplete ?? axProp(node, "autocomplete") ?? "").trim();
    const acToken = parseAutocompleteToken(rawAc).slice(0, MAX_META_LEN);

    const isPassword =
      rawInputType === "password" ||
      axProp(node, "protected") === true ||
      role === "password";
    const inputType = (rawInputType || (isPassword ? "password" : tag === "input" ? "text" : "")).slice(0, MAX_META_LEN);
    const isFormControl =
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      FORM_CONTROL_ROLES.has(role) ||
      isPassword;

    const cleanId = rawId && !rawId.startsWith("_") ? rawId : "";
    const fieldKey = isFormControl
      ? (rawName || cleanId || acToken || rawId || (tag === "input" && inputType ? inputType : tag || inputType)).slice(0, MAX_META_LEN)
      : "";

    const unconfirmedSecret = secretLocked && isFormControl && meta?.secretConfirmed !== true;
    const isSecret = isPassword || meta?.isSecret === true || unconfirmedSecret;
    const name = cleanText(node.name?.value ?? "", MAX_NAME_LEN);
    const rawValStr =
      typeof node.value?.value === "string" || typeof node.value?.value === "number"
        ? String(node.value.value)
        : "";
    const value = isSecret ? "" : cleanText(rawValStr, MAX_VALUE_LEN);
    const hasValue = isSecret && (rawValStr.length > 0 || meta?.hasValue === true);

    const disabled = axProp(node, "disabled") === true;
    const focused = axProp(node, "focused") === true;
    const checked = axProp(node, "checked");
    const expanded = axProp(node, "expanded");
    const selected = axProp(node, "selected") === true;
    const required = axProp(node, "required") === true;
    const description = cleanText(node.description?.value ?? "", 80);

    // Skip unnamed, valueless decorative option/link noise.
    if (!name && !value && !hasValue && (role === "link" || role === "option" || role === "menuitem")) continue;

    const baseKey = `${role}|${name}`;
    const nth = (keyCounts.get(baseKey) || 0) + 1;
    keyCounts.set(baseKey, nth);
    const stableKey = `${baseKey}#${nth}`;
    refKeys.add(stableKey);

    const ref = refForNode?.(backendNodeId) ?? `e${elements.length + 1}`;
    const isNew = prevRefKeys instanceof Set && prevRefKeys.size > 0 && !prevRefKeys.has(stableKey);

    const entry = {
      ref,
      role,
      ...(name && { name }),
      ...(value && { value }),
      ...(hasValue && { hasValue: true }),
      ...(isFormControl && fieldKey && { fieldKey }),
      ...(isFormControl && rawName && { inputName: rawName }),
      ...(isFormControl && rawId && { id: rawId }),
      ...(isFormControl && acToken && { autocomplete: acToken }),
      ...(isFormControl && inputType && { inputType }),
      ...(description && { description }),
      ...(disabled && { disabled: true }),
      ...(focused && { focused: true }),
      ...(checked !== undefined && checked !== "false" && checked !== false && { checked }),
      ...(expanded !== undefined && { expanded: Boolean(expanded) }),
      ...(selected && { selected: true }),
      ...(required && { required: true }),
      ...(isNew && { isNew: true }),
    };

    elements.push(entry);
    refMap.set(ref, {
      ref,
      backendNodeId,
      role,
      name,
      stableKey,
    });
  }

  const lines = elements.map((el) => {
    const prefix = el.isNew ? "*" : "";
    const parts = [`${prefix}[${el.ref}] ${el.role}`];
    if (el.name) parts.push(JSON.stringify(el.name));
    const flags = [];
    if (el.inputType) flags.push(`type=${el.inputType}`);
    if (el.fieldKey) flags.push(`field=${el.fieldKey}`);
    if (el.value) flags.push(`value=${JSON.stringify(el.value)}`);
    if (el.hasValue) flags.push("hasValue=true");
    if (el.checked !== undefined) flags.push(`checked=${el.checked}`);
    if (el.expanded !== undefined) flags.push(`expanded=${el.expanded}`);
    if (el.selected) flags.push("selected");
    if (el.focused) flags.push("focused");
    if (el.disabled) flags.push("disabled");
    if (el.required) flags.push("required");
    if (flags.length) parts.push(`(${flags.join(", ")})`);
    return parts.join(" ");
  });

  return {
    elements,
    refMap,
    refKeys,
    compactLines: lines,
  };
}

/**
 * Evaluates a lightweight page summary (title, URL, visible headings, visible text, and scroll position)
 * skipping hidden nodes and the Botkins highlight overlay.
 */
export async function readPageSummary(cdp, sessionId, { maxChars = 12_000, signal } = {}) {
  const limit = Math.max(500, Math.min(50_000, Number(maxChars) || 12_000));
  const expression = `(() => {
    const isVis = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.id === "__botkins_highlight_host__") return false;
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return false;
      if (typeof el.checkVisibility === "function") {
        try { return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch {}
      }
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };
    const headings = [];
    for (const h of document.querySelectorAll("h1, h2, h3")) {
      if (headings.length >= 20) break;
      if (!isVis(h)) continue;
      const t = (h.innerText || h.textContent || "").replace(/\\s+/g, " ").trim();
      if (t) headings.push(h.tagName.toLowerCase() + ": " + t.slice(0, 120));
    }
    const rawText = (document.body?.innerText || "").replace(/\\r\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
    const limit = ${limit};
    const text = rawText.length > limit ? rawText.slice(0, limit) + "\\n… [truncated]" : rawText;
    const scrollEl = document.scrollingElement || document.documentElement;
    return {
      url: location.href,
      title: document.title || "",
      readyState: document.readyState,
      headings,
      text,
      truncated: rawText.length > limit,
      scroll: {
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        width: Math.round(scrollEl?.scrollWidth || 0),
        height: Math.round(scrollEl?.scrollHeight || 0),
        viewportWidth: Math.round(window.innerWidth || 0),
        viewportHeight: Math.round(window.innerHeight || 0),
      },
    };
  })()`;

  const res = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: false },
    { sessionId, signal },
  );
  if (res?.exceptionDetails) {
    return { url: "", title: "", readyState: "unknown", headings: [], text: "", truncated: false, scroll: null };
  }
  return res?.result?.value ?? { url: "", title: "", readyState: "unknown", headings: [], text: "", truncated: false, scroll: null };
}

/**
 * Resolves a backendDOMNodeId into its viewport bounding box and Runtime remote objectId,
 * scrolling the element into view first.
 */
export async function resolveBackendNode(cdp, sessionId, backendNodeId, { signal } = {}) {
  try {
    await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, { sessionId, signal });
  } catch {}
  const resolved = await cdp.send("DOM.resolveNode", { backendNodeId }, { sessionId, signal });
  const objectId = resolved?.object?.objectId;
  if (!objectId) throw new Error("Element is no longer attached to the document; run browser_snapshot again.");

  let box = null;
  try {
    const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId }, { sessionId, signal });
    const quad = model?.border || model?.content;
    if (Array.isArray(quad) && quad.length >= 8) {
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      const left = Math.min(...xs);
      const top = Math.min(...ys);
      const width = Math.max(...xs) - left;
      const height = Math.max(...ys) - top;
      box = { x: left, y: top, width, height, cx: left + width / 2, cy: top + height / 2 };
    }
  } catch {
    // Fallback to getBoundingClientRect via callFunctionOn.
    try {
      const rectRes = await cdp.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const r = this.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          }`,
          returnByValue: true,
        },
        { sessionId, signal },
      );
      if (rectRes?.result?.value) box = rectRes.result.value;
    } catch {}
  }

  return { objectId, box };
}

/**
 * Shows a brief, non-interactive orange corner-bracket highlight around an acted element
 * inside a closed Shadow DOM (matching @browser_use/pi's highlight overlay).
 */
export async function showActionHighlight(cdp, sessionId, box, label = "", { signal } = {}) {
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y) || box.width <= 0 || box.height <= 0) return;
  const payload = JSON.stringify({
    x: Math.round(box.x),
    y: Math.round(box.y),
    w: Math.max(8, Math.round(box.width)),
    h: Math.max(8, Math.round(box.height)),
    label: String(label || "").slice(0, 32),
  });
  const expression = `(() => {
    const p = ${payload};
    const id = "__botkins_highlight_host__";
    let host = document.getElementById(id);
    if (host) host.remove();
    host = document.createElement("div");
    host.id = id;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "closed" });
    const box = document.createElement("div");
    box.style.cssText = [
      "position:fixed",
      "left:" + p.x + "px",
      "top:" + p.y + "px",
      "width:" + p.w + "px",
      "height:" + p.h + "px",
      "border:2px solid #f97316",
      "border-radius:4px",
      "background:rgba(249,115,22,0.10)",
      "box-sizing:border-box",
      "transition:opacity 280ms ease-out",
    ].join(";");
    if (p.label) {
      const tag = document.createElement("span");
      tag.textContent = p.label;
      tag.style.cssText = "position:absolute;top:-18px;left:0;background:#f97316;color:#fff;font:600 10px/14px system-ui,sans-serif;padding:1px 5px;border-radius:3px;";
      box.appendChild(tag);
    }
    shadow.appendChild(box);
    (document.documentElement || document.body)?.appendChild(host);
    setTimeout(() => { box.style.opacity = "0"; }, 900);
    setTimeout(() => { if (host.isConnected) host.remove(); }, 1250);
  })()`;
  try {
    await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, { sessionId, signal, timeoutMs: 2000 });
  } catch {}
}

/**
 * Event-based settle: waits for document.readyState !== "loading" and a brief quiet window
 * with zero newly completed/failed main-frame requests, strictly bounded by `timeoutMs`.
 */
export async function settlePage(cdp, sessionId, { timeoutMs = 3500, quietMs = 300, signal } = {}) {
  if (signal?.aborted) return;
  const deadline = Date.now() + Math.max(150, timeoutMs);
  let inflight = 0;
  let lastActivity = Date.now();

  const off = cdp.onEvent(
    (method) => {
      if (method === "Network.requestWillBeSent") {
        inflight++;
        lastActivity = Date.now();
      } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
        inflight = Math.max(0, inflight - 1);
        lastActivity = Date.now();
      } else if (method === "Page.loadEventFired" || method === "Page.domContentEventFired") {
        lastActivity = Date.now();
      }
    },
    { sessionId },
  );

  try {
    while (Date.now() < deadline && !signal?.aborted) {
      let ready = true;
      try {
        const res = await cdp.send(
          "Runtime.evaluate",
          { expression: "document.readyState", returnByValue: true },
          { sessionId, signal, timeoutMs: 1500 },
        );
        ready = res?.result?.value !== "loading";
      } catch {
        ready = false;
      }
      if (ready && inflight === 0 && Date.now() - lastActivity >= quietMs) {
        return;
      }
      await new Promise((resolve) => {
        const ms = Math.min(80, Math.max(10, deadline - Date.now()));
        const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
        const t = setTimeout(done, ms);
        t.unref?.();
        if (signal) {
          signal.addEventListener("abort", done, { once: true });
        }
      });
    }
  } finally {
    off();
  }
}

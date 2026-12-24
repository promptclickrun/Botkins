//! The scripts the browser runs inside a page.
//!
//! They are the page's side of `desktop/desktop/browser/ax.mjs`, `execution.mjs` and
//! `native-engine.mjs`: small JavaScript functions that the engine sends with `Runtime.evaluate` or
//! `Runtime.callFunctionOn`, in an isolated world where the page's own code can't reach them.
//! Only match results and geometry come back from them, never what a field holds.

use bk_base::js;

/// The name of the isolated world the engine's scripts run in. A page's own scripts can't see it.
pub const SECURE_WORLD_NAME: &str = "Botkins secure input";

/// Checks one element against a condition and gives its geometry: `(element, condition, action,
/// point)`. It runs in the isolated world. Follows `inspectTarget` of `execution.mjs`.
pub const INSPECT_TARGET: &str = r#"function inspectTarget(el, c, action = "", point = null) {
  if (!el?.isConnected) return { matched: !c.ref && c.state === "hidden", stale: Boolean(c.ref) };
  const doc = el.ownerDocument;
  const view = doc.defaultView;
  const visible = el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false &&
    el.getClientRects().length > 0 && !el.closest('[hidden],[inert],[aria-hidden="true"]');
  if (c.state === "hidden") return { matched: !visible };
  if (!visible) return { matched: false, error: "Target is not visible." };
  if (c.value != null || c.checked != null || c.selectedLabel != null || c.textEquals != null) {
    if (el.type === "password" || el.type === "file" || el.matches('[autocomplete^="cc-"],[autocomplete="one-time-code"]')) return { protected: true };
    if (c.value != null && (!el.matches("input,select,textarea") || el.value !== c.value)) return { matched: false };
    if (c.checked != null) {
      const checked = el.matches('input[type="checkbox"],input[type="radio"]')
        ? !el.indeterminate && el.checked === c.checked
        : el.matches('[role=checkbox],[role=radio],[role=switch],[role=menuitemcheckbox],[role=menuitemradio]') && el.getAttribute("aria-checked") === String(c.checked);
      if (!checked) return { matched: false };
    }
    if (c.selectedLabel != null && el.selectedOptions?.[0]?.label?.trim() !== c.selectedLabel) return { matched: false };
    if (c.textEquals != null && el.innerText?.trim() !== c.textEquals) return { matched: false };
  }
  if (!action && c.state !== "actionable") return { matched: true };
  if (el.matches(":disabled") || el.closest('[aria-disabled="true"]') ||
      ((action === "type" || c.state === "actionable") && (el.readOnly || el.matches('[aria-readonly="true"]')))) return { matched: false, error: "Target is disabled or read-only." };
  if (action && !point) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const cx = point?.x ?? (Math.max(0, r.left) + Math.min(view.innerWidth, r.right)) / 2;
  const cy = point?.y ?? (Math.max(0, r.top) + Math.min(view.innerHeight, r.bottom)) / 2;
  let x = cx, y = cy, node = el;
  for (;;) {
    const root = node.getRootNode();
    const hit = root.elementFromPoint(x, y);
    if (!node.contains(hit) || !r.width || !r.height) return { matched: false, error: "Target is obscured or outside the viewport." };
    if (root.host) { node = root.host; continue; }
    const frame = root.defaultView.frameElement;
    if (!frame) break;
    const box = frame.getBoundingClientRect();
    x += box.left + frame.clientLeft;
    y += box.top + frame.clientTop;
    node = frame;
  }
  return { matched: true, box: { x: r.left, y: r.top, width: r.width, height: r.height, cx: x, cy: y } };
}"#;

/// Runs [`INSPECT_TARGET`] on the element a call is made on (`this`), for an action.
pub fn locate_function() -> String {
    format!("function(action) {{ return ({INSPECT_TARGET})(this, {{}}, action); }}")
}

/// Whether a form control is one the secure fill holds, and whether it has a value. Only these two
/// booleans leave the page.
pub const FORM_SECRET_CHECK: &str = r#"function() {
  const store = globalThis.__botkinsSecretElements;
  const isSecret = Boolean(store && store.has(this));
  const hasValue = Boolean(this && typeof this.value === "string" && this.value.length > 0);
  return { isSecret, hasValue };
}"#;

/// Notes in the isolated world that the person or a script typed in the page, so that a hand-back
/// can tell whether there is anything to lose.
pub const EDIT_TRACKER: &str = r"globalThis.__botkinsEdited = false;
            for (const type of ['input','change']) addEventListener(type, () => { globalThis.__botkinsEdited = true; }, true);
            addEventListener('reset', () => { globalThis.__botkinsEdited = false; }, true);";

/// Whether the page may hold work that a restart would lose.
pub const HAS_PENDING_EDITS: &str = r"function () {
          if (document.querySelector('iframe')) return true;
          return globalThis.__botkinsEdited !== false && (globalThis.__botkinsEdited === true ||
            !!document.querySelector('input,textarea,select,[contenteditable],[role=textbox]'));
        }";

/// Whether a dialog is showing in the page (not a JavaScript one: an element).
pub const OPEN_DIALOG_CHECK: &str = r"Array.from(document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog]')).some(el => el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))";

/// Whether no private field holds anything, evaluated in the isolated world when the person hands
/// a tab back.
pub const HAND_BACK_CHECK: &str = r#"!Array.from(document.querySelectorAll('input[type="password"],input[autocomplete*="cc-"],input[autocomplete*="one-time-code"],input[autocomplete*="password"]')).some(field => field.value)"#;

/// Focuses an editable element and, when asked, selects what it holds. Gives whether it has focus.
pub const FOCUS_FOR_TYPE: &str = r#"function(clear) {
              if (!this.isConnected || this.readOnly || this.matches(':disabled') ||
                  (!this.isContentEditable && !this.matches('textarea,input:not([type=file]):not([type=hidden])'))) return false;
              this.focus();
              // In a background tab :focus is false even for the actual editing target.
              const ownsFocus = () => {
                let target = this;
                while (target) {
                  const root = target.getRootNode();
                  if (root.activeElement !== target) return false;
                  target = root.host;
                }
                return true;
              };
              if (!ownsFocus()) return false;
              if (clear) {
                if ("value" in this && typeof this.value === "string") {
                  this.select();
                } else if (this.isContentEditable) {
                  window.getSelection().selectAllChildren(this);
                }
              }
              return this.isConnected && ownsFocus();
            }"#;

/// Whether an element kept the text that was typed.
pub const TEXT_WRITTEN_CHECK: &str = r"function(text,clear) {
          const actual = this.isContentEditable ? this.textContent : this.value;
          return this.isConnected && (clear ? actual === text : actual?.includes(text));
        }";

/// Selects an option of a `<select>` by index, value or label.
pub const SELECT_OPTION: &str = r#"function(opts) {
          if (this.tagName !== "SELECT") return { error: "Element is not a <select>." };
          const options = Array.from(this.options || []);
          let idx = -1;
          if (typeof opts.index === "number" && Number.isInteger(opts.index) && opts.index >= 0 && opts.index < options.length) {
            idx = opts.index;
          } else if (typeof opts.value === "string") {
            idx = options.findIndex((o) => o.value === opts.value);
          } else if (typeof opts.label === "string") {
            const target = opts.label.trim().toLowerCase();
            idx = options.findIndex((o) => o.label.trim().toLowerCase() === target);
          }
          if (idx === -1) return { error: "No matching option found in <select>." };
          if (!this.isConnected || this.matches(':disabled') || options[idx].matches(':disabled')) return { error: "Select or option unavailable." };
          this.selectedIndex = idx;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          if (!this.isConnected || this.selectedIndex !== idx || this.options[idx] !== options[idx]) return { error: "Selection did not persist." };
          return { selectedIndex: idx, value: options[idx].value, label: options[idx].label.trim() };
        }"#;

/// Whether a condition holds on the page: its text and address, and then the target's own state
/// through [`INSPECT_TARGET`].
pub fn wait_function() -> String {
    format!(
        r"function(c, ref) {{
            if (c.urlContains && !location.href.includes(c.urlContains)) return {{ matched: false }};
            if (c.text && !(document.body?.innerText || '').includes(c.text)) return {{ matched: false }};
            if (!c.selector && !c.ref) return {{ matched: true }};
            return ({INSPECT_TARGET})(ref || document.querySelector(c.selector), c);
          }}"
    )
}

/// The first visible link, button or label whose text is, or holds, the needle. `needle` is JSON.
pub fn find_by_text_expression(needle: &str) -> String {
    format!(
        r#"(() => {{
        const needle = {needle};
        const candidates = document.querySelectorAll("a, button, [role=button], [role=link], [role=tab], [role=menuitem], input[type=submit], input[type=button], label");
        let partial = null;
        for (const el of candidates) {{
          const s = getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity || "1") === 0) continue;
          const t = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (!t) continue;
          if (t === needle) return el;
          if (!partial && t.includes(needle)) partial = el;
        }}
        return partial;
      }})()"#
    )
}

/// Scrolls the page, or an element. `selector` and `direction` are JSON.
pub fn scroll_expression(selector: &str, direction: &str, amount: &str) -> String {
    format!(
        r#"(() => {{
      const sel = {selector};
      const el = sel ? document.querySelector(sel) : (document.scrollingElement || document.documentElement);
      if (!el) return {{ error: "Scroll target not found." }};
      const dir = {direction};
      const amt = {amount};
      if (dir === "top") el.scrollTo({{ top: 0, behavior: "instant" }});
      else if (dir === "bottom") el.scrollTo({{ top: el.scrollHeight, behavior: "instant" }});
      else if (dir === "up") el.scrollBy({{ top: -amt, behavior: "instant" }});
      else el.scrollBy({{ top: amt, behavior: "instant" }});
      return {{ scrollX: Math.round(el.scrollLeft || window.scrollX || 0), scrollY: Math.round(el.scrollTop || window.scrollY || 0), scrollHeight: Math.round(el.scrollHeight || 0) }};
    }})()"#
    )
}

/// A summary of the page: title, address, visible headings and text, and where it is scrolled to.
/// It skips what is hidden and the highlight the engine draws.
pub fn page_summary_expression(limit: usize) -> String {
    format!(
        r#"(() => {{
    const isVis = (el) => {{
      if (!el || el.nodeType !== 1) return false;
      if (el.id === "__botkins_highlight_host__") return false;
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return false;
      if (typeof el.checkVisibility === "function") {{
        try {{ return el.checkVisibility({{ checkOpacity: true, checkVisibilityCSS: true }}); }} catch {{}}
      }}
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    }};
    const headings = [];
    for (const h of document.querySelectorAll("h1, h2, h3")) {{
      if (headings.length >= 20) break;
      if (!isVis(h)) continue;
      const t = (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim();
      if (t) headings.push(h.tagName.toLowerCase() + ": " + t.slice(0, 120));
    }}
    const rawText = (document.body?.innerText || "").replace(/\r\n/g, "\n").replace(/\n{{3,}}/g, "\n\n").trim();
    const limit = {limit};
    const text = rawText.length > limit ? rawText.slice(0, limit) + "\n… [truncated]" : rawText;
    const scrollEl = document.scrollingElement || document.documentElement;
    return {{
      url: location.href,
      title: document.title || "",
      readyState: document.readyState,
      headings,
      text,
      truncated: rawText.length > limit,
      scroll: {{
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        width: Math.round(scrollEl?.scrollWidth || 0),
        height: Math.round(scrollEl?.scrollHeight || 0),
        viewportWidth: Math.round(window.innerWidth || 0),
        viewportHeight: Math.round(window.innerHeight || 0),
      }},
    }};
  }})()"#
    )
}

/// The box of the corner brackets drawn around an element that was acted on. `payload` is JSON.
pub fn highlight_expression(payload: &str) -> String {
    format!(
        r#"(() => {{
    const p = {payload};
    const id = "__botkins_highlight_host__";
    let host = document.getElementById(id);
    if (host) host.remove();
    host = document.createElement("div");
    host.id = id;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const shadow = host.attachShadow({{ mode: "closed" }});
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
    if (p.label) {{
      const tag = document.createElement("span");
      tag.textContent = p.label;
      tag.style.cssText = "position:absolute;top:-18px;left:0;background:#f97316;color:#fff;font:600 10px/14px system-ui,sans-serif;padding:1px 5px;border-radius:3px;";
      box.appendChild(tag);
    }}
    shadow.appendChild(box);
    (document.documentElement || document.body)?.appendChild(host);
    setTimeout(() => {{ box.style.opacity = "0"; }}, 900);
    setTimeout(() => {{ if (host.isConnected) host.remove(); }}, 1250);
  }})()"#
    )
}

/// The element's box, for the case that the browser can't tell it from the node.
pub const RECT_FUNCTION: &str = r"function() {
            const r = this.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          }";

/// A text as a string literal of the page's language.
pub fn literal(text: &str) -> String {
    js::quoted(text)
}

/// Reads whether the secure fill still holds a secret in the page, and where the page is. Runs in
/// the isolated world with `{docToken}`. This is `secretStatusIsolatedFn` of `secure-fill-dom.mjs`,
/// copied word for word: the checkout package owns the original and must keep the two the same.
pub const SECRET_STATUS: &str = r##"function secretStatusIsolatedFn(payload) {
  const opts = payload && typeof payload === "object" ? payload : {};
  const expectedToken = typeof opts.docToken === "string" ? opts.docToken : null;
  const currentToken = globalThis.__botkinsDocToken || null;
  const sameDoc = !expectedToken || currentToken === expectedToken;
  const store = globalThis.__botkinsSecretElements;
  const refs = Array.isArray(globalThis.__botkinsSecretRefs) ? globalThis.__botkinsSecretRefs : [];

  if (!sameDoc || !store || !refs.length) {
    return {
      ok: true,
      sameDoc,
      active: false,
      hasVisibleSecret: false,
      origin: location.origin,
      url: location.href,
      docToken: currentToken,
    };
  }

  const getAttr = (el, name) => (el ? Element.prototype.getAttribute.call(el, name) : null);
  const tagNameGetter = Object.getOwnPropertyDescriptor(Element.prototype, "tagName")?.get;
  const tagOf = (el) => {
    if (!el) return "";
    return String(tagNameGetter ? tagNameGetter.call(el) : el.tagName || "").toLowerCase();
  };

  const kept = [];
  let active = false;
  let hasVisibleSecret = false;

  for (const ref of refs) {
    const el = typeof ref?.deref === "function" ? ref.deref() : null;
    if (!el || !el.isConnected) continue;
    const meta = store.get(el);
    if (!meta) continue;
    let val = "";
    try {
      val = String(el.value ?? "");
    } catch {}
    if (val.length === 0) {
      store.delete(el);
      continue;
    }
    kept.push(ref);
    active = true;
    const isMaskedPassword = tagOf(el) === "input" && (getAttr(el, "type") || "text").trim().toLowerCase() === "password";
    if (!isMaskedPassword) {
      hasVisibleSecret = true;
    }
  }
  globalThis.__botkinsSecretRefs = kept;

  return {
    ok: true,
    sameDoc: true,
    active,
    hasVisibleSecret,
    origin: location.origin,
    url: location.href,
    docToken: currentToken,
  };
}"##;

/// Whether an element (`this`-less: a selector, the active element, or a resolved node) is one the
/// secure fill holds. `isSecretElementIsolatedFn` of `secure-fill-dom.mjs`, copied word for word.
pub const IS_SECRET_ELEMENT: &str = r##"function isSecretElementIsolatedFn(payload, resolvedNode) {
  const store = globalThis.__botkinsSecretElements;
  if (!store) return false;
  const tagNameGetter = Object.getOwnPropertyDescriptor(Element.prototype, "tagName")?.get;
  const tagOf = (node) => {
    if (!node) return "";
    try {
      return String(tagNameGetter ? tagNameGetter.call(node) : node.tagName || "").toLowerCase();
    } catch {
      return "";
    }
  };
  const collectSameOriginDocs = (rootDoc) => {
    const docs = [];
    const seen = new Set();
    const visit = (doc, depth) => {
      if (!doc || seen.has(doc) || depth > 4 || docs.length >= 24) return;
      seen.add(doc);
      docs.push(doc);
      let frames = [];
      try {
        frames = doc.querySelectorAll("iframe, frame");
      } catch {}
      for (const frame of frames) {
        try {
          const childDoc = frame.contentDocument;
          if (childDoc && childDoc.defaultView?.location?.origin === location.origin) {
            visit(childDoc, depth + 1);
          }
        } catch {}
      }
    };
    visit(rootDoc, 0);
    return docs;
  };

  let el = resolvedNode || null;
  if (!el && payload && typeof payload.selector === "string" && payload.selector.trim()) {
    const sel = payload.selector.trim();
    for (const doc of collectSameOriginDocs(document)) {
      try {
        const hit = doc.querySelector(sel);
        if (hit) {
          el = hit;
          break;
        }
      } catch {}
    }
  }
  if (!el && payload?.checkActiveElement) {
    let cur = document.activeElement;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (store.has(cur)) return true;
      const tag = tagOf(cur);
      if (tag === "iframe" || tag === "frame") {
        let next = null;
        try {
          const childDoc = cur.contentDocument;
          if (childDoc && childDoc.defaultView?.location?.origin === location.origin) {
            next = childDoc.activeElement;
          }
        } catch {}
        if (!next || next === cur) break;
        cur = next;
        continue;
      }
      if (cur.shadowRoot && cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur) {
        cur = cur.shadowRoot.activeElement;
        continue;
      }
      break;
    }
    el = cur;
  }
  return Boolean(el && store.has(el));
}"##;

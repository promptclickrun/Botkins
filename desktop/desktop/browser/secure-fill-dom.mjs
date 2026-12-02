// Shared isolated-world DOM engine for origin-safe secure form inspection, binding,
// filling, secret-element marking, and submission.
//
// Used by both `NativeBrowserEngine` (built-in Chromium via CDP) and `webviewer.mjs`
// (Electron side_pane_web). Every function exported for execution inside
// `Page.createIsolatedWorld` + `Runtime.callFunctionOn` is strictly self-contained with
// zero module-scope closures so `.toString()` serializes cleanly without ever interpolating
// secret values into JavaScript source strings.

export const SECURE_WORLD_NAME = "Botkins secure input";

export const SENSITIVE_FIELD_KINDS = new Set([
  "password",
  "secret",
  "code",
  "card-number",
  "card-expiry",
  "card-cvv",
  "id-number",
]);

/**
 * Self-contained isolated-world entry point for `inspect`, `bind`, `fill`, `fill_submit`,
 * and `secure_fill`.
 *
 * Signature: `(payload, ...resolvedNodes)`
 * - `payload` is passed as a structured CDP JSON argument (never interpolated into code).
 * - `resolvedNodes` are optional DOM Element handles resolved in the same isolated world
 *   from `backendNodeId` (`tab.refMap`) for `field.nodeIndex` and `submit.nodeIndex`.
 */
export function secureFillIsolatedFn(payload, ...resolvedNodes) {
  const opts = payload && typeof payload === "object" ? payload : {};
  const action = String(opts.action || "secure_fill");
  const allowLocalHttp = opts.allowLocalHttp === true;
  const requireVisible = opts.requireVisible === true;

  const isLocalHost = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  const isAllowedProtocol = (proto, host) => proto === "https:" || (allowLocalHttp && proto === "http:" && isLocalHost(host));

  if (requireVisible && document.visibilityState !== "visible") {
    return { ok: false, reason: "not_visible", secureCode: "not_visible" };
  }
  if (!isAllowedProtocol(location.protocol, location.hostname) || location.username || location.password) {
    return {
      ok: false,
      reason: "https_required",
      secureCode: "https_required",
      liveOrigin: location.origin,
      liveUrl: location.href,
    };
  }

  const liveOrigin = location.origin;
  const liveUrl = location.href;
  const expectedOrigin = typeof opts.expectedOrigin === "string" && opts.expectedOrigin
    ? opts.expectedOrigin
    : liveOrigin;

  if (liveOrigin !== expectedOrigin) {
    return {
      ok: false,
      reason: "origin_mismatch",
      secureCode: "origin_mismatch",
      liveOrigin,
      liveUrl,
    };
  }

  // Per-document isolated-world token: invalidated automatically on reload or navigation.
  if (action === "bind") {
    if (!globalThis.__botkinsDocToken) {
      globalThis.__botkinsDocToken = crypto.randomUUID();
    }
    return {
      ok: true,
      url: liveUrl,
      origin: liveOrigin,
      token: globalThis.__botkinsDocToken,
      docToken: globalThis.__botkinsDocToken,
    };
  }

  if (opts.docToken && globalThis.__botkinsDocToken && globalThis.__botkinsDocToken !== opts.docToken) {
    return {
      ok: false,
      reason: "origin_mismatch",
      secureCode: "origin_mismatch",
      liveOrigin,
      liveUrl,
    };
  }
  if (opts.docToken && !globalThis.__botkinsDocToken) {
    return {
      ok: false,
      reason: "origin_mismatch",
      secureCode: "origin_mismatch",
      liveOrigin,
      liveUrl,
    };
  }
  if (!globalThis.__botkinsDocToken) {
    globalThis.__botkinsDocToken = crypto.randomUUID();
  }
  const docToken = globalThis.__botkinsDocToken;

  // Prototype-safe DOM helpers resistant to DOM clobbering (e.g. <input name="action">).
  const getAttr = (el, name) => (el ? Element.prototype.getAttribute.call(el, name) : null);
  const hasAttr = (el, name) => Boolean(el && Element.prototype.hasAttribute.call(el, name));
  const tagNameGetter = Object.getOwnPropertyDescriptor(Element.prototype, "tagName")?.get;
  const tagOf = (el) => {
    if (!el) return "";
    return String(tagNameGetter ? tagNameGetter.call(el) : el.tagName || "").toLowerCase();
  };
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    try {
      if (typeof el.checkVisibility === "function") {
        return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }
    } catch {}
    try {
      const win = el.ownerDocument?.defaultView || window;
      const cs = win.getComputedStyle(el);
      if (!cs || cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return true;
    }
  };

  const getForm = (el) => {
    if (!el) return null;
    const elDoc = el.ownerDocument || document;
    if (hasAttr(el, "form")) {
      const formId = getAttr(el, "form");
      if (!formId) return null;
      const byId = elDoc.getElementById(formId);
      return byId && tagOf(byId) === "form" ? byId : null;
    }
    const tag = tagOf(el);
    const proto = tag === "input" ? HTMLInputElement.prototype
      : tag === "button" ? HTMLButtonElement.prototype
      : tag === "textarea" ? HTMLTextAreaElement.prototype
      : tag === "select" ? HTMLSelectElement.prototype
      : null;
    const getter = proto ? Object.getOwnPropertyDescriptor(proto, "form")?.get : null;
    if (getter) {
      try {
        const own = getter.call(el);
        if (own && tagOf(own) === "form") return own;
      } catch {}
    }
    const closest = Element.prototype.closest.call(el, "form");
    return closest && tagOf(closest) === "form" ? closest : null;
  };

  const isSubmitControl = (el) => {
    const tag = tagOf(el);
    if (tag === "button") {
      const t = (getAttr(el, "type") || "").trim().toLowerCase();
      return !t || (t !== "button" && t !== "reset");
    }
    if (tag === "input") {
      const t = (getAttr(el, "type") || "").trim().toLowerCase();
      return t === "submit" || t === "image";
    }
    return false;
  };

  const isApprovedDest = (rawAttr, elDoc) => {
    try {
      const doc = elDoc || document;
      const trimmed = rawAttr === null || rawAttr === undefined ? "" : String(rawAttr).trim();
      // Per HTML spec, missing or empty action/formaction submits to document URL (ignoring <base href>).
      const resolved = trimmed
        ? new URL(trimmed, doc.baseURI || doc.URL || location.href)
        : new URL(doc.URL || location.href);
      return isAllowedProtocol(resolved.protocol, resolved.hostname) &&
        !resolved.username &&
        !resolved.password &&
        resolved.origin === expectedOrigin;
    } catch {
      return false;
    }
  };

  const associatedSubmitters = (form) => {
    const elDoc = form?.ownerDocument || document;
    const list = [];
    const seen = new Set();
    for (const el of elDoc.querySelectorAll("button, input")) {
      if (!isSubmitControl(el)) continue;
      if (getForm(el) === form && !seen.has(el)) {
        seen.add(el);
        list.push(el);
      }
    }
    return list;
  };

  const validateFormDestination = (form, elDoc) => {
    if (!form) return isApprovedDest(null, elDoc);
    if (!isApprovedDest(getAttr(form, "action"), form.ownerDocument || elDoc)) return false;
    for (const submitter of associatedSubmitters(form)) {
      if (hasAttr(submitter, "formaction") && !isApprovedDest(getAttr(submitter, "formaction"), submitter.ownerDocument || elDoc)) {
        return false;
      }
    }
    return true;
  };

  const validateSubmitTarget = (target) => {
    if (!target) return false;
    const elDoc = target.ownerDocument || document;
    const tag = tagOf(target);
    if (tag === "a" || tag === "area") return false;
    if (hasAttr(target, "formaction") && !isApprovedDest(getAttr(target, "formaction"), elDoc)) return false;
    if (hasAttr(target, "form")) {
      const targetForm = getForm(target);
      if (!targetForm || !validateFormDestination(targetForm, elDoc)) return false;
    } else {
      const targetForm = getForm(target);
      if (targetForm && !validateFormDestination(targetForm, elDoc)) return false;
    }
    return true;
  };

  // Collect accessible same-origin documents (top document + same-origin iframes).
  const collectDocs = (rootDoc, depth = 0, out = []) => {
    if (!rootDoc || depth > 4) return out;
    out.push(rootDoc);
    try {
      for (const frame of rootDoc.querySelectorAll("iframe, frame")) {
        try {
          const childDoc = frame.contentDocument;
          if (!childDoc || !childDoc.location) continue;
          if (childDoc.location.origin !== expectedOrigin) continue;
          if (!isAllowedProtocol(childDoc.location.protocol, childDoc.location.hostname)) continue;
          collectDocs(childDoc, depth + 1, out);
        } catch {}
      }
    } catch {}
    return out;
  };
  const docs = collectDocs(document);

  const KEY_RE = /^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$/;
  const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const isValidKey = (k) => typeof k === "string" && KEY_RE.test(k) && !(k in Object.prototype) && !PROTO_KEYS.has(k);
  const AC_MODIFIERS = new Set(["on", "off", "webauthn", "shipping", "billing", "home", "work", "mobile", "fax", "pager"]);
  const parseAutocomplete = (raw) => {
    if (!raw) return "";
    const tokens = String(raw).trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i];
      if (tok.startsWith("section-") || AC_MODIFIERS.has(tok)) continue;
      return isValidKey(tok) ? tok : "";
    }
    return "";
  };

  const SUPPORTED_TYPES = new Set(["text", "email", "password", "tel", "search", "number", "date", "month"]);
  const PASSWORD_KEYS = new Set(["password", "current-password", "new-password", "pass", "passwd", "session_password"]);
  const USERNAME_KEYS = new Set(["username", "email", "login", "session_key"]);
  const USERNAME_NAME_RE = /^(?:user(?:name|_?id)?|e?-?mail|login(?:_?(?:id|field|name))?|identifier|session_key|account(?:_?name)?|handle)$/i;
  const OTP_KEYS = new Set(["otp", "totp", "code", "one-time-code"]);
  const STEP_1_HINT = "No password input visible; submit/continue then fill password.";
  const SENSITIVE_KINDS = new Set(["password", "secret", "code", "card-number", "card-expiry", "card-cvv", "id-number"]);
  const isSensitiveKind = (kind) => {
    const k = String(kind || "").toLowerCase();
    return SENSITIVE_KINDS.has(k) || k.startsWith("card-") || k.startsWith("id-");
  };
  const FORMLESS_SUBMIT_RE = /^(sign\s*in|log\s*in|login|continue|next|submit|verify)$/i;

  const describeControl = (input) => {
    if (!input || input.nodeType !== 1) return null;
    const tag = tagOf(input);
    if (tag !== "input" && tag !== "textarea" && tag !== "select") return null;
    const isTextarea = tag === "textarea";
    const isSelect = tag === "select";
    const inputType = isTextarea ? "textarea" : isSelect ? "select" : (getAttr(input, "type") || "text").trim().toLowerCase();
    if (input.disabled || input.readOnly || !isVisible(input)) return null;
    if (!isTextarea && !isSelect && !SUPPORTED_TYPES.has(inputType)) return null;
    const rawName = (getAttr(input, "name") || "").trim();
    const rawId = (getAttr(input, "id") || "").trim();
    const name = isValidKey(rawName) ? rawName : "";
    const id = isValidKey(rawId) ? rawId : "";
    const cleanId = id && !id.startsWith("_") ? id : "";
    const autocomplete = parseAutocomplete(getAttr(input, "autocomplete"));
    return { input, tag, inputType, name, rawName, id, rawId, cleanId, autocomplete };
  };

  const candidates = [];
  for (const doc of docs) {
    for (const input of doc.querySelectorAll("input, textarea, select")) {
      const desc = describeControl(input);
      if (desc) candidates.push(desc);
    }
  }

  const indexUnique = (extractor) => {
    const map = new Map();
    for (const c of candidates) {
      const k = extractor(c);
      if (!k) continue;
      map.set(k, map.has(k) ? null : c);
    }
    return map;
  };
  const byName = indexUnique((c) => c.name || c.rawName);
  const byId = indexUnique((c) => c.id || c.rawId);
  const byAutocomplete = indexUnique((c) => c.autocomplete);
  const byType = indexUnique((c) => c.inputType);

  if (action === "inspect") {
    const inspectedMap = new Map();
    for (const c of candidates) {
      const primary = c.name || c.cleanId || c.autocomplete || c.id || (byType.get(c.inputType) === c ? c.inputType : "");
      if (!primary) continue;
      inspectedMap.set(primary, inspectedMap.has(primary) ? null : c);
    }
    const buttons = [];
    for (const doc of docs) {
      for (const btn of doc.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')) {
        if (btn.disabled || !isVisible(btn)) continue;
        const label = String(btn.innerText || btn.value || getAttr(btn, "aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        if (!label) continue;
        const btnId = getAttr(btn, "id");
        const btnName = getAttr(btn, "name");
        const selector = btnId ? "#" + CSS.escape(btnId) : btnName ? `${tagOf(btn)}[name="${CSS.escape(btnName)}"]` : undefined;
        buttons.push({
          text: label,
          ...(selector && { selector }),
          type: (getAttr(btn, "type") || getAttr(btn, "role") || "button").toLowerCase(),
        });
        if (buttons.length >= 32) break;
      }
      if (buttons.length >= 32) break;
    }
    return {
      url: location.origin + location.pathname,
      origin: liveOrigin,
      fields: [...inspectedMap].filter(([, c]) => c).slice(0, 64).map(([key, c]) => ({
        key,
        type: c.inputType,
        ...(c.autocomplete && { autocomplete: c.autocomplete }),
      })),
      ...(buttons.length > 0 && { buttons }),
    };
  }

  // Secret-element WeakMap + WeakRef tracker in isolated world.
  const ensureSecretStore = () => {
    if (!globalThis.__botkinsSecretElements) {
      try {
        Object.defineProperty(globalThis, "__botkinsSecretElements", {
          value: new WeakMap(),
          configurable: true,
          enumerable: false,
          writable: true,
        });
      } catch {
        globalThis.__botkinsSecretElements = new WeakMap();
      }
    }
    if (!Array.isArray(globalThis.__botkinsSecretRefs)) {
      try {
        Object.defineProperty(globalThis, "__botkinsSecretRefs", {
          value: [],
          configurable: true,
          enumerable: false,
          writable: true,
        });
      } catch {
        globalThis.__botkinsSecretRefs = [];
      }
    }
    return globalThis.__botkinsSecretElements;
  };

  const markSecretElement = (el, kind) => {
    const store = ensureSecretStore();
    const isPassword = tagOf(el) === "input" && (getAttr(el, "type") || "text").trim().toLowerCase() === "password";
    const meta = {
      kind: String(kind || (isPassword ? "password" : "secret")),
      wasPassword: isPassword,
      filledAt: Date.now(),
    };
    const alreadyMarked = store.has(el);
    store.set(el, meta);
    if (!alreadyMarked && typeof WeakRef === "function") {
      globalThis.__botkinsSecretRefs.push(new WeakRef(el));
    }
  };

  const setNativeValue = (input, val) => {
    const tag = tagOf(input);
    const prev = input.value;
    if (tag === "select") {
      const options = [...(input.options || [])];
      const needle = String(val ?? "").trim().toLowerCase();
      const match =
        options.find((o) => String(o.value ?? "") === String(val ?? "")) ||
        options.find((o) => String(o.value ?? "").trim().toLowerCase() === needle) ||
        options.find((o) => String(o.text ?? "").trim().toLowerCase() === needle) ||
        options.find((o) => /^\d+$/.test(needle) && /^\d+$/.test(String(o.value ?? "").trim()) && Number(o.value) === Number(needle));
      if (!match || match.disabled) return false;
      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      if (desc && typeof desc.set === "function") desc.set.call(input, match.value);
      else input.value = match.value;
      match.selected = true;
      return true;
    }
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.set === "function") desc.set.call(input, val);
    else input.value = val;
    if (input._valueTracker && typeof input._valueTracker.setValue === "function") {
      try {
        input._valueTracker.setValue(prev);
      } catch {}
    }
    return true;
  };

  const dispatchInputEvents = (input, { blur = true } = {}) => {
    const elWin = input.ownerDocument?.defaultView || window;
    try {
      const bi = typeof elWin.InputEvent === "function"
        ? new elWin.InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText" })
        : new elWin.Event("beforeinput", { bubbles: true, cancelable: true, composed: true });
      input.dispatchEvent(bi);
    } catch {}
    try {
      input.dispatchEvent(new elWin.Event("input", { bubbles: true, composed: true }));
    } catch {}
    try {
      input.dispatchEvent(new elWin.Event("change", { bubbles: true, composed: true }));
    } catch {}
    if (blur) {
      try {
        const bl = typeof elWin.FocusEvent === "function"
          ? new elWin.FocusEvent("blur", { bubbles: false, composed: true })
          : new elWin.Event("blur", { bubbles: false });
        input.dispatchEvent(bl);
      } catch {}
    }
  };

  const pickSingle = (list) => (list.length === 1 ? list[0] : null);
  const checkTypeSafety = (desc, field) => {
    const kind = String(field?.kind || "");
    if (kind === "password" && desc.inputType !== "password") {
      return { ok: false, secureCode: "password_type_mismatch" };
    }
    if ((kind === "code" || kind === "card-number" || kind === "card-cvv" || kind === "id-number") && desc.tag === "select") {
      return { ok: false, secureCode: "type_mismatch" };
    }
    return { ok: true };
  };

  const resolveFieldCandidate = (field, used) => {
    // 1. Resolved DOM node from `ref` (via tab.refMap -> backendNodeId -> isolated world node).
    if (typeof field?.nodeIndex === "number" && field.nodeIndex >= 0 && field.nodeIndex < resolvedNodes.length) {
      const el = resolvedNodes[field.nodeIndex];
      const desc = describeControl(el);
      if (!desc || used.has(desc.input)) return { candidate: null };
      const safe = checkTypeSafety(desc, field);
      if (!safe.ok) return { error: safe };
      return { candidate: desc };
    }

    // 2. Explicit CSS selector.
    if (typeof field?.selector === "string" && field.selector.trim()) {
      for (const doc of docs) {
        let el = null;
        try {
          el = doc.querySelector(field.selector.trim());
        } catch {}
        if (!el) continue;
        const desc = describeControl(el);
        if (!desc || used.has(desc.input)) return { candidate: null };
        const safe = checkTypeSafety(desc, field);
        if (!safe.ok) return { error: safe };
        return { candidate: desc };
      }
      return { candidate: null };
    }

    const explicitName = typeof field?.name === "string" ? field.name.trim() : "";
    const explicitId = typeof field?.id === "string" ? field.id.trim() : "";
    const key = String(field?.key || explicitName || explicitId || "").trim();
    const lookupKey = explicitName || explicitId || key;
    const lower = lookupKey.toLowerCase();
    const wantsPassword = field?.kind === "password" || (field?.source === "value" && PASSWORD_KEYS.has(lower));

    const tryDirect = (c) => {
      if (!c || used.has(c.input)) return null;
      const safe = checkTypeSafety(c, field);
      if (!safe.ok) return { error: safe };
      return { candidate: c };
    };

    // 3. Explicit name, then key as name.
    if (explicitName && byName.has(explicitName)) {
      const r = tryDirect(byName.get(explicitName));
      if (r) return r;
    }
    if (explicitId && byId.has(explicitId)) {
      const r = tryDirect(byId.get(explicitId));
      if (r) return r;
    }
    if (lookupKey && byName.has(lookupKey)) {
      const r = tryDirect(byName.get(lookupKey));
      if (r) return r;
    }
    // 4. Key as id.
    if (lookupKey && byId.has(lookupKey)) {
      const r = tryDirect(byId.get(lookupKey));
      if (r) return r;
    }
    // 5. Autocomplete match.
    if (lower && byAutocomplete.has(lower)) {
      const r = tryDirect(byAutocomplete.get(lower));
      if (r) return r;
    }
    // 6. Semantic login aliases.
    if (PASSWORD_KEYS.has(lower)) {
      const byAc = pickSingle(candidates.filter((c) => !used.has(c.input) && c.inputType === "password" && (c.autocomplete === "current-password" || c.autocomplete === "new-password")));
      if (byAc) return { candidate: byAc };
      const byPwType = pickSingle(candidates.filter((c) => !used.has(c.input) && c.inputType === "password"));
      if (byPwType) return { candidate: byPwType };
      return { candidate: null };
    }
    if (USERNAME_KEYS.has(lower)) {
      const byAc = pickSingle(candidates.filter((c) => !used.has(c.input) && c.inputType !== "password" && (c.autocomplete === "username" || c.autocomplete === "email")));
      if (byAc) return { candidate: byAc };
      const byEmailType = pickSingle(candidates.filter((c) => !used.has(c.input) && c.inputType === "email"));
      if (byEmailType) return { candidate: byEmailType };
      return { candidate: null };
    }
    if (OTP_KEYS.has(lower)) {
      const byAc = pickSingle(candidates.filter((c) => !used.has(c.input) && c.autocomplete === "one-time-code"));
      if (byAc) return { candidate: byAc };
      return { candidate: null };
    }
    // 7. Unambiguous input type.
    if (lower && byType.has(lower)) {
      const r = tryDirect(byType.get(lower));
      if (r) return r;
    }
    if (wantsPassword) {
      const byPwType = pickSingle(candidates.filter((c) => !used.has(c.input) && c.inputType === "password"));
      if (byPwType) return { candidate: byPwType };
    }
    return { candidate: null };
  };

  const getAvailableFieldKeys = () => {
    const keys = [];
    const seen = new Set();
    for (const c of candidates) {
      const primary = c.name || c.cleanId || c.autocomplete || c.id || (byType.get(c.inputType) === c ? c.inputType : "");
      if (primary && !seen.has(primary)) {
        seen.add(primary);
        keys.push(primary);
      }
    }
    return keys.slice(0, 64);
  };

  const isMasqueradingPassword = (c) => {
    if (!c || c.inputType === "password") return false;
    const n = (c.name || c.rawName || "").toLowerCase();
    const idLower = (c.id || c.rawId || "").toLowerCase();
    return (
      PASSWORD_KEYS.has(n) ||
      PASSWORD_KEYS.has(idLower) ||
      c.autocomplete === "current-password" ||
      c.autocomplete === "new-password"
    );
  };

  const fields = Array.isArray(opts.fields) ? opts.fields : [];
  const strictAllFields = opts.strictAllFields === true;
  const autoMap = opts.autoMap === true;
  const selected = [];
  const missing = [];
  const usedInputs = new Set();
  let stepHint;

  if (autoMap) {
    const validFields = fields.filter((f) => typeof f?.value === "string");
    const totpField = validFields.find((f) => f.source === "totp" || f.kind === "code");
    const usernameField = validFields.find((f) => f.source === "username");
    const passwordField = validFields.find((f) => f.source === "value");

    if (totpField) {
      const otpMatches = candidates.filter((c) => c.tag !== "select" && c.autocomplete === "one-time-code");
      if (otpMatches.length > 1) {
        return {
          ok: false,
          reason: "ambiguous_field",
          secureCode: "ambiguous_field",
          ambiguousRole: "totp",
          availableFieldKeys: getAvailableFieldKeys(),
          filled: [],
          missing: [String(totpField.key || "totp")],
          docToken,
        };
      }
      if (otpMatches.length === 0) {
        return {
          ok: false,
          reason: "no_matching_field",
          secureCode: "no_matching_field",
          availableFieldKeys: getAvailableFieldKeys(),
          filled: [],
          missing: [String(totpField.key || "totp")],
          docToken,
        };
      }
      usedInputs.add(otpMatches[0].input);
      selected.push({ field: totpField, fieldId: String(totpField.key || "totp"), candidate: otpMatches[0] });
    } else {
      const pwMatches = candidates.filter((c) => c.inputType === "password");
      const masqueradePw = candidates.filter((c) => isMasqueradingPassword(c));

      if (passwordField) {
        if (pwMatches.length > 1) {
          return {
            ok: false,
            reason: "ambiguous_field",
            secureCode: "ambiguous_field",
            ambiguousRole: "password",
            availableFieldKeys: getAvailableFieldKeys(),
            filled: [],
            missing: [String(passwordField.key || "password")],
            docToken,
          };
        }
        if (pwMatches.length === 0 && masqueradePw.length > 0) {
          return {
            ok: false,
            reason: "password_type_mismatch",
            secureCode: "password_type_mismatch",
            availableFieldKeys: getAvailableFieldKeys(),
            filled: [],
            missing: [String(passwordField.key || "password")],
            docToken,
          };
        }
      }

      const matchedPw = pwMatches.length === 1 ? pwMatches[0] : null;
      let matchedUser = null;

      if (usernameField) {
        const allUserPool = candidates.filter(
          (c) =>
            c.inputType !== "password" &&
            c.tag !== "select" &&
            c.tag !== "textarea" &&
            c.autocomplete !== "one-time-code" &&
            !isMasqueradingPassword(c) &&
            (c.inputType === "email" || c.inputType === "text" || c.inputType === "tel"),
        );
        const pwForm = matchedPw ? getForm(matchedPw.input) : null;
        const formPool = pwForm ? allUserPool.filter((c) => getForm(c.input) === pwForm) : [];
        const pool = formPool.length > 0 ? formPool : allUserPool;

        const tiers = [
          pool.filter((c) => c.autocomplete === "username" || c.autocomplete === "email"),
          pool.filter((c) => c.inputType === "email"),
          pool.filter(
            (c) =>
              USERNAME_NAME_RE.test(c.name || c.rawName || "") ||
              USERNAME_NAME_RE.test(c.id || c.rawId || ""),
          ),
          // Allow an unnamed text fallback only when it is the sole text input inside matchedPw's own <form>.
          ...(formPool.length === 1 ? [formPool] : []),
        ];
        for (const matches of tiers) {
          if (matches.length === 0) continue;
          if (matches.length > 1) {
            return {
              ok: false,
              reason: "ambiguous_field",
              secureCode: "ambiguous_field",
              ambiguousRole: "username",
              availableFieldKeys: getAvailableFieldKeys(),
              filled: [],
              missing: [String(usernameField.key || "username")],
              docToken,
            };
          }
          matchedUser = matches[0];
          break;
        }
      }

      if (matchedUser) {
        usedInputs.add(matchedUser.input);
        selected.push({ field: usernameField, fieldId: String(usernameField.key || "username"), candidate: matchedUser });
      }
      if (matchedPw && passwordField) {
        usedInputs.add(matchedPw.input);
        selected.push({ field: passwordField, fieldId: String(passwordField.key || "password"), candidate: matchedPw });
      } else if (matchedUser && !matchedPw && passwordField) {
        stepHint = STEP_1_HINT;
      } else if (!matchedUser && !matchedPw) {
        return {
          ok: false,
          reason: "no_matching_field",
          secureCode: "no_matching_field",
          availableFieldKeys: getAvailableFieldKeys(),
          filled: [],
          missing: validFields.map((f) => String(f.key || f.source || "")),
          docToken,
        };
      }
    }
  } else {
    for (const field of fields) {
      if (typeof field?.value !== "string") continue;
      const fieldId = String(field.key || field.name || field.id || field.ref || field.selector || "");
      if (field.autoMap === true && (field.source === "totp" || field.kind === "code")) {
        const otpMatches = candidates.filter((c) => !usedInputs.has(c.input) && c.tag !== "select" && c.autocomplete === "one-time-code");
        if (otpMatches.length > 1) {
          return {
            ok: false,
            reason: "ambiguous_field",
            secureCode: "ambiguous_field",
            ambiguousRole: "totp",
            availableFieldKeys: getAvailableFieldKeys(),
            filled: [],
            missing: [fieldId || "totp"],
            docToken,
          };
        }
        if (otpMatches.length === 0) {
          if (strictAllFields) return { ok: false, reason: "unavailable", filled: [], missing: [fieldId || "totp"], docToken };
          missing.push(fieldId || "totp");
          continue;
        }
        usedInputs.add(otpMatches[0].input);
        selected.push({ field, fieldId: fieldId || "totp", candidate: otpMatches[0] });
        continue;
      }
      const res = resolveFieldCandidate(field, usedInputs);
      if (res.error) {
        return {
          ok: false,
          reason: res.error.secureCode,
          secureCode: res.error.secureCode,
          filled: [],
          missing: fields.map((f) => String(f.key || f.name || "")),
          docToken,
        };
      }
      if (!res.candidate) {
        if (strictAllFields) {
          return { ok: false, reason: "unavailable", filled: [], missing: [fieldId], docToken };
        }
        missing.push(fieldId);
        continue;
      }
      usedInputs.add(res.candidate.input);
      selected.push({ field, fieldId, candidate: res.candidate });
    }
  }

  // PRE-FILL DOM CHECKS: refuse BEFORE writing any secret if any resolved input's <form action>
  // or associated submitter's `formaction` points outside `expectedOrigin`.
  for (const { candidate } of selected) {
    const elDoc = candidate.input.ownerDocument || document;
    if (hasAttr(candidate.input, "form") && !getForm(candidate.input)) {
      return {
        ok: false,
        reason: "destination-denied",
        secureCode: "cross_site_action",
        submitRefused: "cross_site_action",
        filled: [],
        missing,
        docToken,
      };
    }
    const form = getForm(candidate.input);
    if (!validateFormDestination(form, elDoc)) {
      return {
        ok: false,
        reason: "destination-denied",
        secureCode: "cross_site_action",
        submitRefused: "cross_site_action",
        filled: [],
        missing,
        docToken,
      };
    }
  }

  const wantsSubmit = action === "fill_submit" || Boolean(opts.submit);
  const allowFormlessSubmit = opts.allowFormlessSubmit === true;

  const resolveSubmit = () => {
    const sub = opts.submit && typeof opts.submit === "object" ? opts.submit : {};
    if (typeof sub.nodeIndex === "number" && sub.nodeIndex >= 0 && sub.nodeIndex < resolvedNodes.length) {
      const target = resolvedNodes[sub.nodeIndex];
      if (!target || target.disabled || !target.isConnected) return { ok: false, reason: "unavailable" };
      if (!validateSubmitTarget(target)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
      const targetForm = getForm(target);
      if (!targetForm && !allowFormlessSubmit) return { ok: false, reason: "formless", submitRefused: "formless" };
      return { ok: true, kind: "click", target };
    }
    if (typeof sub.selector === "string" && sub.selector.trim()) {
      let target = null;
      for (const doc of docs) {
        try {
          target = doc.querySelector(sub.selector.trim());
        } catch {}
        if (target) break;
      }
      if (!target || target.disabled) return { ok: false, reason: "unavailable" };
      if (!validateSubmitTarget(target)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
      const targetForm = getForm(target);
      if (!targetForm && !allowFormlessSubmit) return { ok: false, reason: "formless", submitRefused: "formless" };
      return { ok: true, kind: "click", target };
    }
    if (typeof sub.buttonText === "string" && sub.buttonText.trim()) {
      const needle = sub.buttonText.replace(/\s+/g, " ").trim().toLowerCase();
      let exact = null;
      let partial = null;
      for (const doc of docs) {
        for (const btn of doc.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')) {
          if (btn.disabled || !isVisible(btn)) continue;
          const lbl = String(btn.innerText || btn.value || getAttr(btn, "aria-label") || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (!lbl) continue;
          if (lbl === needle) {
            exact = btn;
            break;
          }
          if (!partial && lbl.includes(needle)) partial = btn;
        }
        if (exact) break;
      }
      const target = exact || partial;
      if (!target) return { ok: false, reason: "unavailable" };
      if (!validateSubmitTarget(target)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
      const targetForm = getForm(target);
      if (!targetForm && !allowFormlessSubmit) return { ok: false, reason: "formless", submitRefused: "formless" };
      return { ok: true, kind: "click", target };
    }
    if (selected.length > 0) {
      const last = selected[selected.length - 1].candidate.input;
      const elDoc = last.ownerDocument || document;
      const form = getForm(last);
      if (sub.pressEnter === true) {
        if (!form && !allowFormlessSubmit) return { ok: false, reason: "formless", submitRefused: "formless" };
        if (form && !validateFormDestination(form, elDoc)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
        return { ok: true, kind: "enter", target: last };
      }
      if (!form) {
        if (!allowFormlessSubmit) return { ok: false, reason: "formless", submitRefused: "formless" };
        const visibleSubmitters = [...elDoc.querySelectorAll('button, input[type="submit"]')]
          .filter((btn) => !btn.disabled && isVisible(btn) && isSubmitControl(btn) && !getForm(btn));
        if (visibleSubmitters.length === 1) {
          const target = visibleSubmitters[0];
          if (!validateSubmitTarget(target)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
          return { ok: true, kind: "click", target };
        }
        const signInButtons = [...elDoc.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')]
          .filter((btn) => {
            if (btn.disabled || !isVisible(btn) || getForm(btn)) return false;
            const lbl = String(btn.innerText || btn.value || getAttr(btn, "aria-label") || "").replace(/\s+/g, " ").trim();
            return FORMLESS_SUBMIT_RE.test(lbl);
          });
        if (signInButtons.length === 1) {
          const target = signInButtons[0];
          if (!validateSubmitTarget(target)) return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
          return { ok: true, kind: "click", target };
        }
        return { ok: true, kind: "enter", target: last };
      }
      if (!validateFormDestination(form, elDoc)) {
        return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
      }
      const defaultSubmitter = associatedSubmitters(form).find((el) => !el.disabled && isVisible(el)) ||
        associatedSubmitters(form).find((el) => !el.disabled) ||
        null;
      if (defaultSubmitter && !validateSubmitTarget(defaultSubmitter)) {
        return { ok: false, reason: "destination-denied", secureCode: "cross_site_action" };
      }
      return { ok: true, kind: "form", form, defaultSubmitter };
    }
    return { ok: false, reason: "unavailable" };
  };

  if (wantsSubmit) {
    const preSubmit = resolveSubmit();
    if (!preSubmit.ok) {
      if (preSubmit.reason === "destination-denied") {
        return {
          ok: false,
          reason: "destination-denied",
          secureCode: "cross_site_action",
          submitRefused: "cross_site_action",
          filled: [],
          missing,
          docToken,
        };
      }
      if (strictAllFields && preSubmit.reason === "unavailable") {
        return { ok: false, reason: "unavailable", filled: [], missing, docToken };
      }
      // For `formless` when !allowFormlessSubmit: fill fields and report submitRefused: "formless" (per PR #504).
    }
  }

  // Write values via native prototype setters + React _valueTracker reset + mark sensitive elements.
  const filled = [];
  let hasSecret = false;
  let hasVisibleSecret = false;
  for (const { field, fieldId, candidate } of selected) {
    const isSensitive = candidate.inputType === "password" || isSensitiveKind(field.kind);
    if (isSensitive) {
      markSecretElement(candidate.input, field.kind || (candidate.inputType === "password" ? "password" : "secret"));
      hasSecret = true;
      if (candidate.inputType !== "password" && String(field.value || "").length > 0) {
        hasVisibleSecret = true;
      }
    }
    if (setNativeValue(candidate.input, field.value) === false) {
      if (strictAllFields) return { ok: false, reason: "unavailable", filled, missing, docToken };
      missing.push(fieldId);
      continue;
    }
    filled.push(fieldId);
  }

  for (let i = 0; i < selected.length; i++) {
    const { candidate } = selected[i];
    const isLast = i === selected.length - 1;
    dispatchInputEvents(candidate.input, { blur: !(wantsSubmit && isLast) });
  }

  let submitted = false;
  let submitRefused;
  if (wantsSubmit && filled.length > 0) {
    // Re-verify document origin, token, and form destinations immediately before submitting.
    if (location.origin !== expectedOrigin || globalThis.__botkinsDocToken !== docToken) {
      submitRefused = "origin_changed";
    } else {
      let destOk = true;
      for (const { candidate } of selected) {
        if (!validateFormDestination(getForm(candidate.input), candidate.input.ownerDocument || document)) {
          destOk = false;
          break;
        }
      }
      if (!destOk) {
        submitRefused = "cross_site_action";
      } else {
        const resolved = resolveSubmit();
        if (!resolved.ok) {
          if (resolved.submitRefused) submitRefused = resolved.submitRefused;
          else if (resolved.reason === "destination-denied") submitRefused = "cross_site_action";
        } else if (resolved.kind === "click") {
          resolved.target.click();
          submitted = true;
        } else if (resolved.kind === "enter") {
          const elWin = resolved.target.ownerDocument?.defaultView || window;
          const enterInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
          resolved.target.focus();
          resolved.target.dispatchEvent(new elWin.KeyboardEvent("keydown", enterInit));
          resolved.target.dispatchEvent(new elWin.KeyboardEvent("keypress", { ...enterInit, charCode: 13 }));
          resolved.target.dispatchEvent(new elWin.KeyboardEvent("keyup", enterInit));
          submitted = true;
        } else if (resolved.kind === "form") {
          if (typeof resolved.form.requestSubmit === "function") {
            resolved.form.requestSubmit(resolved.defaultSubmitter || undefined);
          } else if (resolved.defaultSubmitter) {
            resolved.defaultSubmitter.click();
          } else {
            HTMLFormElement.prototype.submit.call(resolved.form);
          }
          submitted = true;
        }
      }
    }
  }

  return {
    ok: true,
    filled,
    missing,
    submitted,
    ...(submitRefused && { submitRefused }),
    ...(stepHint && { stepHint }),
    hasSecret,
    hasVisibleSecret,
    docToken,
    origin: liveOrigin,
    url: liveUrl,
  };
}

/**
 * Self-contained isolated-world probe to inspect live secret lock state on the current document.
 * Also prunes dead/disconnected/cleared WeakRefs so SPA route or form resets auto-unlock cleanly.
 */
export function secretStatusIsolatedFn(payload) {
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
}

/**
 * Self-contained isolated-world check for whether a target element (either `this`, a resolved
 * DOM node, a CSS selector, or `document.activeElement`) is marked in `__botkinsSecretElements`.
 */
export function isSecretElementIsolatedFn(payload, resolvedNode) {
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
}

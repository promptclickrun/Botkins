function secretStatusIsolatedFn(payload) {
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
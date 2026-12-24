function isSecretElementIsolatedFn(payload, resolvedNode) {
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
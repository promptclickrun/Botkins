async function runDocumentShopCheckout({ origin, href, operation, argsJson, expected }) {
  const doc = document;
  const mc = doc?.modelContext;
  if (this !== doc || window !== window.top) return { ok: false, code: "checkout_changed" };
  if (typeof mc?.getTools !== "function" || typeof mc?.executeTool !== "function") {
    return { ok: false, code: "webmcp_unavailable" };
  }
  const sameOriginDoc = () =>
    document === doc && doc.modelContext === mc && !doc.prerendering &&
    window === window.top && globalThis.origin === origin && location.origin === origin;
  const exactDoc = () => sameOriginDoc() && location.href === href;
  if (!exactDoc()) return { ok: false, code: "checkout_changed" };

  // Support both Chromium `source` and Chromium 156+ `window` descriptors; reject contradictions.
  const local = (tool, name) =>
    Boolean(tool) && typeof tool === "object" && tool.name === name && tool.origin === origin &&
    (tool.window === window || tool.source === window) &&
    (!("window" in tool) || tool.window === window) &&
    (!("source" in tool) || tool.source === window);

  const decode = (raw) => {
    if (raw === null) return { navigated: true, value: null };
    let parsed = raw;
    if (typeof parsed === "string") {
      try { parsed = JSON.parse(parsed); } catch { return { invalid: true }; }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { invalid: true };
    if (parsed.ucp && typeof parsed.ucp === "object") return { value: parsed };
    if (parsed.structuredContent && typeof parsed.structuredContent === "object" && parsed.structuredContent.ucp) {
      return { value: parsed.structuredContent };
    }
    if (Array.isArray(parsed.content) && parsed.content[0]?.type === "text" && typeof parsed.content[0].text === "string") {
      try {
        const inner = JSON.parse(parsed.content[0].text);
        if (inner && typeof inner === "object" && !Array.isArray(inner) && inner.ucp) return { value: inner };
      } catch {
        return { invalid: true };
      }
    }
    return { invalid: true };
  };

  const deepEqual = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  };

  let toolsChanged = false;
  const onToolChange = () => { toolsChanged = true; };
  const canListen = typeof mc.addEventListener === "function" && typeof mc.removeEventListener === "function";
  if (canListen) mc.addEventListener("toolchange", onToolChange);

  let dispatchedComplete = false;
  try {
    const tools = await mc.getTools();
    if (!exactDoc() || !Array.isArray(tools)) return { ok: false, code: "checkout_changed" };

    const pickOne = (name) => {
      const matches = tools.filter((t) => local(t, name));
      if (matches.length === 0) return { error: "tool_unavailable" };
      if (matches.length > 1) return { error: "ambiguous_tool" };
      return { tool: matches[0] };
    };

    if (operation !== "complete_checkout") {
      const picked = pickOne(operation);
      if (picked.error) return { ok: false, code: picked.error };
      if (toolsChanged || !exactDoc() || !local(picked.tool, operation)) {
        return { ok: false, code: "checkout_changed" };
      }
      const raw = await mc.executeTool(picked.tool, argsJson);
      const decoded = decode(raw);
      if (decoded.navigated) return { ok: false, code: "navigated", navigated: true };
      if (decoded.invalid) return { ok: false, code: "invalid_response" };
      const stillValid = operation === "get_checkout" ? exactDoc() : sameOriginDoc();
      if (!stillValid) return { ok: false, code: "checkout_changed" };
      return { ok: true, value: decoded.value, href: location.href };
    }

    const getPicked = pickOne("get_checkout");
    if (getPicked.error) return { ok: false, code: getPicked.error };
    const completePicked = pickOne("complete_checkout");
    if (completePicked.error) return { ok: false, code: completePicked.error };
    const navMatches = tools.filter((t) => local(t, "navigate_checkout"));
    if (navMatches.length > 1) return { ok: false, code: "ambiguous_tool" };
    const hasNavigateTool = navMatches.length === 1;

    if (toolsChanged || !exactDoc() || !local(getPicked.tool, "get_checkout")) {
      return { ok: false, code: "checkout_changed" };
    }
    const rawCurrent = await mc.executeTool(getPicked.tool, "{}");
    if (!exactDoc() || toolsChanged) return { ok: false, code: "checkout_changed" };
    const currentDecoded = decode(rawCurrent);
    if (currentDecoded.navigated) return { ok: false, code: "checkout_changed" };
    if (currentDecoded.invalid) return { ok: false, code: "invalid_response" };
    const current = currentDecoded.value;
    if (current.ucp?.status === "error") return { ok: true, value: current, dispatched: false };
    if (current.ucp?.status !== "success") return { ok: false, code: "invalid_response" };

    if (hasNavigateTool || current.webmcp !== undefined) {
      const step = current.webmcp?.step;
      const validSteps = ["information", "shipping", "payment", "review"];
      if (!step || !Array.isArray(step.all) || !step.all.length ||
          !step.all.every((s) => validSteps.includes(s)) ||
          new Set(step.all).size !== step.all.length ||
          typeof step.current !== "string") {
        return { ok: false, code: "not_on_last_step" };
      }
      const last = step.all[step.all.length - 1];
      if (step.current !== last || (last !== "payment" && last !== "review")) {
        return { ok: false, code: "not_on_last_step" };
      }
    }

    if (current.status === "completed") return { ok: false, code: "already_completed" };
    if (current.status === "complete_in_progress") return { ok: false, code: "completion_in_progress" };
    if (current.status === "requires_escalation") {
      const msgs = Array.isArray(current.messages) ? current.messages : [];
      const hasBuyerReview = msgs.some((m) => m?.code === "buyer_review_required");
      const hasOtherError = msgs.some((m) => m?.type === "error" && m?.code !== "buyer_review_required");
      if (!hasBuyerReview || hasOtherError) return { ok: false, code: "buyer_action_required" };
    } else if (current.status !== "ready_for_complete") {
      return { ok: false, code: "checkout_not_ready" };
    }

    if (!deepEqual(current, expected)) return { ok: false, code: "checkout_mismatch" };

    if (toolsChanged || !exactDoc() || !local(completePicked.tool, "complete_checkout")) {
      return { ok: false, code: "checkout_changed" };
    }
    dispatchedComplete = true;
    const rawDone = await mc.executeTool(completePicked.tool, "{}");
    const doneDecoded = decode(rawDone);
    if (doneDecoded.navigated) return { ok: false, code: "navigated", navigated: true, dispatched: true };
    if (doneDecoded.invalid) return { ok: false, code: "completion_unknown", dispatched: true };
    return { ok: true, value: doneDecoded.value, dispatched: true, href: location.href };
  } catch {
    return { ok: false, code: dispatchedComplete ? "completion_unknown" : "checkout_changed", dispatched: dispatchedComplete };
  } finally {
    if (canListen) {
      try { mc.removeEventListener("toolchange", onToolChange); } catch {}
    }
  }
}
// Serialized into the checkout document by both Chromium adapters. getTools()
// can include other windows, even on the same origin. Keep the actual tool
// objects in this document; neither descriptors nor tool output cross the bridge.
export async function prepareDocumentLink({ origin, href }, pin) {
  try {
    const doc = document;
    const mc = doc.modelContext;
    if (typeof mc?.getTools !== "function" || typeof mc.executeTool !== "function") return null;
    const live = () => document === doc && doc.modelContext === mc && !doc.prerendering &&
      globalThis.origin === origin && location.href === href;
    // Current descriptors use source; Chromium 156 exposes window. Require a
    // matching window reference and reject contradictory descriptors.
    const local = (tool, name) => tool?.name === name && tool.origin === origin &&
      (tool.source === window || tool.window === window) &&
      (!("source" in tool) || tool.source === window) && (!("window" in tool) || tool.window === window);
    if (!live()) throw new Error();
    const tools = await mc.getTools();
    if (!live() || !Array.isArray(tools)) throw new Error();
    const get = tools.filter(tool => local(tool, "get_link_pay_token_merchant"));
    const set = tools.filter(tool => local(tool, "set_link_pay_token"));
    if (!get.length && !set.length) return null;
    if (get.length !== 1 || set.length !== 1 || !live()) throw new Error();

    // Chromium returns strings, including JSON-encoded object results.
    const decode = value => {
      if (typeof value !== "string") return value;
      try { return JSON.parse(value); } catch { return value; }
    };
    const rejected = value => value?.isError || value?.ok === false || value?.success === false;
    const reply = decode(await mc.executeTool(get[0], {}));
    const raw = typeof reply === "string" ? reply : reply?.merchant_account_id ?? reply?.content?.[0]?.text;
    const account = typeof raw === "string" && raw.trim();
    if (!live() || rejected(reply) || !account || !/^acct_[A-Za-z0-9_]{1,115}$/.test(account)) throw new Error();
    const apply = async token => {
      try {
        if (!live() || !local(set[0], "set_link_pay_token")) return false;
        const result = decode(await mc.executeTool(set[0], { link_pay_token: token }));
        if (!live() || rejected(result)) return false;
        return result === true || result?.ok === true || result?.success === true || result?.isError === false;
      } catch {
        return false;
      }
    };
    // CDP retains a remote object. chrome.scripting can only return data, so
    // retain one token-free handle in the extension's isolated world for fill.
    if (pin === undefined) return { account, apply };
    if (pin) globalThis.__botkinsLinkPay = { pin, apply };
    return { account };
  } catch {
    return { refused: true };
  }
}

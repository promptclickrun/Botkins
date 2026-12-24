async function linkMerchant(href, origin, prepare) {
  if (this !== document || location.href !== href) throw new Error();
  const current = await prepare({ href, origin });
  if (current?.refused) throw new Error();
  if (current) return current;
  // Legacy navigator.modelContext implementations dispatch by name or callback.
  const mc = navigator.modelContext;
  const tools = await (mc?.getTools?.() ?? mc?.tools ?? mc?.listTools?.());
  const list = Array.isArray(tools) ? tools : tools?.tools;
  if (!Array.isArray(list)) return { account: null };
  const get = list.filter(t => t.name === "get_link_pay_token_merchant");
  const set = list.filter(t => t.name === "set_link_pay_token");
  if (!set.length) return { account: null };
  if (get.length !== 1 || set.length !== 1) throw new Error();
  const call = (name, tool, args) => typeof mc.callTool === "function" ? mc.callTool(name, args) :
    typeof tool.execute === "function" ? tool.execute(args) : tool.handler(args);
  const reply = await call("get_link_pay_token_merchant", get[0], {});
  const account = typeof reply === "string" ? reply : reply?.merchant_account_id ?? reply?.content?.[0]?.text;
  if (typeof account !== "string" || !/^acct_[A-Za-z0-9_]{1,120}$/.test(account.trim()) || reply?.isError) throw new Error();
  // Finish the asynchronous merchant lookup before the host's last isolated-world
  // amount check. There is no further page callback before the set operation.
  return {
    account: account.trim(),
    apply: async token => {
      if (this !== document || location.href !== href || navigator.modelContext !== mc) return false;
      const result = await call("set_link_pay_token", set[0], { link_pay_token: token });
      return result === true || result?.ok === true || result?.success === true || result?.isError === false;
    },
  };
}
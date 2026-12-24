import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import type { ShopWalletAction, ShopWalletStatus } from "../../desktop/src/shared/shopWallet";

function fixture() {
  const access = { owner: true, online: true, capabilities: ["shop-wallet-v1"] };
  const state = { target: "A", pairings: [], parts: { meta: access } };
  const calls: (ShopWalletAction | string)[] = [];
  const wallet: ShopWalletStatus = { connected: false, canConnect: true, canGrant: false, canPay: false, permissions: [], orders: [] };
  const api = {
    shopWalletStatus: async () => { calls.push("status"); return wallet; },
    shopWalletAction: async (input: ShopWalletAction) => { calls.push(input); return wallet; },
  };
  let resume: ((value: string) => void) | undefined;
  const { ShopWalletSection } = phoneModule("../src/features/credentials/ShopWalletSection", {
    "@/features/settings/SettingsGate": { settingsOnline: () => access.online, settingsTarget: () => state.target, useSettingsAccess: () => access },
    "@/state/store": { useApp: Object.assign(() => state.target, { getState: () => state }) },
    "@/state/link": { api, attempt: async work => work },
    "lucide-react-native": { ShoppingBag: "Icon" },
    "react-native": { View: "View", Modal: "Modal", Linking: { openURL: async url => calls.push(url) },
      AppState: { addEventListener: (_, callback) => { resume = callback; return { remove: () => { resume = undefined; } }; } } },
    "@/ui": { Group: "Group", Label: "Label", T: "T", Row: "Row", Loading: "Loading", Sheet: "Sheet", Field: "Field", Segmented: "Segmented", IconTile: "IconTile" },
  });
  return { state, access, api, calls, wallet, screen: () => mount(el(ShopWalletSection, { refreshKey: 0 })), resume: () => resume?.("active") };
}

test("member and older Settings computers never load Shop; browser-only mode keeps order verification", async t => {
  const f = fixture();
  f.access.owner = false;
  const member = await f.screen();
  assert.equal(member.root.toJSON(), null);
  await member.unmount();
  f.access.owner = true;
  f.access.capabilities = [];
  const old = await f.screen();
  assert.deepEqual(f.calls, []);
  await old.unmount();
  f.access.capabilities = ["shop-wallet-v1"];
  f.wallet.canConnect = false;
  f.wallet.notice = "Setup instructions";
  f.wallet.orders.push({ id: "local", orderId: "remote", shop: "tea.myshopify.com", status: "pending", amount: 1100, currency: "JPY", at: 1234 });
  const screen = await f.screen();
  t.after(screen.unmount);
  const rows = screen.root.root.findAllByType("Row");
  assert.deepEqual(rows.map(row => row.props.title), ["Browser checkout", "Shop orders", "tea.myshopify.com"]);
  await act(async () => rows[2].props.onPress());
  assert.deepEqual(f.calls, ["status", { action: "verify", id: "local" }]);
});

test("a recent order supplies the store and currency for a new permission", async t => {
  const f = fixture();
  f.wallet.connected = f.wallet.canGrant = true;
  f.wallet.orders.push({ id: "local", shop: "tea.myshopify.com", status: "paid", amount: 1100, currency: "JPY", at: 1234 });
  const screen = await f.screen();
  t.after(screen.unmount);
  const tree = screen.root.root;
  for (const title of ["Add store", "tea.myshopify.com · JPY"]) await act(async () => tree.findByProps({ title }).props.onPress());
  for (const [label, value] of [["What can bots buy?", "Tea"], ["Maximum per order", "400"], ["Budget", "900"]]) {
    await act(async () => tree.findByProps({ label }).props.onChangeText(value));
  }
  await act(async () => tree.findByType("Sheet").props.onAction());
  const grant = f.calls[1];
  assert.ok(typeof grant === "object" && grant.action === "grant");
  assert.equal(grant.shop, "tea.myshopify.com");
  assert.equal(grant.currency, "JPY");
  assert.match(grant.intent ?? "", /Tea.*JPY 400.*JPY 900.*per month/);
});

test("Shop refresh survives a phone reconnect and ignores replies after the selected computer changes", async () => {
  const f = fixture();
  const url = f.wallet.approvalUrl = "https://accounts.shop.app/oauth/authorize";
  const screen = await f.screen();
  await act(async () => screen.root.root.findByProps({ title: "Connect Shop" }).props.onPress());
  await screen.unmount();
  const again = await f.screen();
  await act(async () => f.resume());
  assert.deepEqual(f.calls, ["status", { action: "connect" }, url, { action: "refresh" }]);
  f.api.shopWalletAction = async () => { f.state.target = "B"; return f.wallet; };
  await act(async () => again.root.root.findByProps({ title: "Connect Shop" }).props.onPress());
  assert.equal(f.calls.filter(call => call === url).length, 1);
  await again.unmount();
});

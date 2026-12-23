import { ShoppingBag } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, AppState, Linking, View } from "react-native";
import { settingsOnline, settingsTarget, useSettingsAccess } from "@/features/settings/SettingsGate";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Field, Group, IconTile, Label, Loading, Row, Segmented, Sheet, T } from "@/ui";
import { Modal } from "@/ui/Modal";
import type { ShopWalletAction, ShopWalletStatus } from "../../../../desktop/src/shared/shopWallet";
import { approvalLink, balance, browserInfo, emptyGrant, fields, grantInput, orderDetails, periods, recentStores, shopCapability, shopConsent, stopInfo, type ShopDraft } from "../../../../desktop/src/shared/shopWalletForm";

// The phone can drop its connection and unmount Settings while the browser is open.
const awaitingReturn = new Set<string>();

export function ShopWalletSection({ refreshKey }: { refreshKey: number }) {
  const target = useApp(settingsTarget);
  const { owner, online, capabilities } = useSettingsAccess();
  if (!target || !online || !owner) return null;
  if (!capabilities.includes(shopCapability)) return <T color="muted">Update your computer to manage Shop orders.</T>;
  return <ShopWallet key={target} target={target} refreshKey={refreshKey} />;
}

function ShopWallet({ target, refreshKey }: { target: string; refreshKey: number }) {
  const [wallet, setWallet] = useState<ShopWalletStatus>();
  const [draft, edit] = useState<ShopDraft>();
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  const request = useRef<symbol | null>(null);

  function current() {
    const state = useApp.getState();
    return live.current && target === settingsTarget(state) && settingsOnline(state) && state.parts.meta?.capabilities.includes(shopCapability)
      && state.parts.meta.you?.kind !== "member" && !state.pairings.find(p => p.serverId === target)?.member;
  }

  async function run(input?: ShopWalletAction) {
    if (!current() || request.current) return;
    const ticket = request.current = Symbol();
    setBusy(true);
    try {
      const next = await attempt(input ? api.shopWalletAction(input) : api.shopWalletStatus());
      if (!next || ticket !== request.current || !current()) return;
      setWallet(next);
      if (input?.action === "refresh") awaitingReturn.delete(target);
      const url = next.canConnect && approvalLink(input?.action, next.approvalUrl);
      if (input?.action === "grant") edit(undefined);
      if (url) {
        awaitingReturn.add(target);
        void Linking.openURL(url).catch(() => {
          awaitingReturn.delete(target);
          if (current()) Alert.alert("Could not open Shop in your browser.");
        });
      }
    } catch (e) {
      if (current()) Alert.alert(e instanceof Error ? e.message : "Could not update Shop.");
    } finally {
      if (request.current === ticket) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    live.current = true;
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active" && awaitingReturn.has(target)) void run({ action: "refresh" });
    });
    return () => {
      subscription.remove();
      live.current = false;
      request.current = null;
    };
  }, [target]);

  useEffect(() => {
    void run(awaitingReturn.has(target) || refreshKey > 0 ? { action: "refresh" } : undefined);
  }, [target, refreshKey]);

  function stop(shop?: string, id?: string) {
    Alert.alert(shop ? `Stop using ${shop}?` : "Disconnect Shop?", stopInfo(shop), [
      { text: "Cancel", style: "cancel" },
      { text: shop ? "Stop using" : "Disconnect", style: "destructive", onPress: () => void run(id ? { action: "revoke", id } : { action: "disconnect" }) },
    ]);
  }

  if (!wallet) return busy ? <Loading /> : <Group><Row title="Shop didn't load" value="Retry" onPress={() => void run()} /></Group>;
  const close = () => { if (!busy) edit(undefined); };
  const mark = <IconTile icon={ShoppingBag} size={36} />;
  return <View>
    <Group>
      {!wallet.canConnect ? <Row leading={mark} title="Browser checkout" subtitle={browserInfo} subtitleLines={5} /> : <>
        {wallet.connected ? <Row leading={mark} title="Shop" value="Connected" subtitle={wallet.canPay ? undefined : "Payments are unavailable."} /> :
          <Row leading={mark} title="Connect Shop" subtitle="Bots can check out with Shop. You sign in with your browser." subtitleLines={3} disabled={busy} tone="accent" onPress={() => void run({ action: "connect" })} />}
        {!!wallet.notice && <Row title={wallet.notice} titleLines={6} />}
        {wallet.permissions.map(p => <Row key={p.id} title={p.shop} titleLines={3} subtitle={balance(p)} subtitleLines={10}
          disabled={busy} value={p.active ? "Stop using" : undefined} onPress={p.active ? () => stop(p.shop, p.id) : undefined} />)}
        {wallet.connected && wallet.canGrant && <Row title="Add store" tone="accent" disabled={busy} onPress={() => edit(emptyGrant)} />}
        {wallet.connected && <Row title="Disconnect Shop" tone="danger" disabled={busy} onPress={() => stop()} />}
      </>}
      {(wallet.connected || wallet.orders.length > 0) && <Row title="Shop orders" subtitle={!wallet.orders.length ? "None yet" : undefined} value="Refresh" disabled={busy} onPress={() => void run({ action: "refresh" })} />}
      {wallet.orders.map(order => <Row key={order.id} title={order.shop} titleLines={3} subtitle={orderDetails(order)} subtitleLines={8}
        value="Verify order" disabled={busy} onPress={() => void run({ action: "verify", id: order.id })} />)}
    </Group>
    {draft && wallet.canConnect && wallet.connected && wallet.canGrant && <Modal visible presentationStyle="pageSheet" onRequestClose={close}>
      <Sheet title="Add store" onClose={close} action="Review in Shop" actionLoading={busy} actionDisabled={busy} onAction={() => {
        const input = grantInput(draft);
        if (typeof input === "string") return Alert.alert(input);
        void run(input);
      }}>
        {wallet.orders.length > 0 && <>
          <Label>Recent stores</Label>
          <Group>{recentStores(wallet.orders).map(([label, store]) => <Row key={label} title={label} titleLines={4} tone="accent"
            disabled={busy} onPress={() => edit({ ...draft, ...store })} />)}</Group>
        </>}
        {fields.map(({ key, label, placeholder }) => <Field key={key} label={label} value={draft[key]} placeholder={placeholder} editable={!busy}
          autoCorrect={false} autoCapitalize={key === "currency" ? "characters" : "none"}
          keyboardType={key === "shop" ? "url" : key === "perOrder" || key === "limit" ? "decimal-pad" : "default"}
          onChangeText={text => edit({ ...draft, [key]: text })} />)}
        <Label>Budget period</Label>
        <Segmented options={periods} value={draft.period} onChange={period => edit({ ...draft, period })} />
        <T variant="footnote" color="muted">{shopConsent}</T>
      </Sheet>
    </Modal>}
  </View>;
}

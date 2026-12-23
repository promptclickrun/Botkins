import { useEffect, useRef, useState } from "react";
import { useAsk } from "./Pages";
import { Sheet, errorText } from "./SettingsRows";
import type { ShopWalletAction, ShopWalletStatus } from "./shared/shopWallet";
import { approvalLink, balance, browserInfo, emptyGrant, fields, grantInput, orderDetails, periods, recentStores, shopConsent, stopInfo, type ShopDraft } from "./shared/shopWalletForm";

export function ShopWalletRows() {
  const dialogs = useAsk();
  const [wallet, setWallet] = useState<ShopWalletStatus>();
  const [draft, edit] = useState<ShopDraft>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<symbol | null>(null);
  const live = useRef(false);
  const returning = useRef(false);

  async function run(input?: ShopWalletAction) {
    if (!live.current || request.current) return;
    const ticket = request.current = Symbol();
    setBusy(true);
    setError("");
    try {
      const api = window.botkins;
      const next = await (input ? api.shopWalletAction(input) : api.shopWalletStatus());
      if (!live.current || ticket !== request.current) return;
      setWallet(next);
      const url = next.canConnect && approvalLink(input?.action, next.approvalUrl);
      if (input?.action === "grant") edit(undefined);
      if (url) {
        returning.current = true;
        void api.openLink(url).catch(() => {
          if (!live.current) return;
          returning.current = false;
          setError("Could not open Shop in your browser.");
        });
      }
    } catch (e) {
      if (live.current && ticket === request.current) setError(errorText(e));
    } finally {
      if (live.current && ticket === request.current) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    live.current = true;
    void run();
    function focus() {
      if (!returning.current) return;
      returning.current = false;
      void run({ action: "refresh" });
    }
    window.addEventListener("focus", focus);
    return () => {
      live.current = false;
      request.current = null;
      window.removeEventListener("focus", focus);
    };
  }, []);

  async function stop(shop?: string, id?: string) {
    if (await dialogs.ask({ title: shop ? `Stop using ${shop}?` : "Disconnect Shop?", body: stopInfo(shop), confirm: shop ? "Stop using" : "Disconnect", danger: true })) {
      await run(id ? { action: "revoke", id } : { action: "disconnect" });
    }
  }

  const problem = error && <span className="int-sheet-error" role="alert">{error}</span>;
  const close = () => { if (!busy) { edit(undefined); setError(""); } };
  return <>
    <div className="set-row" style={{ flexWrap: "wrap" }}>
      <div className="set-label">
        <span className="set-name">Shop</span>
        {!wallet ? <small>{busy ? "Checking Shop…" : problem}</small> : !wallet.canConnect ? <small>{browserInfo}</small> : <>
          <small>{wallet.connected ? wallet.canPay ? "Connected" : "Connected. Payments are unavailable." : "Connect in your browser to use Shop at checkout."}</small>
          {wallet.notice && <small role="status">{wallet.notice}</small>}
        </>}
      </div>
      {wallet?.canConnect && (wallet.connected ? <>
        {wallet.canGrant && <button type="button" className="set-button" disabled={busy} onClick={() => { setError(""); edit(emptyGrant); }}>Add store</button>}
        <button type="button" className="set-button danger" disabled={busy} onClick={() => void stop()}>Disconnect Shop</button>
      </> : <button type="button" className="set-button" disabled={busy} onClick={() => void run({ action: "connect" })}>Connect Shop</button>)}
      {!wallet && !busy && <button type="button" className="set-button" onClick={() => void run()}>Retry</button>}
    </div>
    {wallet && !draft && error && <div className="set-row">{problem}</div>}
    {wallet?.canConnect && wallet.permissions.map(p => <div key={p.id} className="set-row" style={{ flexWrap: "wrap" }}>
      <div className="set-label" style={{ overflowWrap: "anywhere", flex: "1 1 12rem" }}>
        <span className="set-name">{p.shop}</span><small style={{ whiteSpace: "pre-line" }}>{balance(p)}</small>
      </div>
      {p.active && <button type="button" className="set-button danger" disabled={busy} onClick={() => void stop(p.shop, p.id)}>Stop using</button>}
    </div>)}
    {wallet && (wallet.connected || wallet.orders.length > 0) && <div className="set-row">
      <div className="set-label"><span className="set-name">Shop orders</span>{!wallet.orders.length && <small>None yet</small>}</div>
      <button type="button" className="set-button" disabled={busy} onClick={() => void run({ action: "refresh" })}>Refresh</button>
    </div>}
    {wallet?.orders.map(order => <div key={order.id} className="set-row" style={{ flexWrap: "wrap" }}>
      <div className="set-label" style={{ overflowWrap: "anywhere", flex: "1 1 12rem" }}>
        <span className="set-name">{order.shop}</span><small>{orderDetails(order)}</small>
      </div>
      <button type="button" className="set-button" disabled={busy} onClick={() => void run({ action: "verify", id: order.id })}>Verify order</button>
    </div>)}
    {dialogs.node}
    {draft && wallet?.canConnect && wallet.connected && wallet.canGrant && <Sheet title="Add store" close={close} submit={() => {
      const input = grantInput(draft);
      if (typeof input === "string") setError(input);
      else void run(input);
    }} footer={<>{problem}<button type="button" className="set-button" disabled={busy} onClick={close}>Cancel</button>
      <button className="set-button primary" disabled={busy}>Review in Shop</button></>}>
      {wallet.orders.length > 0 && <div className="set-label">
        <small>Recent stores</small>
        {recentStores(wallet.orders).map(([label, store]) => <button key={label} type="button" className="set-button" disabled={busy}
          style={{ whiteSpace: "normal", overflowWrap: "anywhere" }} onClick={() => edit({ ...draft, ...store })}>{label}</button>)}
      </div>}
      {fields.map(({ key, label, placeholder }) => <label key={key}>{label}
        <input disabled={busy} autoComplete="off" placeholder={placeholder} value={draft[key]} inputMode={key === "perOrder" || key === "limit" ? "decimal" : "text"}
          onChange={event => edit({ ...draft, [key]: event.target.value })} />
      </label>)}
      <label>Budget period<select disabled={busy} value={draft.period} onChange={event => {
        const period = periods.find(p => p.value === event.target.value);
        if (period) edit({ ...draft, period: period.value });
      }}>{periods.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}</select></label>
      <p>{shopConsent}</p>
    </Sheet>}
  </>;
}

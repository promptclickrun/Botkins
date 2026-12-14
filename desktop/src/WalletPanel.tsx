import { useState } from "react";
import { CreditCard, LockKeyhole } from "lucide-react";
import { Sheet } from "./SettingsRows";
import { initialWalletCard, type WalletSheet } from "./shared/paymentReview";
import "./wallet.css";

export function WalletPanel({ view, decide }: WalletSheet) {
  const [selected, select] = useState(() => initialWalletCard(view));
  const deny = () => decide(null);
  return (
    <Sheet title="Review purchase" close={deny} submit={() => {}} footer={
      <>
        <strong className="wallet-total">Total {view.total}</strong>
        <button type="button" className="set-button" onClick={deny}>Deny</button>
        <button type="button" className="set-button primary" disabled={!selected} onClick={() => decide(selected)}>
          <LockKeyhole size={15} aria-hidden /> Approve
        </button>
      </>
    }>
      <div className="wallet-review">
        <div className="wallet-merchant">
          <small>{view.agent} requests one purchase</small>
          <strong>{view.merchant}</strong>
          <span>{view.origin}</span>
        </div>
        <details open>
          <summary>Items ({view.items.length})</summary>
          {view.items.map((item, index) => (
            <div key={index}><span>{item.label}<small>{item.detail}</small></span><b>{item.amount}</b></div>
          ))}
        </details>
        <section><small>Delivery or pickup</small>{view.delivery}</section>
        <fieldset>
          <legend>Pay with Wallet</legend>
          {view.cards.map(card => (
            <label key={card.key}>
              <CreditCard size={18} aria-hidden />
              <span>{card.nickname && `${card.nickname} · `}<span className="wallet-brand">{card.brand}</span> •••• {card.last4}
                {card.unavailable && <small>{card.unavailable}</small>}
              </span>
              <input type="radio" name="wallet-card" disabled={!!card.unavailable} checked={selected === card.key} onChange={() => select(card.key)} />
            </label>
          ))}
        </fieldset>
        <details>
          <summary>Taxes and fees</summary>
          {view.costs.length === 0 && <small>No separate charges listed.</small>}
          {view.costs.map((row, index) => <div key={index}><span>{row.label}</span><b>{row.amount}</b></div>)}
        </details>
      </div>
    </Sheet>
  );
}

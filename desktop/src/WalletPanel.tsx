import { useState } from "react";
import { CreditCard, LockKeyhole } from "lucide-react";
import { FrostSheet } from "./FrostSheet";
import { DecisionPages } from "./DecisionPages";
import { RichText } from "./RichText";
import { initialWalletCard, type WalletSheet } from "./shared/paymentReview";
import "./wallet.css";

export function WalletPanel({ view, decide }: WalletSheet) {
  const [selected, select] = useState(() => initialWalletCard(view));
  const [last, setLast] = useState(false);
  const [items, showItems] = useState(view.items.length <= 2);
  const [fees, showFees] = useState(false);
  const deny = () => decide(null);
  return (
    <FrostSheet title="Review purchase" close={deny}>
      <div className="wallet-review decision-sheet">
        <div className="wallet-merchant">
          <small>{view.agent} requests one purchase</small>
          <strong>{view.merchant}</strong>
          <span>{view.origin}</span>
        </div>
        <DecisionPages review={!!view.disclosures?.length} onLastPage={setLast} label="Order details">
          {view.items.length > 1 && <button type="button" aria-expanded={items} onClick={() => showItems(!items)}>{items ? "Hide" : "Show"} items ({view.items.length})</button>}
          {items && view.items.map((item, index) => (
            <div key={index} className="decision-item"><span>{item.label}<small>{item.detail}</small></span><b>{item.amount}</b></div>
          ))}
        <section className="decision-summary"><small>Delivery or pickup</small>{view.delivery}</section>
        {view.disclosures?.map((text, index) => <RichText key={index} text={text} />)}
        <div data-page-group="" role="radiogroup" aria-label="Pay with Wallet">
          {view.cards.map(card => (
            <label className="decision-item" key={card.key}>
              <CreditCard size={18} aria-hidden />
              <span>{card.nickname && `${card.nickname} · `}<span className="wallet-brand">{card.brand}</span> •••• {card.last4}
                {card.unavailable && <small>{card.unavailable}</small>}
              </span>
              <input type="radio" name="wallet-card" disabled={!!card.unavailable} checked={selected === card.key} onChange={() => select(card.key)} />
            </label>
          ))}
        </div>
        {view.costs.length > 0 && <button type="button" aria-expanded={fees} onClick={() => showFees(!fees)}>{fees ? "Hide" : "Show"} taxes and fees</button>}
        {fees && view.costs.map((row, index) => <div className="decision-item" key={index}><span>{row.label}</span><b>{row.amount}</b></div>)}
        </DecisionPages>
        <strong className="wallet-total">Total <span>{view.total}</span></strong>
        <footer className="decision-actions">
          <button type="button" className="set-button" onClick={deny}>Deny</button>
          <button type="button" className="set-button primary" disabled={!selected || !last} onClick={() => decide(selected)}>
            <LockKeyhole size={15} aria-hidden /> {view.scheduled ? "Approve for later" : "Pay"} {view.total}
          </button>
        </footer>
      </div>
    </FrostSheet>
  );
}

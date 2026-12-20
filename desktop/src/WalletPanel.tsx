import { useState } from "react";
import { CreditCard, LockKeyhole } from "lucide-react";
import { FrostSheet } from "./FrostSheet";
import { DecisionPages } from "./DecisionPages";
import { RichText } from "./RichText";
import { initialWalletCard, walletItem, walletNotices, type WalletSheet } from "./shared/paymentReview";
import "./wallet.css";

export function WalletPanel({ view, decide }: WalletSheet) {
  const [selected, select] = useState(() => initialWalletCard(view));
  const [last, setLast] = useState(false);
  const [items, showItems] = useState(view.items.length <= 2);
  const deny = () => decide(null);
  return (
    <FrostSheet title="Review purchase" close={deny}>
      <div className="wallet-review decision-sheet">
        <div className="wallet-merchant">
          <small>{view.agent} · This order only</small>
          <strong>{view.merchant}</strong>
          <span>{view.origin}</span>
        </div>
        <DecisionPages review={!!view.processor || !!view.disclosures?.length} onLastPage={setLast} label="Order details">
          {view.items.length > 1 && <button type="button" aria-expanded={items} onClick={() => showItems(!items)}>{items ? "Hide" : "Show"} items ({view.items.length})</button>}
          {items && view.items.map(walletItem).map((item, index) => (
            <div key={index} className="decision-item"><span>{item.label}{item.detail && <small>{item.detail}</small>}</span><b>{item.amount}</b></div>
          ))}
          {view.costs.map((row, index) => (
            <div className="wallet-cost" key={index}><span>{row.label}</span><span>{row.amount}</span></div>
          ))}
          <section className="decision-summary"><small>Delivery or pickup</small>{view.delivery}</section>
          {view.processor && <section className="decision-summary"><small>Card details go to</small><b>{view.processor}</b></section>}
          {walletNotices(view).map((text, index) => <RichText key={index} text={text} />)}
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

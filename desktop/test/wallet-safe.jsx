import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { applyAppearance } from "../src/appearance";
import { WalletPanel } from "../src/WalletPanel";
import { reviewWallet } from "../src/shared/paymentReview";
import "../src/style.css";
import "../src/ui.css";
import "../src/redo.css";
import "../src/desk/desktop.css";
const view = {
  review: "offline",
  agent: "Demo",
  merchant: "Local Fixture",
  origin: "https://fixture.invalid",
  delivery: "Test pickup",
  total: "$3.50",
  items: ["One", "Two", "Three"].map((label) => ({ label, detail: "Sample", amount: "$1.00" })),
  costs: [{ label: "Tax", amount: "$0.50" }],
  disclosures: ["This is an isolated demonstration. ".repeat(36)],
  cards: [
    { key: "none", brand: "Test", last4: "0000", unavailable: "Unavailable" },
    { key: "demo", brand: "Test", last4: "1234" },
  ],
};
const processor = "https://checkout.pci.shopifyinc.com";
const hostedView = {
  ...view, merchant: "Bookshop", origin: "https://bookshop.example",
  processor, delivery: "Ground shipping (3–6 business days from ship date)", total: "$34.99 USD",
  items: [{ label: "Linen hardcover notebook · A5 dotted pages · Midnight blue", detail: "1 × $29.99", amount: "$29.99" }],
  costs: [{ label: "Shipping", amount: "$5.00" }],
  disclosures: ["Your card details go to `" + processor + "`. Approve only if you trust this payment site."],
  cards: [view.cards[1]],
};
function Test() {
  const [panel, set] = useState(null);
  window.start = async (mode, scheduled, hosted = false) => {
    applyAppearance({ theme: mode, colorTheme: "ink", textSize: "default", bubble: "theme" });
    document.documentElement.style.setProperty("--text-scale", mode === "dark" ? "1.35" : "1");
    window.sent = [];
    await reviewWallet(async (data) => {
      window.sent.push(data);
      return data.openWallet ? { route: "payment", walletReview: { ...(hosted ? hostedView : view), scheduled } } : null;
    }, set);
  };
  return panel ? <WalletPanel {...panel} /> : <p>Closed</p>;
}
createRoot(document.querySelector("#root")).render(<Test />);

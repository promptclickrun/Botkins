import { useEffect, useRef, useState } from "react";
import { useAsk } from "./Pages";
import { Sheet } from "./SettingsRows";
import { draftError, draftFields, makeDefault, newAddress, removeAddress, saveDraft, type WalletDraft, type WalletProfile } from "./shared/walletProfile";

export function WalletProfileRows() {
  const dialogs = useAsk();
  const [profile, setProfile] = useState<WalletProfile>();
  const [draft, edit] = useState<WalletDraft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [validation, setValidation] = useState("");
  const [reload, retry] = useState(0);
  const live = useRef(false);
  useEffect(() => {
    let current = true;
    live.current = true;
    setError("");
    void window.botkins.walletProfile().then(value => {
      if (current) setProfile(value);
    }, () => {
      if (current) setError("Could not load Wallet details.");
    });
    return () => { current = live.current = false; };
  }, [reload]);

  async function save(next: WalletProfile) {
    if (!live.current || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await window.botkins.walletSaveProfile(next);
      if (live.current) {
        setProfile(saved);
        edit(undefined);
      }
    } catch {
      if (live.current) setError("Could not save. Retry or reload Wallet details.");
    } finally {
      if (live.current) setBusy(false);
    }
  }

  const status = error && <span className="int-sheet-error" role="alert">{error}</span>;
  const close = () => {
    if (busy) return;
    setValidation("");
    edit(undefined);
  };
  return <>
    {error && !draft && <div className="set-row">{status}
      <button type="button" className="set-button" onClick={() => { setProfile(undefined); retry(reload + 1); }}>Reload</button>
    </div>}
    {profile && <>
      <div className="set-row">
        <div className="set-label"><span className="set-name">Contact</span><small>{profile.contact.name || "Name, email and phone"}</small></div>
        <button className="set-button" type="button" disabled={busy} onClick={() => edit(profile.contact)}>Edit contact</button>
      </div>
      <div className="set-row">
        <div className="set-label"><span className="set-name">Shipping addresses</span></div>
        <button className="set-button" type="button" disabled={busy} onClick={() => edit(newAddress(profile.contact))}>Add address</button>
      </div>
      {profile.addresses.map(address => {
        const title = address.label || address.line1;
        const selected = profile.defaultAddressId === address.id;
        return <div key={address.id} className="set-row" style={{ flexWrap: "wrap" }}>
          <div className="set-label" style={{ flex: "1 1 12rem", overflowWrap: "anywhere" }}>
            <span className="set-name">{title} {selected && <span className="set-pill ok">Default</span>}</span>
            <small>{[address.label && address.line1, address.city, address.country].filter(Boolean).join(", ")}</small>
          </div>
          <div className="set-control" style={{ flexWrap: "wrap" }}>
            {!selected && <button type="button" className="set-button" disabled={busy} onClick={() => void save(makeDefault(profile, address.id))}>Make default</button>}
            <button type="button" className="set-button" disabled={busy} aria-label={"Edit " + title} onClick={() => edit(address)}>Edit</button>
            <button type="button" className="set-button danger" disabled={busy} aria-label={"Remove " + title} onClick={async () => {
              if (await dialogs.ask({ title: "Remove shipping address?", body: title, confirm: "Remove", danger: true })) await save(removeAddress(profile, address.id));
            }}>Remove</button>
          </div>
        </div>;
      })}
      {draft && <Sheet title={"id" in draft ? draft.id ? "Edit address" : "Add address" : "Edit contact"} close={close} submit={() => {
        const problem = draftError(draft);
        setValidation(problem);
        if (!problem) void save(saveDraft(profile, draft));
      }} footer={<>
        {validation ? <span className="int-sheet-error" role="alert">{validation}</span> : status}
        <button type="button" className="set-button" disabled={busy} onClick={close}>Cancel</button>
        <button className="set-button primary" disabled={busy}>Save</button>
      </>}>
        {draftFields(draft).map(({ key, label, value }) => <label key={key}>{label}
          <input disabled={busy} value={value} autoComplete="off" type={key === "phone" ? "tel" : key === "email" ? "email" : "text"}
            onChange={event => edit({ ...draft, [key]: event.target.value })} />
        </label>)}
      </Sheet>}
    </>}
  </>;
}

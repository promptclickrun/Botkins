// Where a bot asks for a secret: a masked field, and the saved credentials to answer with instead.
// Choosing one answers with its reference ({ $credential: id }); this computer puts the value in
// after the answer leaves the page, so the page never holds it.
import { useEffect, useState } from "react";
import { CreditCard, IdCard, KeyRound } from "lucide-react";
import type { CredentialKind, CredentialRef, FormField, SavedCredential, SecureFieldKind, SecurePreset } from "./types";
import "./savedcredentials.css";

const SECRET =
  /\b(password|passwd|passcode|passphrase|secret|token|api ?key|access ?key|private ?key|key|pin|otp|2fa|mfa|one ?time ?code|verification ?code|card ?number|cvv|cvc|security ?code|driver'?s? ?licen[cs]e|license ?number|passport ?number|id ?number|ssn|social ?security)s?\b/;
const words = (text: string) =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-.:/]+/g, " ")
    .toLowerCase();
/** Whether a question or a field name asks for a secret ("API key", "password", "otp_code", "card number"). */
export const looksSecret = (...texts: (string | undefined)[]) => texts.some((text) => !!text && SECRET.test(words(text)));
/** A form field that holds a secret: marked as a password, or named like one. */
export const isSecretField = (name: string, field: FormField) =>
  field.type === "string" && (field.format === "password" || looksSecret(name, field.title));

export type Picked = { ref: CredentialRef; name: string };

/**
 * Infer which logical field of a saved payment-card or id-card credential matches a secure input field.
 * Uses explicit `field.credentialField` first, then falls back to `field.kind` and key/label heuristics.
 */
export function inferStructuredField(
  preset: SecurePreset | CredentialKind,
  field: { key: string; label: string; kind: SecureFieldKind; credentialField?: string },
): string | null {
  if (field.credentialField) return field.credentialField;
  const hay = words(`${field.key} ${field.label}`);
  if (preset === "payment-card") {
    if (field.kind === "card-number" || /\b(card ?number|pan|cc ?num|account ?number)\b/.test(hay)) return "number";
    if (field.kind === "card-cvv" || /\b(cvv|cvc|cid|csc|security ?code)\b/.test(hay)) return "cvv";
    if (/\bpin\b/.test(hay)) return "pin";
    if (/\b(exp(iry|iration)? ?month|mm)\b/.test(hay)) return "expiryMonth";
    if (/\b(exp(iry|iration)? ?year|yyyy|yy)\b/.test(hay)) return "expiryYear";
    if (field.kind === "card-expiry" || /\b(exp(iry|iration)?|valid ?thru)\b/.test(hay)) return "expiry";
    if (field.kind === "card-holder" || /\b(card ?holder|name ?on ?card|full ?name|holder)\b/.test(hay)) return "cardholderName";
    if (/\b(zip|postal)\b/.test(hay)) return "billingZip";
    if (/\b(address|street)\b/.test(hay)) return "billingAddress";
    return null;
  }
  if (preset === "id-card") {
    if (field.kind === "id-number" || /\b(license ?number|id ?number|passport ?number|dl ?num|card ?number)\b/.test(hay)) return "number";
    if (/\b(document ?number|doc ?num|audit ?number|dd)\b/.test(hay)) return "documentNumber";
    if (/\b(dob|birth ?date|date ?of ?birth)\b/.test(hay)) return "dateOfBirth";
    if (/\b(issue ?date|issued)\b/.test(hay)) return "issueDate";
    if (/\b(exp(iry|iration)? ?date|expires)\b/.test(hay)) return "expiryDate";
    if (/\b(full ?name|holder|legal ?name|name)\b/.test(hay)) return "holderName";
    if (/\b(issuer|issuing|authority)\b/.test(hay)) return "issuer";
    if (/\b(state|province|jurisdiction)\b/.test(hay)) return "state";
    if (/\b(country|nation)\b/.test(hay)) return "country";
    if (/\b(address|street)\b/.test(hay)) return "address";
    return null;
  }
  return null;
}

/** Detect whether a secure request's fields represent a payment-card or id-card form. */
export function detectSecurePreset(
  preset: SecurePreset | undefined,
  fields: { key: string; label: string; kind: SecureFieldKind; credentialField?: string }[] | undefined,
): SecurePreset | undefined {
  if (preset) return preset;
  if (!fields?.length) return undefined;
  if (fields.some((f) => f.kind === "card-number" || f.kind === "card-cvv" || f.kind === "card-expiry" || f.kind === "card-holder")) {
    return "payment-card";
  }
  if (fields.some((f) => f.kind === "id-number")) {
    return "id-card";
  }
  return undefined;
}

/** Display label for a saved credential option, showing last4 for cards/IDs. */
export function credentialOptionLabel(c: SavedCredential): string {
  if (c.kind === "payment-card" && c.card?.last4) {
    return `${c.name} (${c.card.brand ? c.card.brand + " " : ""}•••• ${c.card.last4})`;
  }
  if (c.kind === "id-card" && c.idCard?.last4) {
    return `${c.name} (•••• ${c.idCard.last4})`;
  }
  return c.name;
}

/** The saved credentials, by name, loaded once a secret is asked for. null when they can't be listed. */
export function useSavedCredentials(wanted: boolean) {
  const [list, setList] = useState<SavedCredential[] | null>();
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    window.botkins
      .savedCredentials()
      .then((v) => live && setList([...v.entries].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))))
      .catch(() => live && setList(null));
    return () => {
      live = false;
    };
  }, [wanted]);
  return list;
}

const openCredentials = () => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "Credentials" }));

/**
 * "Use a saved credential": a choice of saved credentials, or, when there are none, a link to
 * Settings › Credentials. `label` names what is asked for ("Your answer", a field's title).
 */
export function CredentialChoice({
  label,
  saved,
  picked,
  pick,
  disabled,
  fieldName,
}: {
  label: string;
  saved: SavedCredential[] | null | undefined;
  picked?: Picked;
  pick: (next: Picked | undefined) => void;
  disabled?: boolean;
  fieldName?: string;
}) {
  if (saved === undefined) return null;
  if (!saved?.length)
    return (
      <small className="scred-pick-none">
        <KeyRound size={12} aria-hidden="true" />
        <button type="button" className="set-link" onClick={openCredentials}>
          Save a credential in Settings › Credential Vault
        </button>{" "}
        to answer with it next time.
      </small>
    );
  return (
    <span className="scred-pick">
      <KeyRound size={13} aria-hidden="true" />
      <select
        aria-label={"Use a saved credential for " + label}
        value={picked?.ref.$credential ?? ""}
        disabled={disabled}
        onChange={(e) => {
          const entry = saved.find((c) => c.id === e.target.value);
          if (!entry) return pick(undefined);
          const useField =
            fieldName &&
            (entry.kind === "payment-card" || entry.kind === "id-card") &&
            entry.fields?.includes(fieldName)
              ? fieldName
              : undefined;
          pick({
            ref: { $credential: entry.id, ...(useField && { field: useField }) },
            name: credentialOptionLabel(entry),
          });
        }}
      >
        <option value="">Use a saved credential…</option>
        {saved.map((c) => (
          <option key={c.id} value={c.id}>
            {credentialOptionLabel(c)}
          </option>
        ))}
      </select>
      {picked && <small>Botkins puts it in on this computer. It isn't shown here.</small>}
    </span>
  );
}

/**
 * One-click autofill selector for structured payment-card or id-card secure input forms.
 * Picking a saved card maps each matching field to `{ $credential: id, field }` without exposing values.
 */
export function StructuredCredentialBar({
  preset,
  saved,
  selectedId,
  onSelect,
  disabled,
}: {
  preset: SecurePreset;
  saved: SavedCredential[] | null | undefined;
  selectedId: string;
  onSelect: (credential: SavedCredential | undefined) => void;
  disabled?: boolean;
}) {
  if (saved === undefined) return null;
  const matching = (saved ?? []).filter((c) => c.kind === preset);
  const Icon = preset === "payment-card" ? CreditCard : IdCard;
  const title = preset === "payment-card" ? "payment card" : "ID card";
  if (!matching.length) {
    return (
      <div className="scred-preset-bar">
        <Icon size={14} aria-hidden="true" />
        <small>
          <button type="button" className="set-link" onClick={openCredentials}>
            Save a {title} in Settings › Credential Vault
          </button>{" "}
          to autofill this form next time.
        </small>
      </div>
    );
  }
  return (
    <div className="scred-preset-bar">
      <Icon size={14} aria-hidden="true" />
      <select
        aria-label={"Autofill with saved " + title}
        value={selectedId}
        disabled={disabled}
        onChange={(e) => onSelect(matching.find((c) => c.id === e.target.value))}
      >
        <option value="">Autofill from saved {title}…</option>
        {matching.map((c) => (
          <option key={c.id} value={c.id}>
            {credentialOptionLabel(c)}
          </option>
        ))}
      </select>
    </div>
  );
}

// One credential: a new one for the computer's vault, a saved one, or one linked to a password
// manager. A saved value never comes back: its field starts empty, and empty keeps it.
import { router, useLocalSearchParams } from "expo-router";
import { ShieldCheck, Trash2 } from "lucide-react-native";
import { useState } from "react";
import { ActivityIndicator, Alert, View } from "react-native";
import { isUnsharedProtonVault } from "@/link/proton-pass";
import type { Credential, CredentialInput, CredentialKind, IdCardType, PaymentCardType } from "@/link/types";
import { usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Badge, EmptyState, Field, Group, IconTile, Label, Loading, Row, Segmented, Sheet, space, useTheme } from "@/ui";
import {
  CredentialMark,
  GateView,
  ID_CARD_TYPE_LABEL,
  KIND_LABEL,
  KeptNote,
  PAYMENT_CARD_TYPE_LABEL,
  SECRET_LABEL,
  SecretField,
  managerName,
  useComputerName,
  useGate,
  useProtonSupport,
} from "./shared";

export default function CredentialEditor() {
  const { id, kind } = useLocalSearchParams<{ id: string; kind?: string }>();
  const gate = useGate();
  const credential = usePart("credentials")?.find((item) => item.id === id);
  const synced = useApp((state) => state.synced);
  if (gate !== "open")
    return (
      <Sheet title="Credential">
        <GateView gate={gate} />
      </Sheet>
    );
  if (id !== "new" && !credential)
    return <Sheet title="Credential">{synced ? <EmptyState title="This credential is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}</Sheet>;
  return <Editor key={id} credential={credential} initialKind={kind === "payment-card" ? "payment-card" : "api-key"} />;
}

type Draft = {
  kind: CredentialKind;
  name: string;
  username: string;
  website: string;
  notes: string;
  // Payment card metadata
  cardType: PaymentCardType;
  cardBrand: string;
  cardholderName: string;
  expiryMonth: string;
  expiryYear: string;
  billingZip: string;
  billingAddress: string;
  // ID card metadata
  idType: IdCardType;
  holderName: string;
  issuer: string;
  state: string;
  country: string;
  issueDate: string;
  expiryDate: string;
  dateOfBirth: string;
  idAddress: string;
};
const draftOf = (credential: Credential | undefined, initialKind: CredentialKind): Draft => ({
  kind: credential?.kind ?? initialKind,
  name: credential?.name ?? "",
  username: credential?.username ?? "",
  website: credential?.website ?? "",
  notes: credential?.notes ?? "",
  cardType: credential?.card?.cardType ?? "credit",
  cardBrand: credential?.card?.brand ?? "",
  cardholderName: credential?.card?.cardholderName ?? "",
  expiryMonth: credential?.card?.expiryMonth ?? "",
  expiryYear: credential?.card?.expiryYear ?? "",
  billingZip: credential?.card?.billingZip ?? "",
  billingAddress: credential?.card?.billingAddress ?? "",
  idType: credential?.idCard?.idType ?? "drivers-license",
  holderName: credential?.idCard?.holderName ?? "",
  issuer: credential?.idCard?.issuer ?? "",
  state: credential?.idCard?.state ?? "",
  country: credential?.idCard?.country ?? "",
  issueDate: credential?.idCard?.issueDate ?? "",
  expiryDate: credential?.idCard?.expiryDate ?? "",
  dateOfBirth: credential?.idCard?.dateOfBirth ?? "",
  idAddress: credential?.idCard?.address ?? "",
});

const STANDARD_KINDS: { value: CredentialKind; label: string }[] = (["api-key", "login", "note"] as const).map((value) => ({ value, label: KIND_LABEL[value] }));
const EXTRA_KINDS: { value: CredentialKind; label: string }[] = (["totp", "payment-card", "id-card"] as const).map((value) => ({ value, label: KIND_LABEL[value] }));
const CARD_TYPES: { value: PaymentCardType; label: string }[] = (["credit", "debit", "prepaid", "other"] as const).map((value) => ({ value, label: PAYMENT_CARD_TYPE_LABEL[value].replace(" card", "") }));
const ID_TYPES: { value: IdCardType; label: string }[] = (["drivers-license", "state-id", "passport", "national-id", "other"] as const).map((value) => ({ value, label: ID_CARD_TYPE_LABEL[value] }));

function Editor({ credential, initialKind }: { credential: Credential | undefined; initialKind: CredentialKind }) {
  const proton = useProtonSupport();
  const { colors } = useTheme();
  const computer = useComputerName();
  const [start] = useState(() => draftOf(credential, initialKind));
  const [draft, setDraft] = useState(start);
  // Secrets being typed. Sent once and cleared straight after.
  const [value, setValue] = useState("");
  const [cvv, setCvv] = useState("");
  const [pin, setPin] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [check, setCheck] = useState<{ running: boolean; ok?: boolean; message?: string }>({ running: false });

  const isNew = !credential;
  const linked = !!credential && credential.source !== "vault";
  const isPayment = draft.kind === "payment-card";
  const isId = draft.kind === "id-card";
  const isStructured = isPayment || isId;
  const set = (patch: Partial<Draft>) => setDraft((held) => ({ ...held, ...patch }));
  const problems = {
    name: draft.name.trim() ? undefined : "Give it a name.",
    value: isNew && !value.trim() ? "Enter the " + SECRET_LABEL[draft.kind].toLowerCase() + "." : undefined,
  };
  const shown: Partial<typeof problems> = checked ? problems : {};
  const changed = !!value || !!cvv || !!pin || !!documentNumber || JSON.stringify(draft) !== JSON.stringify(start);

  const save = async () => {
    setChecked(true);
    if (problems.name || problems.value) return;
    const login = draft.kind === "login";
    const input: CredentialInput = linked
      ? { id: credential.id, name: draft.name.trim(), kind: credential.kind, value: null }
      : isPayment
        ? {
            ...(credential && { id: credential.id }),
            name: draft.name.trim(),
            kind: "payment-card",
            notes: draft.notes.trim(),
            card: {
              cardType: draft.cardType,
              brand: draft.cardBrand.trim(),
              cardholderName: draft.cardholderName.trim(),
              expiryMonth: draft.expiryMonth.trim(),
              expiryYear: draft.expiryYear.trim(),
              billingZip: draft.billingZip.trim(),
              billingAddress: draft.billingAddress.trim(),
            },
            fields: {
              ...(value.trim() ? { number: value.trim() } : {}),
              ...(cvv.trim() ? { cvv: cvv.trim() } : {}),
              ...(pin.trim() ? { pin: pin.trim() } : {}),
            },
          }
        : isId
          ? {
              ...(credential && { id: credential.id }),
              name: draft.name.trim(),
              kind: "id-card",
              notes: draft.notes.trim(),
              idCard: {
                idType: draft.idType,
                holderName: draft.holderName.trim(),
                issuer: draft.issuer.trim(),
                state: draft.state.trim(),
                country: draft.country.trim(),
                issueDate: draft.issueDate.trim(),
                expiryDate: draft.expiryDate.trim(),
                dateOfBirth: draft.dateOfBirth.trim(),
                address: draft.idAddress.trim(),
              },
              fields: {
                ...(value.trim() ? { number: value.trim() } : {}),
                ...(documentNumber.trim() ? { documentNumber: documentNumber.trim() } : {}),
              },
            }
          : {
              ...(credential && { id: credential.id }),
              name: draft.name.trim(),
              kind: draft.kind,
              username: login ? draft.username.trim() : undefined,
              website: login ? draft.website.trim() : undefined,
              notes: draft.notes.trim(),
              value: value ? value : null,
            };
    setSaving(true);
    const id = await attempt(api["link.credentials.save"](input), isNew ? "Credential saved" : "Saved");
    // Typed secret values leave the phone's memory whether or not the call worked.
    input.value = null;
    if (input.fields) input.fields = {};
    setValue("");
    setCvv("");
    setPin("");
    setDocumentNumber("");
    setSaving(false);
    if (id) router.back();
  };

  const runCheck = async () => {
    if (!credential) return;
    setCheck({ running: true });
    const result = await attempt(api["link.credentials.check"](credential.id));
    setCheck({ running: false, ok: result?.ok, message: result?.message });
  };

  const remove = () => {
    if (!credential) return;
    Alert.alert("Remove " + credential.name + "?", linked ? "It stays in " + managerName(credential.source) + "." : "Tools and bots that use it stop working.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => {
          router.back();
          void attempt(api["link.credentials.remove"](credential.id), "Credential removed");
        },
      },
    ]);
  };

  const secretLabel = SECRET_LABEL[draft.kind];
  const checkResult = check.ok === undefined ? undefined : check.ok ? { label: "Works", tone: "success" as const } : { label: "Can't read", tone: "warning" as const };
  const hasSavedCvv = Boolean(credential?.fields?.includes("cvv"));
  const hasSavedPin = Boolean(credential?.fields?.includes("pin"));
  const hasSavedDocNum = Boolean(credential?.fields?.includes("documentNumber"));

  return (
    <Sheet title={isNew ? "New credential" : credential.name} action="Save" onAction={() => void save()} actionDisabled={!isNew && !changed} actionLoading={saving}>
      {isNew && (
        <View style={{ gap: space.sm }}>
          <Segmented options={STANDARD_KINDS} value={draft.kind} onChange={(kind) => set({ kind })} />
          <Segmented options={EXTRA_KINDS} value={draft.kind} onChange={(kind) => set({ kind })} />
        </View>
      )}

      <Field
        label="Name"
        placeholder={draft.kind === "login" ? "GitHub" : draft.kind === "note" ? "Recovery codes" : isPayment ? "Personal Visa" : isId ? "Driver's License" : "OpenAI key"}
        value={draft.name}
        onChangeText={(name) => set({ name })}
        error={shown.name}
        autoFocus={isNew}
        returnKeyType="next"
      />

      {linked ? (
        <Group>
          <Row leading={<CredentialMark credential={credential} />} title={managerName(credential.source)} subtitle={credential.reference} subtitleLines={2} />
        </Group>
      ) : (
        <>
          {draft.kind === "login" && (
            <>
              <Field label="Username" placeholder="name@example.com" value={draft.username} onChangeText={(username) => set({ username })} autoCapitalize="none" autoCorrect={false} keyboardType="email-address" textContentType="username" />
              <Field label="Website" placeholder="https://…" value={draft.website} onChangeText={(website) => set({ website })} autoCapitalize="none" autoCorrect={false} keyboardType="url" textContentType="URL" />
            </>
          )}
          {isPayment && (
            <>
              <View style={{ gap: 6 }}>
                <Label>Card type</Label>
                <Segmented options={CARD_TYPES} value={draft.cardType} onChange={(cardType) => set({ cardType })} />
              </View>
              <Field label="Cardholder name" placeholder="Jane Doe" value={draft.cardholderName} onChangeText={(cardholderName) => set({ cardholderName })} autoCapitalize="words" />
              <SecretField
                key="payment-number"
                label="Card number"
                value={value}
                onChangeText={setValue}
                placeholder={isNew ? "4111 1111 1111 1111" : credential?.card?.last4 ? `Saved •••• ${credential.card.last4}` : "Saved"}
                keyboardType="number-pad"
                error={shown.value}
              />
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <View style={{ flex: 1 }}>
                  <Field label="Exp month (MM)" placeholder="08" value={draft.expiryMonth} onChangeText={(expiryMonth) => set({ expiryMonth })} keyboardType="number-pad" maxLength={2} />
                </View>
                <View style={{ flex: 1 }}>
                  <Field label="Exp year (YYYY)" placeholder="2029" value={draft.expiryYear} onChangeText={(expiryYear) => set({ expiryYear })} keyboardType="number-pad" maxLength={4} />
                </View>
              </View>
              <SecretField label="Security code (CVV)" value={cvv} onChangeText={setCvv} placeholder={hasSavedCvv ? "Saved" : "Optional"} keyboardType="number-pad" maxLength={4} />
              <SecretField label="PIN" value={pin} onChangeText={setPin} placeholder={hasSavedPin ? "Saved" : "Optional"} keyboardType="number-pad" maxLength={12} />
              <Field label="Brand" placeholder="Auto-detected (Visa, Mastercard…)" value={draft.cardBrand} onChangeText={(cardBrand) => set({ cardBrand })} />
              <Field label="Billing ZIP / postal code" placeholder="Optional" value={draft.billingZip} onChangeText={(billingZip) => set({ billingZip })} />
              <Field label="Billing address" placeholder="Optional" value={draft.billingAddress} onChangeText={(billingAddress) => set({ billingAddress })} />
            </>
          )}
          {isId && (
            <>
              <View style={{ gap: 6 }}>
                <Label>ID type</Label>
                <Segmented options={ID_TYPES.slice(0, 3)} value={draft.idType} onChange={(idType) => set({ idType })} />
                <Segmented options={ID_TYPES.slice(3)} value={draft.idType} onChange={(idType) => set({ idType })} />
              </View>
              <Field label="Full name" placeholder="Jane Doe" value={draft.holderName} onChangeText={(holderName) => set({ holderName })} autoCapitalize="words" />
              <SecretField
                key="id-number"
                label="ID number"
                value={value}
                onChangeText={setValue}
                placeholder={isNew ? "License or ID number" : credential?.idCard?.last4 ? `Saved •••• ${credential.idCard.last4}` : "Saved"}
                error={shown.value}
              />
              <SecretField label="Document / audit number" value={documentNumber} onChangeText={setDocumentNumber} placeholder={hasSavedDocNum ? "Saved" : "Optional"} />
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <View style={{ flex: 1 }}>
                  <Field label="State / province" placeholder="TX" value={draft.state} onChangeText={(state) => set({ state })} />
                </View>
                <View style={{ flex: 1 }}>
                  <Field label="Country" placeholder="US" value={draft.country} onChangeText={(country) => set({ country })} />
                </View>
              </View>
              <Field label="Issuing authority" placeholder="DMV, Department of State…" value={draft.issuer} onChangeText={(issuer) => set({ issuer })} />
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <View style={{ flex: 1 }}>
                  <Field label="Issue date" placeholder="YYYY-MM-DD" value={draft.issueDate} onChangeText={(issueDate) => set({ issueDate })} />
                </View>
                <View style={{ flex: 1 }}>
                  <Field label="Expiry date" placeholder="YYYY-MM-DD" value={draft.expiryDate} onChangeText={(expiryDate) => set({ expiryDate })} />
                </View>
              </View>
              <Field label="Date of birth" placeholder="YYYY-MM-DD" value={draft.dateOfBirth} onChangeText={(dateOfBirth) => set({ dateOfBirth })} />
              <Field label="Address on ID" placeholder="Optional" value={draft.idAddress} onChangeText={(idAddress) => set({ idAddress })} />
            </>
          )}
          {!isStructured && (
            <SecretField
              key={draft.kind}
              label={secretLabel}
              value={value}
              onChangeText={setValue}
              placeholder={isNew ? (draft.kind === "api-key" ? "Paste key" : undefined) : "Saved"}
              error={shown.value}
              area={draft.kind === "note"}
            />
          )}
          {draft.kind !== "note" && <Field label="Notes" placeholder="Optional" value={draft.notes} onChangeText={(notes) => set({ notes })} area style={{ minHeight: 88 }} />}
        </>
      )}

      <KeptNote text={linked ? "Read from " + managerName(credential.source) + " when it's used. This phone can't show it." : "Kept encrypted on " + computer + ". This phone can't show it."} />

      {credential && (
        <Group>
          <Row
            leading={<IconTile icon={ShieldCheck} color={colors.info} />}
            title="Check"
            subtitle={check.running ? "Checking…" : check.ok === false ? (check.message ?? "It can't be read right now") : check.ok ? check.message : undefined}
            subtitleLines={3}
            trailing={check.running ? <ActivityIndicator color={colors.muted} /> : checkResult ? <Badge label={checkResult.label} tone={checkResult.tone} /> : undefined}
            onPress={check.running ? undefined : () => void runCheck()}
          />
          {proton && credential.source === "protonpass" && isUnsharedProtonVault(check.message) && (
            <Row title="Share more vaults" onPress={() => router.push({ pathname: "/credentials/manager/[id]", params: { id: "protonpass", share: "1" } })} />
          )}
          <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Remove credential" tone="danger" onPress={remove} />
        </Group>
      )}
    </Sheet>
  );
}

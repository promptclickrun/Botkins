import { MapPin, Plus, User } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { settingsOnline, settingsTarget } from "@/features/settings/SettingsGate";
import { useHostView } from "@/features/settings/useFleet";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Field, Group, IconTile, Loading, Row, Sheet, T } from "@/ui";
import { Modal } from "@/ui/Modal";
import { draftError, draftFields, makeDefault, newAddress, removeAddress, saveDraft, walletProfileAccess, type WalletDraft, type WalletProfile } from "../../../../desktop/src/shared/walletProfile";

export function WalletProfileSection({ refreshKey }: { refreshKey: number }) {
  const target = useApp(settingsTarget);
  const online = useApp(settingsOnline);
  const view = useHostView(target ?? "");
  const meta = view.parts.meta;
  if (!online || !target || meta?.serverId !== target) return null;
  const access = walletProfileAccess(!!view.pairing?.member || meta.you?.kind === "member", meta.capabilities);
  if (access === "hidden") return null;
  if (access === "update") return <T color="muted">Update your computer to manage Wallet contact and shipping addresses.</T>;
  return <Profile key={target} target={target} refreshKey={refreshKey} />;
}

function Profile({ target, refreshKey }: { target: string; refreshKey: number }) {
  const [profile, setProfile] = useState<WalletProfile>();
  const [draft, edit] = useState<WalletDraft>();
  const [busy, setBusy] = useState(false);
  const [markDefault, setDefault] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reload, retry] = useState(0);
  const live = useRef(false);
  useEffect(() => {
    let current = true;
    live.current = true;
    setFailed(false);
    setProfile(undefined);
    void attempt(api.walletProfile()).then(value => {
      if (!current) return;
      setProfile(value);
      setFailed(!value);
    });
    return () => { current = live.current = false; };
  }, [refreshKey, reload]);

  async function save(next: WalletProfile) {
    const state = useApp.getState();
    if (!live.current || busy || target !== settingsTarget(state) || !settingsOnline(state)) return;
    setBusy(true);
    const saved = await attempt(api.walletSaveProfile(next));
    if (!live.current) return;
    setBusy(false);
    if (saved) {
      setProfile(saved);
      edit(undefined);
    }
  }

  if (failed) return <Group><Row title="Wallet details didn't load" value="Retry" onPress={() => retry(reload + 1)} /></Group>;
  if (!profile) return <Loading />;
  const close = () => { if (!busy) edit(undefined); };
  const address = draft && "id" in draft ? draft : undefined;
  const selected = address?.id === profile.defaultAddressId;
  return <View>
    <Group>
      <Row leading={<IconTile icon={User} size={36} />} title="Contact" subtitle={profile.contact.name || "Name, email and phone"} chevron onPress={() => edit(profile.contact)} />
      {profile.addresses.map(item => <Row key={item.id} leading={<IconTile icon={MapPin} size={36} />} title={item.label || item.line1} titleLines={2}
        subtitle={[item.label && item.line1, item.city, item.country].filter(Boolean).join(", ")} subtitleLines={2}
        value={item.id === profile.defaultAddressId ? "Default" : undefined} chevron onPress={() => { setDefault(false); edit(item); }} />)}
      <Row leading={<IconTile icon={Plus} size={36} />} title="Add address" tone="accent" onPress={() => edit(newAddress(profile.contact))} />
    </Group>
    {draft && <Modal visible presentationStyle="pageSheet" onRequestClose={close}>
      <Sheet title={address ? address.id ? "Edit address" : "Add address" : "Edit contact"} onClose={close}
        action="Save" actionDisabled={busy} actionLoading={busy} onAction={() => {
          const problem = draftError(draft);
          if (problem) return Alert.alert(problem);
          const next = saveDraft(profile, draft);
          void save(address?.id && markDefault ? makeDefault(next, address.id) : next);
        }}>
        {draftFields(draft).map(({ key, label, value }) => <Field key={key} label={label} value={value} editable={!busy}
          autoCorrect={false} autoCapitalize={key === "country" ? "characters" : key === "email" ? "none" : "words"}
          keyboardType={key === "phone" ? "phone-pad" : key === "email" ? "email-address" : "default"}
          onChangeText={text => edit({ ...draft, [key]: text })} />)}
        {!!address?.id && <Group>
          {!selected && <Row title="Make default" disabled={busy} toggled={markDefault} onToggle={setDefault} />}
          <Row title="Remove address" tone="danger" disabled={busy} onPress={() => Alert.alert("Remove shipping address?", address.label || address.line1, [
            { text: "Cancel", style: "cancel" },
            { text: "Remove", style: "destructive", onPress: () => void save(removeAddress(profile, address.id)) },
          ])} />
        </Group>}
      </Sheet>
    </Modal>}
  </View>;
}

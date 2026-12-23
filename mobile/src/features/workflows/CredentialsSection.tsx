// Inline "Use Credentials" section & searchable unified credential picker for workflow Agent steps (Mobile).
// Shows Botkins Vault entries + live items from ready password managers (1Password, Bitwarden, Proton Pass),
// with inline Unlock for locked managers and external-trigger opt-in warning/switch.
import { Check, KeyRound, Lock, Plus, RefreshCw, TriangleAlert, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Switch, View } from "react-native";
import { SecretField } from "@/features/credentials/shared";
import type {
  PasswordManagerId,
  PasswordManagerStatus,
  WorkflowCredentialAttachment,
  WorkflowCredentialChoice,
  WorkflowNode,
} from "@/link/types";
import { api, attempt } from "@/state/link";
import { Button, Field, Group, IconButton, Loading, radius, Row, Sheet, space, switchColors, T, Tap, tint, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import { hasExternalTrigger } from "./graph";

const MAX_CREDENTIALS = 10;

export function credentialSourceLabel(source?: string): string {
  switch (source) {
    case "vault":
      return "Vault";
    case "onepassword":
      return "1Password";
    case "bitwarden":
      return "Bitwarden";
    case "protonpass":
      return "Proton Pass";
    default:
      return source || "Vault";
  }
}

type Props = {
  triggerNodes: WorkflowNode[];
  credentials: WorkflowCredentialAttachment[];
  allowExternalCredentials: boolean;
  isOwner: boolean;
  autoOpen?: boolean;
  onAutoOpenHandled?: () => void;
  onChange: (patch: { credentials?: WorkflowCredentialAttachment[]; allowExternalCredentials?: boolean }) => void;
};

export function CredentialsSection({
  triggerNodes,
  credentials,
  allowExternalCredentials,
  isOwner,
  autoOpen = false,
  onAutoOpenHandled,
  onChange,
}: Props) {
  const { colors } = useTheme();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<WorkflowCredentialChoice[]>([]);
  const [managers, setManagers] = useState<PasswordManagerStatus[]>([]);
  const [vaultLocked, setVaultLocked] = useState(false);
  const [unlockingId, setUnlockingId] = useState<PasswordManagerId | null>(null);
  const [unlockSecret, setUnlockSecret] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const loadChoices = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.workflowCredentialChoices({ refresh });
      setItems(Array.isArray(res?.items) ? res.items : []);
      setManagers(Array.isArray(res?.managers) ? res.managers : []);
      setVaultLocked(Boolean(res?.locked));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (autoOpen && isOwner) {
      setPickerOpen(true);
      onAutoOpenHandled?.();
    }
  }, [autoOpen, isOwner, onAutoOpenHandled]);

  useEffect(() => {
    if (!pickerOpen || !isOwner) return;
    void loadChoices(false);
  }, [pickerOpen, isOwner, loadChoices]);

  const attachedIds = useMemo(() => new Set(credentials.map((c) => c.id)), [credentials]);
  const externalTrigger = useMemo(() => hasExternalTrigger(triggerNodes), [triggerNodes]);

  const lockedManagers = useMemo(
    () => managers.filter((m) => m.state === "locked" || m.state === "signed-out" || m.state === "expired"),
    [managers],
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [item.name, item.source, credentialSourceLabel(item.source), item.kind, item.username, item.website, item.reference]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const toggleItem = (item: WorkflowCredentialChoice) => {
    if (!isOwner) return;
    if (attachedIds.has(item.id)) {
      const next = credentials.filter((c) => c.id !== item.id);
      onChange({ credentials: next, ...(next.length === 0 ? { allowExternalCredentials: false } : {}) });
      return;
    }
    if (credentials.length >= MAX_CREDENTIALS) return;
    const entry: WorkflowCredentialAttachment = {
      id: item.id,
      name: item.name,
      source: item.source || "vault",
      ...(item.kind ? { kind: item.kind } : {}),
    };
    onChange({ credentials: [...credentials, entry] });
  };

  const removeCredential = (id: string) => {
    const next = credentials.filter((c) => c.id !== id);
    onChange({ credentials: next, ...(next.length === 0 ? { allowExternalCredentials: false } : {}) });
  };

  const handleUnlock = async (managerId: PasswordManagerId) => {
    if (!unlockSecret.trim()) return;
    setUnlockBusy(true);
    setUnlockError(null);
    const secret = unlockSecret;
    setUnlockSecret("");
    try {
      const status = await attempt(api["link.credentials.unlock"](managerId, { password: secret }));
      if (!status) {
        setUnlockError("Couldn't unlock password manager.");
        return;
      }
      setUnlockingId(null);
      await loadChoices(true);
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnlockBusy(false);
    }
  };

  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <KeyRound size={14} color={colors.muted} />
          <T variant="footnote" color="muted" weight="600">
            Use Credentials
          </T>
        </View>
        {isOwner && credentials.length < MAX_CREDENTIALS && (
          <Button
            title="Use Credentials"
            icon={Plus}
            size="sm"
            variant="secondary"
            onPress={() => setPickerOpen(true)}
          />
        )}
      </View>

      {credentials.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {credentials.map((cred) => (
            <View
              key={cred.id}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: radius.pill,
                backgroundColor: colors.sunken,
                borderWidth: 1,
                borderColor: colors.lineStrong,
                maxWidth: "100%",
              }}
            >
              <KeyRound size={12} color={colors.warning} />
              <T variant="caption" weight="700" numberOfLines={1} style={{ flexShrink: 1 }}>
                {cred.name}
              </T>
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: colors.surface }}>
                <T variant="caption" color="muted">
                  {credentialSourceLabel(cred.source)}
                </T>
              </View>
              {cred.destinations && (
                <T variant="caption" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {cred.destinations.join(", ") || "no destination"}
                </T>
              )}
              {isOwner && (
                <Tap
                  onPress={() => removeCredential(cred.id)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${cred.name}`}
                >
                  <X size={13} color={colors.muted} />
                </Tap>
              )}
            </View>
          ))}
        </View>
      ) : (
        <T variant="caption" color="muted">
          {isOwner
            ? "Attach saved logins, API keys, or cards for this step. Secret values never enter the model."
            : "Only the host owner can attach credentials to workflow steps."}
        </T>
      )}

      {credentials.length > 0 && externalTrigger && (
        <View
          style={{
            padding: space.md,
            borderRadius: radius.md,
            backgroundColor: allowExternalCredentials ? colors.warningSoft : colors.dangerSoft,
            borderWidth: 1,
            borderColor: allowExternalCredentials ? colors.warning : colors.danger,
            gap: space.sm,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
            <TriangleAlert size={15} color={allowExternalCredentials ? colors.warning : colors.danger} />
            <T variant="footnote" style={{ flex: 1 }}>
              This workflow starts from an external trigger (GitHub, webhook, or channel). Confirm you want external events to run steps with credentials.
            </T>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <T variant="footnote" weight="700" style={{ flex: 1 }}>
              Allow credentials with external triggers
            </T>
            <Switch
              value={allowExternalCredentials}
              disabled={!isOwner}
              onValueChange={(val) => onChange({ allowExternalCredentials: val })}
              {...switchColors(colors, allowExternalCredentials)}
            />
          </View>
        </View>
      )}

      <Modal
        visible={pickerOpen && isOwner}
        animationType="slide"
        presentationStyle="pageSheet"
        supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}
        onRequestClose={() => setPickerOpen(false)}
      >
        <Sheet title="Use Credentials" action="Done" onAction={() => setPickerOpen(false)} onClose={() => setPickerOpen(false)}>
          <View style={{ gap: space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Field
                  placeholder="Search vault and password managers…"
                  value={query}
                  onChangeText={setQuery}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
              <IconButton icon={RefreshCw} label="Refresh credentials" onPress={() => void loadChoices(true)} />
            </View>

            {error && (
              <T variant="footnote" color="danger">
                {error}
              </T>
            )}

            {vaultLocked && (
              <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.warningSoft, flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Lock size={15} color={colors.warning} />
                <T variant="footnote" style={{ flex: 1 }}>
                  Botkins Vault is locked on this computer.
                </T>
              </View>
            )}

            {lockedManagers.length > 0 && (
              <Group>
                {lockedManagers.map((m) => (
                  <View key={m.id} style={{ padding: space.md, gap: space.sm }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1 }}>
                        <Lock size={14} color={colors.warning} />
                        <T variant="subhead" weight="600" numberOfLines={1}>
                          {m.name} ({m.state === "locked" ? "Locked" : m.state === "expired" ? "Expired" : "Signed out"})
                        </T>
                      </View>
                      {m.canUnlock && unlockingId !== m.id && (
                        <Button
                          title="Unlock"
                          size="sm"
                          variant="secondary"
                          onPress={() => {
                            setUnlockingId(m.id);
                            setUnlockSecret("");
                            setUnlockError(null);
                          }}
                        />
                      )}
                    </View>
                    {m.message && unlockingId !== m.id && (
                      <T variant="caption" color="muted">
                        {m.message}
                      </T>
                    )}
                    {unlockingId === m.id && (
                      <View style={{ gap: space.sm }}>
                        <SecretField
                          label={`${m.name} master password`}
                          value={unlockSecret}
                          onChangeText={setUnlockSecret}
                          placeholder={unlockBusy ? "Unlocking…" : "Master password"}
                          returnKeyType="go"
                          onSubmitEditing={() => unlockSecret.trim() && void handleUnlock(m.id)}
                          editable={!unlockBusy}
                        />
                        {unlockError && (
                          <T variant="caption" color="danger">
                            {unlockError}
                          </T>
                        )}
                        <View style={{ flexDirection: "row", gap: space.sm }}>
                          <Button
                            title="Unlock"
                            size="sm"
                            loading={unlockBusy}
                            disabled={!unlockSecret.trim()}
                            onPress={() => void handleUnlock(m.id)}
                          />
                          <Button
                            title="Cancel"
                            size="sm"
                            variant="secondary"
                            onPress={() => {
                              setUnlockingId(null);
                              setUnlockSecret("");
                              setUnlockError(null);
                            }}
                          />
                        </View>
                      </View>
                    )}
                  </View>
                ))}
              </Group>
            )}

            {loading ? (
              <Loading />
            ) : filteredItems.length === 0 ? (
              <T variant="footnote" color="muted">
                {items.length === 0 ? "No credentials available yet." : "No matching credentials."}
              </T>
            ) : (
              <Group>
                {filteredItems.map((item) => {
                  const selected = attachedIds.has(item.id);
                  const subtitle = [credentialSourceLabel(item.source), item.username, item.website].filter(Boolean).join(" · ");
                  return (
                    <Row
                      key={item.id}
                      title={item.name}
                      subtitle={subtitle}
                      subtitleLines={1}
                      leading={
                        <View
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: 6,
                            alignItems: "center",
                            justifyContent: "center",
                            backgroundColor: selected ? colors.accent : tint(colors.muted, 0.14),
                          }}
                        >
                          {selected ? <Check size={14} color={colors.onAccent} strokeWidth={2.6} /> : <KeyRound size={13} color={colors.muted} />}
                        </View>
                      }
                      onPress={() => toggleItem(item)}
                    />
                  );
                })}
              </Group>
            )}
          </View>
        </Sheet>
      </Modal>
    </View>
  );
}

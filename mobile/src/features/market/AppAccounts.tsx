import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import type { McpCatalogAdded, McpCatalogEntry } from "@/link/types";
import { useCan, useHostMember } from "@/state/hooks";
import { api, callHost } from "@/state/link";
import { Badge, Button, Chip, Field, Group, Label, Row, Sheet, space, T } from "@/ui";
import { shownText } from "@/ui/shownText";
import { accountDraft, accountGroups, accountInfo, accountPlan, chooseProvider, existingAccount, MAIL_ACCESS, type AppAccount } from "../../../../desktop/src/shared/appAccounts";
import { SecretField } from "../credentials/shared";
import { InstallBotsPicker, useInstallBots } from "../settings/InstallBotsPicker";
import { signInTool } from "../tools/signIn";
import { BrandIcon } from "./art";
import { addOptions, connectsLines, openableUrl } from "./catalog";
import { loadMcpCatalog } from "./data";

const reconnect = "Reconnect to the same computer and try again.";
const message = (error: unknown) => error instanceof Error ? error.message : "Couldn't update this account. Try again.";
const choices = { flexDirection: "row", flexWrap: "wrap", gap: space.sm } as const;

export function AppAccounts({ entry, loadError, startAdding }: { entry: McpCatalogEntry; loadError?: string; startAdding: boolean }) {
  const owner = !useHostMember();
  const allowed = useCan("mcp", "use");
  const canToggle = useCan("mcp", "manage");
  const target = useInstallBots(entry.id);
  const [form, setForm] = useState<{ edit?: AppAccount } | undefined>(allowed && startAdding ? {} : undefined);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<string>();
  const [error, setError] = useState("");
  const disabled = busy || !target.online;
  const connects = connectsLines(entry);

  async function change(action: (host: string) => Promise<unknown>) {
    if (!target.host || !target.current()) return setError(reconnect);
    setBusy(true);
    setError("");
    try {
      await action(target.host);
      await loadMcpCatalog();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function signIn(id: string) {
    if (!target.host || !target.current()) return setError(reconnect);
    setWaiting(id);
    setError("");
    try {
      await signInTool(id, target.host);
    } catch (e) {
      setError(message(e));
    } finally {
      setWaiting(undefined);
      void loadMcpCatalog();
    }
  }
  function saved(result: McpCatalogAdded) {
    setForm(undefined);
    void loadMcpCatalog();
    if (result.next === "sign-in") void signIn(result.serverId);
  }
  function remove(account: AppAccount, name: string) {
    Alert.alert(`Remove “${name}” from ${entry.name}?`, "Bots lose access to this account. Its saved sign-in and keys are deleted from your computer.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove account", style: "destructive", onPress: () => void change(() => api["mcpCatalog.removeAccount"](account.serverId)) },
    ]);
  }
  if (allowed && form) return <AccountForm entry={entry} owner={owner} edit={form.edit} saved={saved} close={() => setForm(undefined)} />;

  return (
    <Sheet title={entry.name}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <BrandIcon id={entry.id} name={entry.name} size={48} />
        <T variant="subhead" color="ink2" style={{ flex: 1 }}>{entry.description}</T>
      </View>
      <T variant="footnote" color="muted">Bots use your accounts in your chats. If you have none for this app, they use the shared account.</T>
      {accountGroups(entry.accounts, owner).map(group => (
        <View key={group.title}>
          <Label>{group.title}</Label>
          <Group>
            {group.accounts.map(account => {
              const { serverId } = account;
              const info = accountInfo(entry, account, owner, waiting);
              const { signing, status } = info;
              return (
                <View key={serverId} style={{ padding: space.lg, gap: space.sm }}>
                  <View style={{ ...choices, alignItems: "center", justifyContent: "space-between" }}>
                    <T variant="headline" style={{ flexShrink: 1 }}>{info.name}</T>
                    <Badge label={status} wrap tone={signing || !account.enabled ? "neutral" : info.attention ? "warning" : "success"} />
                  </View>
                  {!!info.detail && <T variant="subhead" color="muted">{info.detail}</T>}
                  {allowed && info.remove && (
                    <View style={choices}>
                      {info.manage && entry.auth === "oauth" && (signing ? (
                        <Button title="Cancel sign-in" size="sm" variant="secondary" disabled={disabled} onPress={() => void change(host => callHost(host, "cancelMcpSignIn", serverId))} />
                      ) : !account.signedIn && (
                        <Button title="Sign in" size="sm" disabled={disabled || !!waiting} onPress={() => void signIn(serverId)} />
                      ))}
                      {info.manage && (entry.auth === "mail" || entry.auth === "key") && (
                        <Button title={entry.auth === "mail" ? "Edit" : account.keysSet ? "Change key" : "Add key"} variant="secondary" size="sm" disabled={disabled} onPress={() => { setError(""); setForm({ edit: account }); }} />
                      )}
                      {info.manage && canToggle && <Button title={account.enabled ? "Turn off" : "Turn on"} variant="secondary" size="sm" disabled={disabled || signing} onPress={() => void change(host => callHost(host, "setMcpServerEnabled", serverId, !account.enabled))} />}
                      <Button title="Remove" size="sm" variant="danger" disabled={disabled || signing} onPress={() => remove(account, info.name)} />
                    </View>
                  )}
                </View>
              );
            })}
          </Group>
        </View>
      ))}
      {!!(error || loadError) && <T accessibilityRole="alert" color="danger" variant="subhead">{error || loadError}</T>}
      {allowed && <Button title="Add account" wide disabled={disabled || !!waiting} onPress={() => { setError(""); setForm({}); }} />}
      <View>
        <Label>How it connects</Label>
        <Group>
          <Row title="Runs" subtitle={entry.local || connects.how} subtitleLines={0} />
          <Row title="Sign-in" subtitle={connects.auth} subtitleLines={0} />
          {!!entry.url && <Row title="Address" subtitle={shownText(entry.url)} subtitleLines={0} />}
          {!!entry.command && <Row title="Command" subtitle={shownText(entry.command)} subtitleLines={0} />}
          {openableUrl(entry.docs) && <Row title="Docs" tone="accent" chevron onPress={() => void WebBrowser.openBrowserAsync(entry.docs).catch(e => setError(message(e)))} />}
        </Group>
      </View>
    </Sheet>
  );
}

type FormProps = { entry: McpCatalogEntry; owner: boolean; edit?: AppAccount; saved: (result: McpCatalogAdded) => void; close: () => void };

function AccountForm({ entry, owner, edit, saved, close }: FormProps) {
  const selection = useInstallBots(entry.id);
  const [draft, setDraft] = useState(() => accountDraft(entry, owner, edit));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const password = useRef("");
  const keys = useRef<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const mail = entry.auth === "mail";
  const provider = entry.providers?.find(p => p.id === draft.provider);
  const existing = edit ?? existingAccount(entry, draft.shared);
  const stdio = entry.transport === "stdio";
  const action = existing ? "Save changes" : entry.auth === "oauth" ? "Connect" : "Add account";
  useEffect(() => () => { password.current = ""; keys.current = {}; }, []);

  async function submit(confirmed = false) {
    if (submitting.current) return;
    if (!selection.current()) return setError(reconnect);
    const plan = accountPlan(entry, draft, owner, selection.bots, !!password.current, edit);
    if (plan.error !== undefined) return setError(plan.error);
    const missing = entry.keys.find(key => !keys.current[key.id]?.trim());
    if (missing) return setError(`Enter the ${missing.label}.`);
    if (stdio && !entry.command) return setError("The command is missing. Refresh the catalog.");
    if (stdio && !confirmed) {
      Alert.alert("Start this on your computer?", shownText(entry.command ?? ""), [
        { text: "Cancel", style: "cancel" }, { text: "Start", onPress: () => void submit(true) },
      ]);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const request = plan.mail
        ? api["mcpCatalog.addMail"](plan.mail, password.current || undefined, plan.options)
        : api["mcpCatalog.add"](entry.id, { ...plan.options, ...addOptions(entry, keys.current, confirmed) });
      password.current = "";
      keys.current = {};
      setRevision(n => n + 1);
      saved(await request);
    } catch (e) {
      setError(message(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet title={`${edit ? "Edit" : "Add"} ${entry.name} account`} onClose={() => { if (!busy) close(); }}>
      {owner && !edit ? (
        <View style={choices}>
          {[true, false].map(shared => <Chip key={String(shared)} label={shared ? "For everyone" : "Just me"} selected={shared === draft.shared} onPress={busy ? undefined : () => setDraft({ ...draft, shared })} />)}
        </View>
      ) : <T variant="subhead" color="muted">{draft.shared ? "For everyone" : "Just me"}</T>}
      {!!existing && !edit && <T variant="footnote" color="muted">This updates {existing.label || existing.serverName} and keeps its bot assignments.</T>}
      {mail && (
        <View>
          <Label>Provider</Label>
          <View style={choices}>
            {entry.providers?.map(p => <Chip key={p.id} label={p.name} selected={p.id === draft.provider} onPress={busy ? undefined : () => setDraft(chooseProvider(draft, p.id))} />)}
          </View>
          {!!provider?.hint && <T variant="footnote" color="muted" style={{ marginTop: space.sm }}>{provider.hint}</T>}
        </View>
      )}
      <Field label="Label (optional)" placeholder="Work" maxLength={60} editable={!busy} value={draft.label} onChangeText={label => setDraft({ ...draft, label })} />
      {mail && <>
        <Field label="Email" keyboardType="email-address" autoCapitalize="none" autoCorrect={false} editable={!busy} value={draft.email} onChangeText={email => setDraft({ ...draft, email })} />
        <SecretField key={revision} label="Password or app password" placeholder={edit ? "Leave blank to keep it" : undefined} editable={!busy} onChangeText={value => { password.current = value; }} />
        {(provider?.custom || !!edit?.mail?.username && edit.mail.username !== edit.email) && <Field label="Username (if different)" autoCapitalize="none" autoCorrect={false} editable={!busy} value={draft.username} onChangeText={username => setDraft({ ...draft, username })} />}
        {provider?.custom && <>
          <Field label="IMAP server" placeholder="imap.example.com:993" autoCapitalize="none" autoCorrect={false} editable={!busy} value={draft.imap} onChangeText={imap => setDraft({ ...draft, imap })} />
          <Field label="SMTP server" placeholder="smtp.example.com:465" autoCapitalize="none" autoCorrect={false} editable={!busy} value={draft.smtp} onChangeText={smtp => setDraft({ ...draft, smtp })} />
          <Group><Row title="SMTP STARTTLS" titleLines={0} disabled={busy} toggled={draft.starttls} onToggle={starttls => setDraft({ ...draft, starttls })} /></Group>
        </>}
        <View>
          <Label>What bots may do</Label>
          <Group>
            {MAIL_ACCESS.map(({ id, label, help }) => <Row key={id} title={label} subtitle={help} titleLines={0} subtitleLines={0} toggled={draft[id]} disabled={id === "read" || busy} onToggle={value => setDraft({ ...draft, [id]: value })} />)}
          </Group>
        </View>
        <T variant="footnote" color="muted">Botkins keeps the password in your vault. The first time, it downloads and runs Himalaya {entry.version} ({entry.license}) on your computer.</T>
      </>}
      {stdio && <View>
        <Label>Runs on your computer</Label>
        <T variant="mono" selectable>{shownText(entry.command ?? "")}</T>
        <T variant="footnote" color="muted">{[entry.license, entry.env?.map(name => shownText(name)).join(", ")].filter(Boolean).join(" · ")}</T>
      </View>}
      {!!entry.local && <T variant="subhead" color="warning">{entry.local}</T>}
      {entry.keys.map(key => <SecretField key={key.id + revision} label={key.label} placeholder={key.hint} editable={!busy} onChangeText={value => { keys.current[key.id] = value; }} />)}
      {!existing && <InstallBotsPicker selection={selection} busy={busy} />}
      {!!error && <T accessibilityRole="alert" variant="subhead" color="danger">{error}</T>}
      <Button title={busy ? mail ? "Setting up Himalaya Mail…" : "Saving…" : action} wide wrapLabel disabled={busy || !selection.online || (!existing && !selection.bots)} onPress={() => void submit()} />
      <Button title="Cancel" variant="ghost" wide disabled={busy} onPress={close} />
    </Sheet>
  );
}

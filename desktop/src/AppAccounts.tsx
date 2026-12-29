import { useRef, useState } from "react";
import { Switch } from "glisse";
import { BrandIcon } from "./BrandIcon";
import { InstallBotsPicker, validInstallBots, type InstallBotsSelection, type InstallTarget } from "./InstallBotsPicker";
import { useAsk } from "./Pages";
import { Group, Sheet, SwitchRow, errorText } from "./SettingsRows";
import { accountDraft, accountGroups, accountInfo, accountPlan, chooseProvider, existingAccount, MAIL_ACCESS, type AppAccount } from "./shared/appAccounts";
import { teamCan } from "./teamAccess";
import type { McpCatalogAdded, McpCatalogEntry } from "./types";

const api = window.botkins;
type Props = { entry: McpCatalogEntry; target: InstallTarget };

export function AppAccounts({ entry, target, open, reload }: Props & { open?: (id: string) => void; reload: () => void }) {
  const owner = !target.isMember;
  const allowed = teamCan(target.targetState, "mcp", "use");
  const [form, setForm] = useState<{ edit?: AppAccount }>();
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<string>();
  const [error, setError] = useState("");
  const dialogs = useAsk();
  const root = useRef<HTMLDivElement>(null);
  const disabled = busy || target.offline;
  const connect = open && !entry.accounts?.some(account => account.mine || account.shared);

  async function run(change: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try {
      await change();
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function signIn(id: string) {
    setWaiting(id);
    setError("");
    try {
      await api.signInMcpServer(id);
    } catch (e) {
      if (!/cancel/i.test(errorText(e))) setError(errorText(e));
    } finally {
      setWaiting(undefined);
      reload();
    }
  }
  function saved(result: McpCatalogAdded) {
    if (!root.current) return;
    setForm(undefined);
    reload();
    if (result.next === "sign-in") void signIn(result.serverId);
  }
  async function remove(account: AppAccount, name: string) {
    const confirmed = await dialogs.ask({
      title: `Remove “${name}” from ${entry.name}?`, confirm: "Remove account", danger: true,
      body: "Bots lose access to this account. Its saved sign-in and keys are deleted from this computer.",
    });
    if (confirmed && root.current) void run(() => api["mcpCatalog.removeAccount"](account.serverId));
  }

  return (
    <div ref={root} className="set-row stacked catalog-account" aria-label={entry.name} role="group">
      <div className="catalog-account-line">
        {open && (
          <button type="button" className="plugin-listing" onClick={() => open(entry.id)}>
            <BrandIcon id={entry.id} name={entry.name} letter={entry.icon.letter} size={36} />
            <span className="plugin-listing-copy"><strong>{entry.name}</strong><small>{entry.description}</small></span>
          </button>
        )}
        {allowed && <button type="button" className={"set-button" + (open ? "" : " primary")} disabled={disabled || !!waiting}
          aria-label={connect ? "Connect " + entry.name : undefined} onClick={() => { setError(""); setForm({}); }}>
          {connect ? "Connect" : "Add account"}
        </button>}
      </div>
      {accountGroups(entry.accounts, owner).map(group => (
        <div className="catalog-account-group" key={group.title}>
          <strong>{group.title}</strong>
          {group.accounts.map(account => {
            const { serverId } = account;
            const info = accountInfo(entry, account, owner, waiting);
            const { signing, status } = info;
            return (
              <div key={serverId} className="catalog-account-line">
                <div className="set-label">
                  <span>{info.name}</span>
                  {info.detail && <small>{info.detail}</small>}
                </div>
                <span className={"app-badge " + (signing || !account.enabled ? "" : info.attention ? "warn" : "ok")}>{status}</span>
                {allowed && info.manage && <>
                  {entry.auth === "oauth" && (signing ? (
                    <button type="button" className="set-button" disabled={disabled} onClick={() => void run(() => api.cancelMcpSignIn(serverId))}>Cancel</button>
                  ) : !account.signedIn && (
                    <button type="button" className="set-button" disabled={disabled || !!waiting} onClick={() => void signIn(serverId)}>Sign in</button>
                  ))}
                  {(entry.auth === "mail" || entry.auth === "key") && (
                    <button type="button" className="set-button" disabled={disabled} onClick={() => { setError(""); setForm({ edit: account }); }}>
                      {entry.auth === "mail" ? "Edit" : account.keysSet ? "Change key" : "Add key"}
                    </button>
                  )}
                  {teamCan(target.targetState, "mcp", "manage") && (
                    <Switch aria-label={"Enable " + info.name} checked={account.enabled} disabled={disabled || signing} onCheckedChange={on => void run(() => api.setMcpServerEnabled(serverId, on))} />
                  )}
                </>}
                {allowed && info.remove && <button type="button" className="set-button danger" disabled={disabled || signing} onClick={() => void remove(account, info.name)}>Remove</button>}
              </div>
            );
          })}
        </div>
      ))}
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      {dialogs.node}
      {allowed && form && <AccountForm entry={entry} target={target} edit={form.edit} close={() => setForm(undefined)} saved={saved} />}
    </div>
  );
}

function AccountForm({ entry, target, edit, close, saved }: Props & { edit?: AppAccount; close: () => void; saved: (result: McpCatalogAdded) => void }) {
  const owner = !target.isMember;
  const mail = entry.auth === "mail";
  const [draft, setDraft] = useState(() => accountDraft(entry, owner, edit));
  const [bots, setBots] = useState<InstallBotsSelection>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const password = useRef<HTMLInputElement>(null);
  const keys = useRef<Record<string, HTMLInputElement | null>>({});
  const provider = entry.providers?.find(p => p.id === draft.provider);
  const existing = edit ?? existingAccount(entry, draft.shared);
  const selected = validInstallBots(bots, target);
  const stdio = entry.transport === "stdio";
  const dialogs = useAsk();
  const action = existing ? "Save changes" : entry.auth === "oauth" ? "Connect" : "Add account";

  async function submit() {
    if (submitting.current || target.offline) return;
    const plan = accountPlan(entry, draft, owner, selected, !!password.current?.value, edit);
    if (plan.error !== undefined) return setError(plan.error);
    const missing = entry.keys.find(key => !keys.current[key.id]?.value.trim());
    if (missing) return setError(`Enter the ${missing.label}.`);
    if (stdio && !entry.command) return setError("The command is missing. Refresh the catalog.");
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (stdio && !await dialogs.ask({ title: "Start this on your computer?", body: entry.command, confirm: "Start" })) return;
      const request = plan.mail
        ? api["mcpCatalog.addMail"](plan.mail, password.current?.value || undefined, plan.options)
        : api["mcpCatalog.add"](entry.id, {
            ...plan.options,
            ...(stdio && { confirm: entry.command }),
            ...(entry.keys.length && { keys: Object.fromEntries(entry.keys.map(key => [key.id, keys.current[key.id]!.value])) }),
          });
      if (password.current) password.current.value = "";
      for (const node of Object.values(keys.current)) if (node) node.value = "";
      saved(await request);
    } catch (e) {
      setError(errorText(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet title={`${edit ? "Edit" : "Add"} ${entry.name} account`} close={() => { if (!busy) close(); }} submit={() => void submit()} footer={<>
      {error && <span className="int-sheet-error" role="alert">{error}</span>}
      {busy && <span role="status" className="int-foot-left">{mail ? "Setting up Himalaya Mail…" : "Saving…"}</span>}
      <button type="button" className="set-button" disabled={busy} onClick={close}>Cancel</button>
      <button type="submit" className="set-button primary" disabled={busy || target.offline || (!existing && !selected)}>{action}</button>
    </>}>
      <fieldset className="catalog-fields" disabled={busy}>
        {owner && !edit ? (
          <div className="plugin-market-chips" role="group" aria-label="Who can use this account">
            {[true, false].map(shared => <button key={String(shared)} type="button" className={shared === draft.shared ? "selected" : ""} aria-pressed={shared === draft.shared} onClick={() => setDraft({ ...draft, shared })}>{shared ? "For everyone" : "Just me"}</button>)}
          </div>
        ) : <span className="int-hint">{draft.shared ? "For everyone" : "Just me"}</span>}
        {existing && !edit && <span className="int-hint">This updates {existing.label || existing.serverName} and keeps its bot assignments.</span>}
        {entry.local && <span className="int-hint">{entry.local}</span>}
        {mail && (
          <div className="int-field">
            <span className="int-field-label">Provider</span>
            <div className="plugin-market-chips" role="group" aria-label="Provider">
              {entry.providers?.map(p => <button key={p.id} type="button" className={draft.provider === p.id ? "selected" : ""} aria-pressed={draft.provider === p.id} onClick={() => setDraft(chooseProvider(draft, p.id))}>{p.name}</button>)}
            </div>
            {provider?.hint && <small className="int-hint">{provider.hint}</small>}
          </div>
        )}
        <label>Label (optional)<input placeholder="Work" maxLength={60} value={draft.label} onChange={e => setDraft({ ...draft, label: e.target.value })} /></label>
        {mail && <>
          <label>Email<input inputMode="email" autoComplete="off" spellCheck={false} value={draft.email} onChange={e => setDraft({ ...draft, email: e.target.value })} /></label>
          <label>Password or app password<input ref={password} type="password" autoComplete="off" placeholder={edit ? "Leave blank to keep it" : undefined} /></label>
          {(provider?.custom || edit?.mail?.username && edit.mail.username !== edit.email) && <label>Username (if different)<input value={draft.username} onChange={e => setDraft({ ...draft, username: e.target.value })} /></label>}
          {provider?.custom && <>
            <label>IMAP server<input placeholder="imap.example.com:993" value={draft.imap} onChange={e => setDraft({ ...draft, imap: e.target.value })} /></label>
            <label>SMTP server<input placeholder="smtp.example.com:465" value={draft.smtp} onChange={e => setDraft({ ...draft, smtp: e.target.value })} /></label>
            <SwitchRow label="SMTP STARTTLS" checked={draft.starttls} onChange={starttls => setDraft({ ...draft, starttls })} />
          </>}
          <Group title="What bots may do">
            {MAIL_ACCESS.map(({ id, label, help }) => <SwitchRow key={id} label={label} help={help} checked={draft[id]} disabled={id === "read" || busy} onChange={value => setDraft({ ...draft, [id]: value })} />)}
          </Group>
          <small className="int-hint">Botkins keeps the password in your vault. The first time, it downloads and runs Himalaya {entry.version} ({entry.license}) on your computer.</small>
        </>}
        {stdio && <div className="int-field"><strong className="int-field-label">Runs on your computer</strong><pre className="plugin-command">{entry.command}</pre><small className="int-hint">{[entry.license, entry.env?.join(", ")].filter(Boolean).join(" · ")}</small></div>}
        {entry.keys.map(key => <label key={key.id}>{key.label}<input type="password" autoComplete="off" ref={node => { keys.current[key.id] = node; }} placeholder={key.hint} /></label>)}
        {!existing && <InstallBotsPicker target={target} value={bots} onChange={setBots} disabled={busy} />}
      </fieldset>
      {dialogs.node}
    </Sheet>
  );
}

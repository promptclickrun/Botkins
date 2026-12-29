export const APP_ACCOUNTS = "app-accounts-v1";

export type AppAccount = {
  serverId: string;
  serverName: string;
  label: string | null;
  person?: string;
  shared: boolean;
  mine: boolean;
  enabled: boolean;
  added: boolean;
  signedIn?: boolean;
  signingIn?: boolean;
  keysSet?: boolean;
  allows?: { read: boolean; organize: boolean; send: boolean };
  email?: string | null;
  /** Only supplied for editable mailboxes. A missing config has no saved destination. */
  mail?: { provider: string; email: string | null; username: string | null; imap: string | null; smtp: string | null; starttls: boolean } | null;
};
export type MailProvider = { id: string; name: string; hint?: string; custom: boolean };
type Bots = "all" | string[];
export type MailSettings = {
  provider: string;
  email: string;
  username?: string;
  imap?: string;
  smtp?: string;
  starttls?: boolean;
  label?: string;
  organize?: boolean;
  send?: boolean;
  serverId?: string;
  bots?: Bots;
};
type App = { auth: "oauth" | "key" | "mail" | "none"; accounts?: AppAccount[]; providers?: MailProvider[] };

/** Count a catalog app once, even if several usable accounts are connected to it. */
export function appConnected(entry: App & {
  added: boolean; enabled?: boolean; signedIn?: boolean; signingIn?: boolean; keysSet?: boolean; keys?: unknown[];
}): boolean {
  if (!entry.accounts?.length) return entry.added && entry.enabled !== false &&
    (entry.auth !== "oauth" || !entry.signingIn && !!entry.signedIn) && (!(entry.auth === "key" || entry.keys?.length) || entry.keysSet === true);
  return entry.accounts.some(account => (account.shared || account.mine) && account.added && account.enabled &&
    !account.signingIn && (entry.auth !== "oauth" || account.signedIn) && (entry.auth !== "key" || account.keysSet));
}

// A mixed-version computer can list the program before it supports the account calls.
export function catalogForHost<T extends { entries: App[] }>(catalog: T | undefined, supported: boolean): T | undefined {
  if (supported || !catalog?.entries.some(app => app.auth === "mail")) return catalog;
  return { ...catalog, entries: catalog.entries.filter(app => app.auth !== "mail") };
}

export function accountGroups(accounts: AppAccount[] = [], owner: boolean) {
  return [
    { title: "Yours", accounts: accounts.filter(a => !a.shared && a.mine) },
    { title: "Shared by owner", accounts: accounts.filter(a => a.shared) },
    { title: "Other members", accounts: owner ? accounts.filter(a => !a.shared && !a.mine) : [] },
  ].filter(group => group.accounts.length);
}

export function accountInfo(app: App, account: AppAccount, owner: boolean, waiting?: string) {
  const manage = account.shared ? owner : account.mine;
  const name = account.label || account.email || account.serverName;
  const scopes = account.allows;
  const detail = [account.email !== name && account.email, scopes && (scopes.organize || scopes.send
    ? ["Read", scopes.organize && "organize", scopes.send && "send"].filter(Boolean).join(", ") : "Read only")].filter(Boolean).join(" · ");
  const signing = waiting === account.serverId || !!account.signingIn;
  const status = signing ? "Signing in…" : !account.enabled ? "Off"
    : app.auth === "oauth" ? account.signedIn ? "Signed in" : "Needs sign-in"
    : app.auth === "key" ? account.keysSet ? "Key saved" : "Needs a key" : "Added";
  const attention = !signing && account.enabled && (app.auth === "oauth" && !account.signedIn || app.auth === "key" && !account.keysSet);
  return { name, detail, status, signing, attention, manage, remove: owner || manage };
}

export const MAIL_ACCESS = [
  { id: "read", label: "Read", help: "Search and read mail and attachments." },
  { id: "organize", label: "Organize", help: "Flag, move and delete mail." },
  { id: "send", label: "Send", help: "A message can ask a bot to send mail from this account." },
] as const;

// Secrets stay in the input, never in this draft or a validation result.
export function accountDraft(app: App, owner: boolean, edit?: AppAccount) {
  const mail = edit?.mail;
  const email = edit?.email ?? mail?.email ?? "";
  return {
    shared: owner && (edit?.shared ?? true), label: edit?.label ?? "", email,
    // Never guess the destination of a saved password when the host did not report it.
    provider: edit ? mail?.provider ?? "" : app.providers?.[0]?.id ?? "",
    username: mail?.username === email ? "" : mail?.username ?? "",
    imap: mail?.imap ?? "", smtp: mail?.smtp ?? "", starttls: mail?.starttls ?? false,
    read: true, organize: edit?.allows?.organize ?? false, send: edit?.allows?.send ?? false,
  };
}
type AccountDraft = ReturnType<typeof accountDraft>;

export function chooseProvider(draft: AccountDraft, provider: string): AccountDraft {
  return provider === draft.provider ? draft : { ...draft, provider, username: "" };
}

// Ordinary catalog apps reconfigure one account per scope. Mail can have several.
export function existingAccount(app: App, shared: boolean) {
  return app.auth === "mail" ? undefined : app.accounts?.find(a => shared ? a.shared : !a.shared && a.mine);
}

function validServer(value: string) {
  const match = /^([a-z0-9.-]{1,253}):(\d{1,5})$/i.exec(value.trim());
  return !!match && Number(match[2]) > 0 && Number(match[2]) <= 65535 &&
    match[1].split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

type AccountPlan =
  | { error: string; options?: never; mail?: never }
  | { error?: never; options: { shared?: boolean; label?: string; bots?: Bots }; mail?: MailSettings };

export function accountPlan(app: App, draft: AccountDraft, owner: boolean, bots: Bots | null | undefined, hasPassword: boolean, edit?: AppAccount): AccountPlan {
  const shared = owner && (edit?.shared ?? draft.shared);
  const scope = owner ? { shared } : {};
  if (edit && !app.accounts?.some(a => a.serverId === edit.serverId && accountInfo(app, a, owner).manage)) {
    return { error: "This account is no longer available. Close the form and refresh the list." };
  }
  const existing = edit ?? existingAccount(app, shared);
  if (!existing && !bots?.length) return { error: "Choose which bots can use this account." };
  const label = draft.label.trim();
  const fields = { ...(!existing && bots && { bots }), ...((label || edit?.label) && { label }) };
  if (app.auth !== "mail") return { options: { ...scope, ...fields } };

  const provider = app.providers?.find(p => p.id === draft.provider);
  if (!provider) return { error: "Choose your mail provider." };
  const email = draft.email.trim();
  if (!/^[^\s@"\\]{1,64}@[a-z0-9.-]{1,253}$/i.test(email)) return { error: "Enter your email address." };
  if (!edit && !hasPassword) return { error: "Enter your password or app password." };
  if (provider.custom) {
    if (!validServer(draft.imap)) return { error: "Enter the IMAP server as host:port, such as imap.example.com:993." };
    if (!validServer(draft.smtp)) return { error: "Enter the SMTP server as host:port, such as smtp.example.com:465." };
  }
  return {
    options: scope,
    mail: {
      ...fields, ...(edit && { serverId: edit.serverId }), provider: provider.id, email,
      ...(draft.username.trim() && { username: draft.username.trim() }),
      ...(provider.custom && { imap: draft.imap.trim(), smtp: draft.smtp.trim(), starttls: draft.starttls }),
      organize: draft.organize, send: draft.send,
    },
  };
}

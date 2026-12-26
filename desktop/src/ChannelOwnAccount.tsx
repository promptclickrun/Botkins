// Settings › Channels › a channel: "Your account". The accounts the owner writes from on this connection; a message from
// one of them is theirs, so its turn follows their approval setting.
import { X } from "lucide-react";
import { useState } from "react";
import { Row } from "./SettingsRows";
import type { ChannelConnection, ChannelKind, ChannelOwnerAccount } from "./types";

/** What to type, by service. */
const ACCOUNT: Record<ChannelKind, string> = {
  imessage: "Phone number or Apple Account email",
  telegram: "Telegram ID or @username",
  slack: "Slack member ID, like U012AB3CD",
  discord: "Discord user ID or username",
};

/** The people of an allowlist, as one-tap choices. */
export function allowlistPeople(allowlist: ChannelConnection["policy"]["allowlist"] = []): Array<{ id: string; name: string }> {
  return allowlist.map((entry) => (typeof entry === "string" ? { id: entry, name: entry } : { id: entry.senderId, name: entry.display || entry.senderId }));
}

/** Whether two entries name one account, so it is offered and added once. The computer does the real matching. */
function same(kind: ChannelKind, a: string, b: string): boolean {
  const [x, y] = [a, b].map((text) => text.trim().replace(/^@/, "").toLowerCase()) as [string, string];
  if (x === y) return true;
  if (kind !== "imessage") return false;
  // A phone number however it is typed, with or without the country code.
  const digits = (text: string) => (/^\+?[\d\s().-]+$/.test(text) ? text.replace(/\D/g, "") : "");
  const [short, long] = [digits(x), digits(y)].sort((p, q) => p.length - q.length) as [string, string];
  return short.length >= 10 && long.endsWith(short);
}

export default function ChannelOwnAccount({
  conn,
  busy,
  save,
  confirmRemove,
}: {
  conn: ChannelConnection;
  busy: boolean;
  /** Saves the whole list. */
  save: (accounts: ChannelOwnerAccount[], note: string) => void;
  confirmRemove: (account: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const accounts = conn.policy.ownerAccounts ?? [];
  const has = (account: string) => accounts.some((entry) => same(conn.kind, entry.account, account));
  // "chat-…" stands for a sender iMessage gave no handle for.
  const choices = allowlistPeople(conn.policy.allowlist).filter((person) => !has(person.id) && !person.id.startsWith("chat-"));
  const add = (account: string) => {
    const text = account.trim();
    if (!text || has(text)) return;
    save([...accounts, { account: text }], `Added ${text} as your account.`);
    setDraft("");
  };
  const help = [
    "Messages from you follow your approval setting.",
    conn.kind === "imessage" && "SMS and RCS don't count.",
    conn.policy.toolProfile === "restricted" && "Restricted tools stay off.",
  ].filter(Boolean).join(" ");

  return (
    <Row label="Your account" help={help} stacked>
      {(id, describedBy) => (
        <div className="channel-own">
          {accounts.length > 0 && (
            <ul className="channel-own-line" aria-label="Your accounts">
              {accounts.map((entry) => (
                <li key={entry.account} className="channel-own-chip">
                  <span>{entry.account}</span>
                  <button
                    type="button"
                    className="int-icon"
                    aria-label={`Remove ${entry.account}`}
                    title="Remove"
                    disabled={busy}
                    onClick={async () => {
                      if (await confirmRemove(entry.account))
                        save(accounts.filter((other) => other.account !== entry.account), `Removed ${entry.account}.`);
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="channel-own-add">
            <input
              id={id}
              aria-describedby={describedBy}
              type="text"
              className="set-input"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              placeholder={ACCOUNT[conn.kind]}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) add(draft);
              }}
            />
            <button type="button" className="set-button" disabled={busy || !draft.trim()} onClick={() => add(draft)}>
              Add
            </button>
          </div>
          {choices.length > 0 && (
            <div className="channel-own-line" role="group" aria-label="From your allowlist">
              <small>From your allowlist</small>
              {choices.map((person) => (
                <button key={person.id} type="button" className="set-button" disabled={busy} title={person.id} onClick={() => add(person.id)}>
                  {person.name === person.id ? person.id : `${person.name} · ${person.id}`}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </Row>
  );
}

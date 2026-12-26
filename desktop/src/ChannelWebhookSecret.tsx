// Settings › Channels › a channel: the Slack signing secret or the Telegram webhook secret token. It is kept in the vault,
// and with it the channel's webhook takes a post only from that service.
import { useState } from "react";
import { Row } from "./SettingsRows";

export default function ChannelWebhookSecret({
  field,
  kept,
  busy,
  save,
}: {
  field: { key: string; label: string; placeholder: string };
  /** One is in the vault already. */
  kept: boolean;
  busy: boolean;
  save: (value: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    if (busy || !draft.trim()) return;
    save(draft.trim());
    setDraft("");
  };
  return (
    <Row label={field.label} help={kept ? "In the vault. The webhook checks who posts." : "Adding it makes the webhook check who posts."} stacked>
      {(id, describedBy) => (
        <div className="channel-own-add">
          <input
            id={id}
            aria-describedby={describedBy}
            type="password"
            autoComplete="off"
            className="set-input"
            value={draft}
            disabled={busy}
            placeholder={kept ? "Enter a new one to replace it" : field.placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add();
            }}
          />
          <button type="button" className="set-button" disabled={busy || !draft.trim()} onClick={add}>
            Save
          </button>
        </div>
      )}
    </Row>
  );
}

// Face › Channels: the topic channels and nothing else (no threads, group chats or project chats),
// with New channel and the way back Home. The form makes a channel as the phone's does
// (mobile features/chat/TopicChannel.tsx): a name, an optional purpose, and one to six bots on one
// computer, the first of them the Lead.

import { Input } from "glisse";
import { ChevronLeft, Hash, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BotAvatar } from "../Avatar";
import { pickerHost } from "../ModelPickerHost";
import { ChatRow, type PageActions } from "../Pages";
import { memberTeam, teamCan } from "../teamAccess";
import type { Bot, State } from "../types";

const CAPABILITY = "topic-channel-v1";
const MAX_BOTS = 6;

/** The topic channels this person can see: pinned first, then the newest. */
const channelsOf = (state: State) =>
  state.chats.filter((c) => c.topicChannel && !c.archived).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.time - a.time);

/** The bots a new channel may have. Empty when this person or their computers can't make channels. */
function channelBots(state: State): Bot[] {
  if (!teamCan(state, "chats", "create") || !teamCan(state, "agents", "chat") || memberTeam(state)?.me.role.isolated) return [];
  return state.bots.filter((bot) => {
    if (bot.hidden) return false;
    const { online, access } = pickerHost(state, bot.hostId);
    return online && access.chat && (!access.capabilities || access.capabilities.includes(CAPABILITY));
  });
}

export default function ChannelsPage({ state, actions, open, created, home }: {
  state: State;
  actions: PageActions;
  /** Opens a channel; its back button returns here. */
  open: (id: string) => void;
  /** Shows a channel the computer just made. */
  created: (id: string) => Promise<void>;
  home: () => void;
}) {
  const [making, setMaking] = useState(false);
  const channels = channelsOf(state);
  const bots = channelBots(state);
  return (
    <div className="page home-page" role="region" aria-label="Channels">
      <div className="inbox-directory-head">
        <button type="button" className="link-button" onClick={home}><ChevronLeft size={16} />Back to Home</button>
        {bots.length > 0 && <button type="button" className="btn primary" onClick={() => setMaking(true)}><Plus size={16} />New channel</button>}
      </div>
      <h1 className="page-title">Channels</h1>
      {channels.length ? (
        <div className="group" role="group" aria-label="Your channels">
          {channels.map((c) => <ChatRow key={c.id} state={state} chat={c} open={open} actions={actions} look="card" />)}
        </div>
      ) : (
        <div className="empty face-channels-empty">
          <Hash size={24} aria-hidden="true" />
          <strong>No channels yet</strong>
          <small>A channel keeps one topic and its bots together.</small>
        </div>
      )}
      {making && <NewChannel bots={bots} unified={!!state.remote?.unified} close={() => setMaking(false)} created={created} />}
    </div>
  );
}

function NewChannel({ bots, unified, close, created }: {
  bots: Bot[];
  unified: boolean;
  close: () => void;
  created: (id: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [selection, setSelection] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // The computer's refusal, said in the form, which stays open with what was typed.
  const [refused, setRefused] = useState("");
  // The first bot picked is the Lead, including in a channel of one. A bot that went away is no longer picked.
  const picked = selection.filter((id) => bots.some((b) => b.id === id));
  const lead = bots.find((b) => b.id === picked[0]);
  const ready = !busy && !!name.trim() && !!lead;

  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => from?.focus?.();
  }, []);

  const toggle = (id: string) => setSelection(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const create = async () => {
    if (!ready) return;
    setBusy(true);
    setRefused("");
    try {
      const id = await window.botkins.createTopicChannel(picked, name.trim(), purpose.trim());
      close();
      await created(id);
    } catch (error) {
      setRefused((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
      setBusy(false);
    }
  };

  return createPortal(
    <dialog ref={dialog} className="ask-dialog section-dialog" aria-label="New channel"
      onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}>
      <form method="dialog" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <h2>New channel</h2>
        <label>
          Name
          <Input autoFocus required maxLength={120} value={name} onValueChange={setName} placeholder="Launch hub" />
        </label>
        <label>
          Purpose (optional)
          <textarea className="section-keywords" rows={2} maxLength={500} value={purpose} placeholder="What’s this channel for?" onChange={(e) => setPurpose(e.target.value)} />
        </label>
        <fieldset className="section-agents face-channel-bots">
          <legend>Bots</legend>
          {bots.map((b) => {
            const on = picked.includes(b.id);
            const elsewhere = !!lead && (lead.hostId ?? "local") !== (b.hostId ?? "local");
            const why = on ? undefined : elsewhere ? "Choose bots on the same computer" : picked.length >= MAX_BOTS ? "A channel holds up to 6 bots" : undefined;
            return (
              <label key={b.id} className="section-agent" title={why}>
                <input type="checkbox" checked={on} disabled={busy || !!why} onChange={() => toggle(b.id)} />
                <BotAvatar bot={b} size={28} animated={false} />
                <span>{b.name}{unified && b.hostName ? " · " + b.hostName : ""}</span>
              </label>
            );
          })}
        </fieldset>
        {picked.length > 1 && (
          <label>
            Lead
            <select value={lead!.id} disabled={busy} onChange={(e) => setSelection([e.target.value, ...picked.filter((id) => id !== e.target.value)])}>
              {picked.map((id) => <option key={id} value={id}>{bots.find((b) => b.id === id)!.name}</option>)}
            </select>
          </label>
        )}
        <p className="section-hint" role="status">
          {picked.length > 1 ? "The Lead replies when it’s unclear who should answer."
            : lead ? lead.name + " will answer in this channel."
            : "Choose one to six bots for this topic."}
        </p>
        {refused && <p className="section-hint bad" role="alert">{refused}</p>}
        <div className="ask-actions">
          <button type="button" className="btn quiet" disabled={busy} onClick={close}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!ready}>Create channel</button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}

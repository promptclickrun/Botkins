// New channel and Edit channel: a topic, what it is for, its bots and their Lead, and under Advanced a GitHub
// repository. The Lead is replaced by choice: taking it out asks who follows, and nothing is saved until then.
// What was chosen stays when the computer refuses it, and a channel that was made is never made twice.
import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BotAvatar } from "../Avatar";
import { pickerHost } from "../ModelPickerHost";
import { CHANNEL_WORK, isConflict, MAX_TOPIC_BOTS, withoutBot, type ChannelDetails, type ChannelView } from "../shared/channel";
import { memberTeam, teamCan } from "../teamAccess";
import type { Bot, State } from "../types";
import { AttachRepo, attach } from "./ChannelRepo";
import { Clash } from "./ChannelGoals";

const api = window.botkins;
const TOPIC = "topic-channel-v1";
/** A channel that is a project holds this many (desktop/channel-work.mjs). */
const MAX_PROJECT_BOTS = 32;
export const said = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");

/** Whether the computer that has this channel, or this bot, keeps shared work in channels. */
export const hasChannelWork = (state: State, hostId?: string) => {
  const { access } = pickerHost(state, hostId);
  return !access.capabilities || access.capabilities.includes(CHANNEL_WORK);
};
/** The bots a new channel may have. Empty when this person or their computers can't make channels. */
export function channelBots(state: State): Bot[] {
  if (!teamCan(state, "chats", "create") || !teamCan(state, "agents", "chat") || memberTeam(state)?.me.role.isolated) return [];
  return state.bots.filter((bot) => {
    if (bot.hidden) return false;
    const { online, access } = pickerHost(state, bot.hostId);
    return online && access.chat && (!access.capabilities || access.capabilities.includes(TOPIC));
  });
}

type Props = {
  state: State;
  /** The channel to edit. Without one the form makes a new channel. */
  channel?: ChannelView;
  /** The bot a new channel starts with: the one whose chat was open last. */
  active?: string;
  close: () => void;
  /** Shows a channel that was just made. */
  created?: (id: string) => Promise<void>;
};

export function ChannelForm({ state, channel, active, close, created }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const bots = channel ? state.bots.filter((b) => !b.hidden) : channelBots(state);
  const first = bots.find((b) => b.id === active) ?? bots[0];
  const [was] = useState<ChannelDetails>(() =>
    channel ? { title: channel.title, purpose: channel.purpose, botIds: channel.botIds, leadId: channel.leadId ?? null }
      : { title: "", purpose: "", botIds: first ? [first.id] : [], leadId: first?.id ?? null });
  const [draft, setDraft] = useState(was);
  const [base, setBase] = useState(was);
  const [clash, setClash] = useState<ChannelDetails>();
  const [repository, setRepository] = useState("");
  const [advanced, setAdvanced] = useState(false);
  // A channel that was made while its repository could not be attached: the form is about the repository from then on.
  const [made, setMade] = useState<{ id: string; branches?: string[] }>();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");

  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => from?.focus?.();
  }, []);

  // A bot that went away is no longer in it, and a Lead that went away has to be replaced too.
  const picked = draft.botIds.filter((id) => bots.some((b) => b.id === id));
  const lead = picked.find((id) => id === draft.leadId);
  const host = bots.find((b) => b.id === picked[0])?.hostId ?? "local";
  const work = hasChannelWork(state, bots.find((b) => b.id === picked[0])?.hostId);
  const max = channel?.projectId && !state.chats.find((c) => c.id === channel.chatId)?.topicChannel ? MAX_PROJECT_BOTS : MAX_TOPIC_BOTS;
  const nameOf = (id: string) => bots.find((b) => b.id === id)?.name ?? "A bot";
  const missing = !draft.title.trim() ? "Give the channel a topic."
    : !channel && !draft.purpose.trim() ? "Say what the channel is for."
    : !picked.length ? "Choose at least one bot."
    : !lead ? "Choose a new Lead." : "";

  const toggle = (id: string) => setDraft((d) => {
    if (!picked.includes(id)) return { ...d, botIds: [...picked, id], leadId: picked.length ? d.leadId : id };
    const { botIds, leadId } = withoutBot({ botIds: picked, leadId: d.leadId }, id);
    return { ...d, botIds, leadId };
  });
  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setRefused("");
    try { await what(); } catch (error) { setRefused(said(error)); } finally { setBusy(false); }
  };
  const next = (): ChannelDetails => ({ title: draft.title.trim(), purpose: draft.purpose.trim(), botIds: picked, leadId: lead! });
  const save = (from: ChannelDetails) => run(async () => {
    const want = next();
    if (hasChannelWork(state, host)) {
      const patch = Object.fromEntries((Object.keys(want) as (keyof ChannelDetails)[]).filter((k) => JSON.stringify(want[k]) !== JSON.stringify(from[k])).map((k) => [k, want[k]])) as Partial<ChannelDetails>;
      // Who leads goes with the bots: the computer may have worked out another Lead while none was chosen.
      if (patch.botIds) patch.leadId = want.leadId;
      const answer = await api["channelWork.update"](channel!.id, patch, Object.fromEntries(Object.keys(patch).map((k) => [k, from[k as keyof ChannelDetails]])));
      if (isConflict<ChannelDetails>(answer)) { setClash(answer.conflict.current ?? undefined); return; }
    } else await api.updateTopicChannel(channel!.chatId!, [lead!, ...picked.filter((id) => id !== lead)], want.title, want.purpose);
    close();
  });
  const connect = (id: string, name: string, follow?: string) => run(async () => {
    const needs = await attach(id, name, follow);
    if (needs) { setMade({ id, branches: needs }); return; }
    close();
    await created?.(id);
  });
  const create = async () => {
    let id = "";
    await run(async () => {
      const want = next();
      id = await api.createTopicChannel([lead!, ...picked.filter((b) => b !== lead)], want.title, want.purpose);
      if (repository.trim() && work) setMade({ id });
      else { close(); await created?.(id); }
    });
    if (id && repository.trim() && work) await connect(id, repository.trim());
  };
  const label = channel ? "Edit channel" : "New channel";

  return createPortal(
    <dialog ref={dialog} className="channel-form" aria-label={label} onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}>
      {made ? (
        <form method="dialog" onSubmit={(e) => { e.preventDefault(); void connect(made.id, repository.trim()); }}>
          <h2>{draft.title.trim()} is ready</h2>
          <p className="channel-hint" role="status">{busy ? "Connecting " + repository.trim() + "…" : "Its repository isn’t connected yet. You can finish that now or later, under Advanced on the channel’s page."}</p>
          <AttachRepo channelId={made.id} value={repository} change={(value) => { setRepository(value); setMade({ id: made.id }); }} branches={made.branches} busy={busy}
            follow={(branch) => void connect(made.id, repository.trim(), branch)} />
          {refused && <p className="channel-hint bad" role="alert">{refused}</p>}
          <div className="channel-actions">
            <button type="button" className="face-pill" disabled={busy} onClick={() => { close(); void created?.(made.id); }}>Open channel</button>
            {!made.branches && <button type="submit" className="face-pill" data-primary="" disabled={busy || !repository.trim()}>Connect</button>}
          </div>
        </form>
      ) : clash ? (
        <form method="dialog" onSubmit={(e) => e.preventDefault()}>
          <h2>Someone changed this channel</h2>
          <Clash theirs={[clash.title, clash.purpose, clash.botIds.map(nameOf).join(", ")].filter(Boolean).join("\n")}
            mine={[draft.title, draft.purpose, picked.map(nameOf).join(", ")].filter(Boolean).join("\n")} busy={busy}
            keep={close} use={() => { setBase(clash); setClash(undefined); void save(clash); }} />
        </form>
      ) : (
        <form method="dialog" onSubmit={(e) => { e.preventDefault(); if (!missing && !busy) void (channel ? save(base) : create()); }}>
          <h2>{label}</h2>
          <label>
            Topic
            <input autoFocus required maxLength={120} value={draft.title} onChange={(e) => { const title = e.target.value; setDraft((d) => ({ ...d, title })); }} placeholder="Launch hub" />
          </label>
          <label>
            Description
            <textarea rows={2} maxLength={max === MAX_PROJECT_BOTS ? 2000 : 500} required={!channel} value={draft.purpose}
              placeholder="What’s this channel for?" onChange={(e) => { const purpose = e.target.value; setDraft((d) => ({ ...d, purpose })); }} />
          </label>
          <fieldset className="channel-picks">
            <legend>Bots</legend>
            {bots.map((b) => {
              const on = picked.includes(b.id);
              const why = on ? undefined : picked.length && host !== (b.hostId ?? "local") ? "Choose bots on the same computer" : picked.length >= max ? "A channel holds up to " + max + " bots" : undefined;
              return (
                <label key={b.id} className="channel-pick" title={why}>
                  <input type="checkbox" checked={on} disabled={busy || !!why} onChange={() => toggle(b.id)} />
                  <BotAvatar bot={b} size={28} animated={false} />
                  <span>{b.name}{state.remote?.unified && b.hostName ? " · " + b.hostName : ""}</span>
                  {b.id === lead && <em className="channel-lead">Lead</em>}
                </label>
              );
            })}
          </fieldset>
          {picked.length > 0 && (picked.length > 1 || !lead) && (
            <label>
              Lead
              <select value={lead ?? ""} aria-invalid={!lead || undefined} disabled={busy} onChange={(e) => { const leadId = e.target.value; setDraft((d) => ({ ...d, leadId })); }}>
                {!lead && <option value="" disabled>Choose a new Lead</option>}
                {picked.map((id) => <option key={id} value={id}>{nameOf(id)}</option>)}
              </select>
            </label>
          )}
          <p className={"channel-hint" + (picked.length && !lead ? " bad" : "")} role="status">
            {!picked.length ? "Choose one or more bots for this topic."
              : !lead ? "The Lead is no longer in this channel. Choose who leads it now."
              : picked.length > 1 ? "The Lead replies when it’s unclear who should answer. The channel wears its color."
              : nameOf(lead) + " will answer in this channel."}
          </p>
          {!channel && work && (
            <div className="channel-advanced">
              <button type="button" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}><ChevronRight size={15} aria-hidden="true" />Advanced</button>
              {advanced && <AttachRepo channelId={first?.id ?? ""} value={repository} change={setRepository} busy={busy} />}
            </div>
          )}
          {refused && <p className="channel-hint bad" role="alert">{refused}</p>}
          <div className="channel-actions">
            <button type="button" className="face-pill" disabled={busy} onClick={close}>Cancel</button>
            <button type="submit" className="face-pill" data-primary="" disabled={busy || !!missing} title={missing || undefined}>{channel ? "Save" : "Create channel"}</button>
          </div>
        </form>
      )}
    </dialog>,
    document.body,
  );
}

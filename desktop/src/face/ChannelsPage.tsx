// Face › Channels: every channel, latest first, each with its Lead's face. A project is a channel, so each of them is
// here too, once (src/shared/channel.ts). A row opens the conversation; its page has everything else.
import { Hash, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { BotAvatar } from "../Avatar";
import { shortTime } from "../Pages";
import { channelList, type ChannelView } from "../shared/channel";
import type { State } from "../types";
import { ChannelForm, channelBots } from "./ChannelForm";
import { channelColors } from "./ChannelPage";
import { faceVars } from "./FaceChat";
import FacePage, { FaceAction } from "./FacePage";
import "./channel.css";

export default function ChannelsPage({ state, active, open, created }: {
  state: State;
  /** The bot whose chat was open last: a new channel starts with it. */
  active?: string;
  open: (channel: ChannelView) => void;
  /** Shows a channel the computer just made. */
  created: (id: string) => Promise<void>;
}) {
  const [making, setMaking] = useState(false);
  const channels = useMemo(() => channelList(state.projects ?? [], state.chats, state.bots), [state.projects, state.chats, state.bots]);
  return (
    <FacePage title="Channels"
      actions={channelBots(state).length > 0 && <FaceAction primary onClick={() => setMaking(true)}><Plus size={17} aria-hidden="true" />New channel</FaceAction>}>
      {channels.length ? (
        <ul className="channel-rows" aria-label="Your channels">
          {channels.map((channel) => {
            const lead = state.bots.find((b) => b.id === channel.leadId);
            const colors = channelColors(state, channel);
            return (
              <li key={channel.id}>
                <button type="button" className="channel-row" style={colors && faceVars(colors)} onClick={() => open(channel)}>
                  {lead ? <BotAvatar bot={lead} size={48} animated={false} /> : <Hash size={26} aria-hidden="true" />}
                  <span className="channel-main"><strong>{channel.title}</strong>
                    <small>{[lead && lead.name + (channel.botIds.length > 1 ? " and " + (channel.botIds.length - 1) + " more" : ""), channel.purpose.split("\n")[0]].filter(Boolean).join(" · ")}</small></span>
                  {state.chats.find((c) => c.id === channel.chatId)?.unread && <i role="img" aria-label="New messages" />}
                  {channel.time > 0 && <time>{shortTime(channel.time)}</time>}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="empty face-channels-empty">
          <Hash size={24} aria-hidden="true" />
          <strong>No channels yet</strong>
          <small>A channel keeps one topic and its bots together.</small>
        </div>
      )}
      {making && <ChannelForm state={state} active={active} close={() => setMaking(false)} created={created} />}
    </FacePage>
  );
}

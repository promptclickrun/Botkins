import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Group, ValueRow } from "../../src/SettingsRows";
import { BrandIcon } from "../../src/BrandIcon";

export type MockChannel = {
  id: string;
  kind: "slack" | "telegram" | "discord" | "imessage";
  label: string;
  bot: string;
  status: string;
  transport: string;
  /** Conversations today: the row's trailing count. */
  count: number;
};

export const MOCK_CHANNELS: MockChannel[] = [
  { id: "slack-eng", kind: "slack", label: "Slack · Engineering", bot: "Alfie", status: "Connected", transport: "Socket Mode", count: 12 },
  { id: "telegram-home", kind: "telegram", label: "Telegram · Home", bot: "Gordie", status: "Reconnecting", transport: "Long polling", count: 3 },
  { id: "discord-community", kind: "discord", label: "Discord · Community", bot: "Glory", status: "Connected", transport: "Gateway WebSocket", count: 0 },
  { id: "imessage-mac", kind: "imessage", label: "iMessage · Mac Studio", bot: "Gordie", status: "Connected", transport: "imsg CLI on a Mac node host", count: 27 },
];

const KIND_NAME: Record<MockChannel["kind"], string> = { slack: "Slack", telegram: "Telegram", discord: "Discord", imessage: "iMessage" };

/**
 * One Channels group drawn from Botkins parts, with Tanrei ListRow 0.1.0-next.1 as the reference:
 * a headline, a line of supporting text, a trailing count and a trailing chevron. Like Tanrei's
 * List, the group is one tab stop (roving tabindex), moved with the arrow keys, Home, End and
 * typeahead without wrapping; each row is one pressable target, named by its headline and
 * described by its supporting text and count. Opening a row goes one level deeper; Back (or
 * Escape) returns focus to the row that opened it.
 */
export default function ChannelsListRowMock({ channels = MOCK_CHANNELS }: { channels?: MockChannel[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [tabStop, setTabStop] = useState(0);
  const rows = useRef<(HTMLButtonElement | null)[]>([]);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<"row" | "detail" | null>(null);

  useLayoutEffect(() => {
    if (pendingFocus.current === "row") rows.current[tabStop]?.focus();
    if (pendingFocus.current === "detail") detailHeading.current?.focus();
    pendingFocus.current = null;
  }, [openId, tabStop]);

  const open = (index: number) => {
    setTabStop(index);
    pendingFocus.current = "detail";
    setOpenId(channels[index].id);
  };
  const back = () => {
    pendingFocus.current = "row";
    setOpenId(null);
  };

  const active = openId ? channels.find((c) => c.id === openId) : undefined;
  if (active) return <ChannelDetail channel={active} headingRef={detailHeading} onBack={back} />;

  const move = (to: number) => {
    const next = Math.max(0, Math.min(channels.length - 1, to));
    setTabStop(next);
    rows.current[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown") move(index + 1);
    else if (e.key === "ArrowUp") move(index - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(channels.length - 1);
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const letter = e.key.toLowerCase();
      const order = channels.map((_, i) => (index + 1 + i) % channels.length);
      const hit = order.find((i) => channels[i].label.toLowerCase().startsWith(letter));
      if (hit === undefined) return;
      move(hit);
    } else return;
    e.preventDefault();
  };

  return (
    <Group title="Connected" footer="Counts are conversations today. Open a channel for its details.">
      <div role="list" aria-label="Connected channels" className="mock-lr-list">
        {channels.map((channel, index) => (
          <div role="listitem" key={channel.id} className="set-row mock-lr-item">
            <ChannelRow
              channel={channel}
              tabIndex={index === tabStop ? 0 : -1}
              buttonRef={(el) => {
                rows.current[index] = el;
              }}
              onFocus={() => setTabStop(index)}
              onKeyDown={(e) => onKeyDown(e, index)}
              onPress={() => open(index)}
            />
          </div>
        ))}
      </div>
    </Group>
  );
}

function ChannelRow({
  channel,
  tabIndex,
  buttonRef,
  onFocus,
  onKeyDown,
  onPress,
}: {
  channel: MockChannel;
  tabIndex: number;
  buttonRef: (el: HTMLButtonElement | null) => void;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onPress: () => void;
}) {
  const id = useId();
  const unit = channel.count === 1 ? "conversation" : "conversations";
  return (
    <button
      ref={buttonRef}
      type="button"
      className="mock-lr-row"
      data-channel={channel.id}
      tabIndex={tabIndex}
      aria-labelledby={id + "-name"}
      aria-describedby={`${id}-sub ${id}-count`}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={onPress}
    >
      <span className="mock-lr-leading">
        <BrandIcon id={channel.kind} name={KIND_NAME[channel.kind]} size={30} />
      </span>
      <span className="set-label mock-lr-text">
        <span id={id + "-name"} className="set-name mock-lr-headline" title={channel.label}>
          {channel.label}
        </span>
        <small id={id + "-sub"} className="mock-lr-supporting">
          {channel.bot} · {channel.status}
        </small>
      </span>
      <span className="mock-lr-trailing">
        <span id={id + "-count"} className="mock-lr-count">
          {channel.count}
          <span className="visually-hidden"> {unit} today</span>
        </span>
        <ChevronRight size={16} aria-hidden="true" className="mock-lr-chevron" />
      </span>
    </button>
  );
}

function ChannelDetail({
  channel,
  headingRef,
  onBack,
}: {
  channel: MockChannel;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onBack: () => void;
}) {
  return (
    <div
      className="mock-lr-detail"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onBack();
        }
      }}
    >
      <div className="mock-lr-backbar">
        <button type="button" className="mock-lr-back" onClick={onBack}>
          <ChevronLeft size={15} aria-hidden="true" />
          Channels
        </button>
      </div>
      <h2 ref={headingRef} tabIndex={-1} className="mock-lr-title">
        {channel.label}
      </h2>
      <Group title="Connection">
        <ValueRow label="Status" value={channel.status} />
        <ValueRow label="Answers as" value={channel.bot} />
        <ValueRow label="Transport" value={channel.transport} />
        <ValueRow label="Conversations today" value={channel.count} />
      </Group>
    </div>
  );
}

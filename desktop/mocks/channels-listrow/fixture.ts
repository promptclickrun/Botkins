import type { ChannelConnection } from "../../src/types";

const today = new Date();
const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

const conn = (id: string, kind: ChannelConnection["kind"], label: string, botId: string, state: string, turns: number): ChannelConnection => ({
  id,
  kind,
  label,
  transport: kind,
  enabled: true,
  botId,
  policy: { dm: "pairing", allowlist: [], groups: { enabled: false, mode: "mention", channels: [] }, toolProfile: "restricted" },
  status: { state: state as never },
  dailyUsage: { date, turns },
});

export const CONNECTIONS: ChannelConnection[] = [
  conn("slack-eng", "slack", "Slack · Engineering", "alfie", "connected", 12),
  conn("telegram-home", "telegram", "Telegram · Home", "gordie", "reconnecting", 3),
  conn("discord-community", "discord", "Discord · Community", "glory", "connected", 0),
  conn("imessage-mac", "imessage", "iMessage · Mac Studio", "gordie", "connected", 27),
];

export const BOTS = [
  { id: "alfie", name: "Alfie" },
  { id: "gordie", name: "Gordie" },
  { id: "glory", name: "Glory" },
];

import type { Bot } from "@/link/types";
import type { ChannelView } from "../../../../desktop/src/shared/channel";

/** ChannelView has already removed hidden and unavailable bots. A project
 * coordinator may be anywhere in its member order. Put it on the front layer. */
export function channelFaces(channel: Pick<ChannelView, "botIds" | "leadId">, bots: ReadonlyMap<string, Bot>) {
  const members: Bot[] = [];
  for (const id of channel.botIds) {
    const bot = bots.get(id);
    if (!bot || bot.hidden) continue;
    if (id === channel.leadId) members.unshift(bot);
    else members.push(bot);
  }
  return members;
}

/** The front pair overlaps diagonally. Larger channels fan out into overlapping
 * rows with the lead in the foreground and a centered partial row. */
export function faceSlot(count: number, index: number, box: number) {
  if (count === 2) {
    const size = Math.round(box * 0.69);
    return { size, start: index ? box - size : 0, top: index ? 0 : box - size };
  }
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const size = Math.round(box / (1 + (columns - 1) * 0.76));
  const step = (box - size) / (columns - 1);
  const at = count - 1 - index;
  const row = Math.floor(at / columns);
  const across = Math.min(columns, count - row * columns);
  const start = box - size - (at % columns + (columns - across) / 2) * step;
  const top = (box - size - (rows - 1) * step) / 2 + row * step;
  return { size, start: Math.round(start), top: Math.round(top) };
}

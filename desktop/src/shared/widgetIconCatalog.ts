import { inflateSync, strFromU8, strToU8 } from "fflate";
import data from "./generated/widget-icons.json" with { type: "json" };
import type { WidgetIcon } from "./homeWidgets.ts";

type Block = { d: string; opacity?: number }[][][];
export const license = data.license;
const byName = new Map(data.entries.map(({ name }, index) => [name, index]));
const visible = new Map<number, Block>();

export function iconPaths(name: string, weight: WidgetIcon["weight"]) {
  const index = byName.get(name);
  if (index === undefined) return [];
  const id = Math.floor(index / data.blockSize);
  let block = visible.get(id);
  if (!block) {
    const bytes = strToU8(atob(data.blocks[id]), true);
    const decoded: Block = JSON.parse(strFromU8(inflateSync(bytes)));
    const oldest = visible.keys().next().value;
    if (visible.size >= 12 && oldest !== undefined) visible.delete(oldest);
    visible.set(id, decoded);
    block = decoded;
  }
  return block[index % data.blockSize][data.weights.indexOf(weight)] ?? [];
}

export function searchIcons(query: string, current?: string): string[] {
  const words = query.toLowerCase().trim().split(/[ _-]+/);
  const key = words.join("-");
  const exact: string[] = [], prefix: string[] = [], rest: string[] = [];
  for (const { name, alias, keywords } of data.entries) {
    if (name === key || (alias && alias === key) || (!key && name === current)) exact.push(name);
    else if (name.startsWith(key)) prefix.push(name);
    else if (words.every(word => name.includes(word) || alias.includes(word) || keywords.includes(word))) rest.push(name);
  }
  return [...exact, ...prefix, ...rest];
}

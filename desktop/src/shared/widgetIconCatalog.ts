import data from "./generated/widget-icons.json" with { type: "json" };
import type { WidgetIcon } from "./homeWidgets.ts";

const byName = new Map(data.entries.map(entry => [entry.name, entry]));

export function iconPaths(name: string, weight: WidgetIcon["weight"]) {
  return byName.get(name)?.variants[data.weights.indexOf(weight)] ?? [];
}

export function searchIcons(query: string): string[] {
  const words = query.toLowerCase().trim().split(/[ _-]+/);
  const key = words.join("-");
  const exact: string[] = [], prefix: string[] = [], rest: string[] = [];
  for (const { name, alias, keywords } of data.entries) {
    if (name === key || (alias && alias === key)) exact.push(name);
    else if (name.startsWith(key)) prefix.push(name);
    else if (words.every(word => name.includes(word) || alias.includes(word) || keywords.includes(word))) rest.push(name);
  }
  return [...exact, ...prefix, ...rest];
}

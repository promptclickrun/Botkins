// The project page's chat dock. Keep its share of the page, independently of display resolution,
// window zoom and the selected computer. The work pane beside a chat is workPane.ts.
export function studioSize(space: number, drawer: boolean, fraction?: number) {
  // Project layouts have two outer gutters and a 10px gap on the grid.
  const available = Math.max(0, space - (drawer ? 20 : 30));
  const max = Math.round(Math.max(0, available - (drawer ? 0 : Math.min(360, available / 2))));
  const min = Math.min(max, 356);
  const clamp = (size: number) => Math.round(Math.min(max, Math.max(min, size)));
  const width = clamp(fraction && fraction > 0 && fraction <= 1 ? fraction * available : drawer ? 448 : Math.min(456, available * .34));
  return { available, min, max, width, clamp };
}

// Store the fraction devoted to the right side, independently of display
// resolution, window zoom, sidebar width and the selected computer.
export type Split = "studio" | "project";
export function studioSize(space: number, split: Split, drawer: boolean, fraction?: number) {
  const project = split === "project";
  // Project layouts have two outer gutters and a 10px gap on the grid.
  const available = Math.max(0, space - (project ? drawer ? 20 : 30 : 0));
  const max = Math.round(Math.max(0, available - (drawer ? project ? 0 : 32 : Math.min(360, available / 2))));
  const min = Math.min(max, project ? 356 : 340);
  const normal = drawer ? project ? 448 : 690 : project ? Math.min(456, available * .34) : Math.min(available * .65, available - 404);
  const clamp = (size: number) => Math.round(Math.min(max, Math.max(min, size)));
  const width = clamp(fraction && fraction > 0 && fraction <= 1 ? fraction * available : normal);
  return { available, min, max, width, clamp };
}

export type Spot = { x: number; y: number; size: number };
export type Flight = { home: Spot; dock: Spot };

const smooth = (t: number) => t * t * (3 - 2 * t);

export function meltCenter({ home, dock }: Flight, t: number) {
  const travel = smooth(t);
  const swell = 4 * travel * (1 - travel);
  const scale = (home.size + (dock.size - home.size) * travel) / dock.size;
  return {
    x: home.x + (dock.x - home.x) * travel,
    y: home.y + (dock.y - home.y) * travel,
    scaleX: scale * (1 - 0.08 * swell),
    scaleY: scale * (1 + 0.42 * swell),
  };
}

// The broad leading edge rolls across the face; a smaller wave follows it.
// Cap their separation on a tall screen so the artwork remains a single pour.
function waveOffset(flight: Flight, t: number, across: number) {
  const distance = flight.dock.y - flight.home.y;
  const stagger = Math.min(0.22, 61 / Math.max(1, Math.abs(distance)));
  const angle = 2 * Math.PI * across;
  const delay = 0.5 + 0.34 * Math.cos(angle - 1.7 * t + 1.5) + 0.16 * Math.cos(2 * angle + 1.4 * t - 0.3);
  const local = Math.max(0, Math.min(1, (t - stagger * delay) / (1 - stagger)));
  return distance * (smooth(local) - smooth(t));
}

export function meltStrip(flight: Flight, t: number, index: number, count: number) {
  if (t === 0 || t === 1) return { offset: 0, shear: 0 };
  const scaleY = meltCenter(flight, t).scaleY;
  const left = waveOffset(flight, t, index / count) / scaleY;
  const right = waveOffset(flight, t, (index + 1) / count) / scaleY;
  return { offset: (left + right) / 2, shear: (right - left) / (flight.dock.size / count) };
}

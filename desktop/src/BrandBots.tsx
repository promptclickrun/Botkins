// The app's own faces, for wherever no particular bot is meant: the first run, the welcome back, an
// empty page. They are the ten blob-style Botkins (the owner's, 2026-11-28), drawn by the same kit
// as every bot, so they follow its looks and never go out of step with it.
import { BotAvatar } from "./Avatar";
import "./brand.css";

export const BRAND_HEADS = ["gloop", "pebble", "drip", "clover", "orbit", "mallow", "ripple", "brim", "dune", "wisp"] as const;
export type BrandHead = (typeof BRAND_HEADS)[number];

/**
 * One of them, by name. Decorative: it says nothing a screen reader needs. It holds still, as every
 * face but the agent you are with does (the owner's rule, 2026-11-24; test/avatar-motion.test.mjs).
 */
export function BrandBot({ head = "gloop", size = 64 }: { head?: BrandHead; size?: number }) {
  return <BotAvatar look={{ head, palette: "original" }} size={size} badge={false} />;
}

/** Three side by side, the middle one larger and in front: the mark on the first-run screens and on empty pages. */
export function BrandTrio({ heads = ["pebble", "gloop", "drip"], size = 84 }: { heads?: [BrandHead, BrandHead, BrandHead]; size?: number }) {
  const small = Math.round(size * 0.68);
  return (
    <span className="brand-trio" aria-hidden="true" style={{ height: size }}>
      <span className="brand-trio-side before" style={{ marginRight: -Math.round(size * 0.04) }}>
        <BrandBot head={heads[0]} size={small} />
      </span>
      <span className="brand-trio-mid">
        <BrandBot head={heads[1]} size={size} />
      </span>
      <span className="brand-trio-side after" style={{ marginLeft: -Math.round(size * 0.04) }}>
        <BrandBot head={heads[2]} size={small} />
      </span>
    </span>
  );
}

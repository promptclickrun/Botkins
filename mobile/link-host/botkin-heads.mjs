import { FACE_CAP } from "./face-market.mjs";

/** The characters a bot can be, each with the kit palette nearest its own color. */
export const headColors = { brim: "fig", clover: "tidepool", drip: "terracotta", dune: "honey", gloop: "fig", mallow: "terracotta", orbit: "bluebell", pebble: "fern", ripple: "tidepool", wisp: "fig" };
export const headIds = Object.keys(headColors);

/**
 * The first kit's 20 robots, retired. Their ids still arrive from saved workspaces, older apps and
 * computers, templates, backups and caches, and each is drawn as the character here, in the kit palette
 * nearest the robot's main color. The ids are written nowhere else (desktop/test/retired-heads.test.mjs).
 * The order is the first kit's: a bot with no saved look is counted off it, so it keeps its color.
 */
export const RETIRED_HEADS = {
  beacon: ["ripple", "fern"],
  crumb: ["mallow", "honey"],
  fathom: ["ripple", "fern"],
  goggle: ["orbit", "terracotta"],
  luna: ["orbit", "tidepool"],
  morel: ["brim", "terracotta"],
  muse: ["brim", "fern"],
  oakley: ["pebble", "honey"],
  pearl: ["gloop", "terracotta"],
  pip: ["drip", "terracotta"],
  posy: ["clover", "fern"],
  pounce: ["dune", "honey"],
  ramble: ["gloop", "fern"],
  skiff: ["dune", "honey"],
  spool: ["pebble", "honey"],
  sprig: ["clover", "terracotta"],
  tinker: ["wisp", "honey"],
  toast: ["mallow", "honey"],
  wick: ["drip", "honey"],
  wicket: ["wisp", "honey"],
};
const retiredIds = Object.keys(RETIRED_HEADS);
export const isRetiredHead = (id) => Object.hasOwn(RETIRED_HEADS, id);

const drawn = new WeakMap();
/** A look with a retired character, as it is drawn now: its eyes and colors kept. Any other look as it is. */
export function keptLook(look) {
  if (!isRetiredHead(look?.head)) return look;
  let kept = drawn.get(look);
  if (!kept) {
    const [head, palette] = RETIRED_HEADS[look.head];
    drawn.set(look, (kept = { ...look, head, palette: !look.palette || look.palette === "original" ? palette : look.palette }));
  }
  return kept;
}

/** The look of a bot that has none saved. */
export function defaultLook(botId) {
  const hash = [...String(botId ?? "")].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7);
  return keptLook({ head: retiredIds[hash % retiredIds.length], palette: "original" });
}

export const HEADS_CAPABILITY = "botkin-heads-v2";
const fullCatalog = "botkin-heads-v3";
// Still advertised: older apps offer only what a computer says it can save.
export const headCapabilities = [HEADS_CAPABILITY, fullCatalog, FACE_CAP];
const firstAdded = ["drip", "orbit", "pebble"];

/**
 * A look as a computer with these capabilities can save it. One without "botkin-heads-v3" refuses
 * characters it doesn't know, so it is sent a retired id that is drawn as the same character.
 */
export function hostLook(look, capabilities = []) {
  if (!headIds.includes(look?.head) || capabilities.includes(fullCatalog)) return look;
  if (capabilities.includes(HEADS_CAPABILITY) && firstAdded.includes(look.head)) return look;
  const head = retiredIds.find((id) => RETIRED_HEADS[id][0] === look.head);
  return { ...look, head, palette: look.palette === "original" ? headColors[look.head] : look.palette };
}

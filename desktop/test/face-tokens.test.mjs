// Face's shared tokens (src/shared/faceTokens.ts): the kit's sizes, and color roles that stay
// readable for every character, palette and custom color, in all four appearances.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { contrast, faceColors, FACE_BANDS, FACE_MOTION, mix } from "../src/shared/face.ts";
import { bandInk, FACE_CONTRAST, faceMayMove, FACE_RADIUS, faceRoles, faceRoleVars, FACE_SPACE, FACE_TARGET, FACE_TYPE } from "../src/shared/faceTokens.ts";

const kit = readFileSync(new URL("../design/botkins-kit/customize.js", import.meta.url), "utf8");
const palettes = vm.runInNewContext(kit + "\nBotkins.palettes");

/** Every kit pair, every palette's shell, and a sweep of custom colors. */
const looks = [
  ...Object.keys(FACE_BANDS).map((head) => [head, faceColors({ head, palette: "original" }, "#888888")]),
  ...Object.entries(palettes).filter(([, colors]) => colors).map(([name, colors]) => [name, faceColors({ head: "sprig", palette: name.toLowerCase() }, colors[0])]),
  ...sweep().map((shell) => [shell, faceColors({ head: "sprig", palette: "custom" }, shell)]),
];
function sweep() {
  const steps = [0, 51, 102, 153, 204, 255];
  const hex = (n) => n.toString(16).padStart(2, "0");
  return steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => "#" + hex(r) + hex(g) + hex(b))));
}

test("sizes and timings are the kit's", () => {
  assert.deepEqual([FACE_TYPE.display.size, FACE_TYPE.display.line, FACE_TYPE.display.weight], [56, 54, 800]);
  assert.deepEqual([FACE_TYPE.title.size, FACE_TYPE.title.line, FACE_TYPE.title.weight], [32, 34, 760]);
  assert.deepEqual([FACE_TYPE.read.size, FACE_TYPE.read.line, FACE_TYPE.read.weight], [17, 24, 450]);
  assert.deepEqual([FACE_TYPE.label.size, FACE_TYPE.label.line, FACE_TYPE.label.weight], [14, 18, 520]);
  assert.deepEqual(FACE_SPACE, [4, 8, 12, 16, 20, 24, 32, 48, 64]);
  assert.deepEqual(FACE_RADIUS, { bubble: 24, card: 22, sheet: 32, pill: 999 });
  assert.deepEqual(FACE_TARGET, { ios: 44, android: 48, pointer: 32 });
  const { press, bubble, panel, selection, fold, home, reverse, reduced } = FACE_MOTION;
  assert.deepEqual({ press, bubble, panel, selection, fold, home, reverse, reduced }, { press: 100, bubble: 180, panel: 320, selection: 260, fold: 380, home: 480, reverse: 400, reduced: 100 });
});

test("the sweep covers every kit character and palette", () => {
  assert.ok(Object.keys(palettes).length > 6);
  assert.ok(looks.length > 225);
});

test("the CSS sizes and roles match the shared tokens", () => {
  const css = readFileSync(new URL("../src/face/faceTokens.css", import.meta.url), "utf8");
  for (const [name, value] of Object.entries({ target: FACE_TARGET.ios, "target-pointer": FACE_TARGET.pointer, "radius-bubble": FACE_RADIUS.bubble, "radius-card": FACE_RADIUS.card, "radius-sheet": FACE_RADIUS.sheet })) assert.ok(css.includes(`--face-${name}: ${value}px;`), name);
  for (const name of ["title", "read", "label"]) assert.ok(css.includes(`--face-type-${name}: ${FACE_TYPE[name].weight} ${FACE_TYPE[name].size}px / ${FACE_TYPE[name].line}px`), name);
  const vars = faceRoleVars(looks[0][1]);
  for (const name of Object.keys(vars)) assert.ok(css.includes(`var(${name})`), name + " is used");
  for (const [, name] of css.matchAll(/var\((--f[rm]-[a-z-]+)\)/g)) assert.ok(name in vars, name + " exists");
});

for (const dark of [false, true]) for (const more of [false, true]) {
  test(`every accent is readable ${dark ? "in dark" : "in light"}${more ? " with more contrast" : ""}`, () => {
    for (const [name, colors] of looks) {
      const roles = faceRoles(colors, { dark, contrast: more });
      for (const [role, on, ratio, high] of FACE_CONTRAST) for (const bg of on) {
        const got = contrast(roles[role], roles[bg]);
        assert.ok(got >= (more ? high : ratio), `${name}: ${role} ${roles[role]} on ${bg} ${roles[bg]} is ${got.toFixed(2)}`);
      }
    }
  });
}

test("Send is a darker shade of the bot's color with a white icon in light, a lighter one with a dark icon in dark", () => {
  for (const [name, colors] of looks) for (const more of [false, true]) {
    const light = faceRoles(colors, { dark: false, contrast: more }), dark = faceRoles(colors, { dark: true, contrast: more });
    assert.equal(light.onSend, "#ffffff", name);
    assert.ok(contrast(light.send, "#000000") < contrast(colors.fill, "#000000"), name + " is darker");
    assert.ok(contrast(dark.send, "#000000") > contrast(colors.fill, "#000000"), name + " is lighter");
    assert.ok(contrast(dark.onSend, "#ffffff") > 7, name + " has a dark icon");
  }
});

test("text on glass holds over the worst backdrop, and glass turns solid when asked", () => {
  for (const [name, colors] of looks) for (const dark of [false, true]) {
    const roles = faceRoles(colors, { dark });
    const amount = parseInt(roles.glass.slice(7), 16) / 255;
    for (const behind of ["#000000", "#ffffff", colors.fill]) {
      const seen = mix(behind, roles.glass.slice(0, 7), amount);
      for (const [role, on, ratio] of FACE_CONTRAST) if (on.includes("surface")) assert.ok(contrast(roles[role], seen) >= ratio - 0.05, `${name}: ${role} over ${behind} through glass is ${contrast(roles[role], seen).toFixed(2)}`);
    }
    for (const mode of [{ dark, opaque: true }, { dark, contrast: true }]) assert.match(faceRoles(colors, mode).glass, /^#[0-9a-f]{6}$/);
  }
});

test("the band's ink reads at 4.5:1 for any look, at full strength", () => {
  for (const [name, colors] of looks) {
    assert.ok(contrast(colors.ink, colors.fill) >= 4.5, `${name}: ${contrast(colors.ink, colors.fill).toFixed(2)}`);
    // Not every color can reach 7:1. More contrast then means black or white, whichever is stronger.
    const best = Math.max(contrast("#000000", colors.fill), contrast("#ffffff", colors.fill));
    assert.ok(contrast(bandInk(colors, true), colors.fill) >= Math.min(7, best) - 0.01, name);
  }
});

test("one rule decides whether anything may move", () => {
  const all = { foreground: true, route: true, intersecting: true, covered: false, allowed: true };
  assert.equal(faceMayMove(all), true);
  for (const off of [{ foreground: false }, { route: false }, { intersecting: false }, { covered: true }, { allowed: false }]) assert.equal(faceMayMove({ ...all, ...off }), false, JSON.stringify(off));
});

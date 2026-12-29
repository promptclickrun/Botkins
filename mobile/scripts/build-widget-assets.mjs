#!/usr/bin/env node
// Builds what the widget extension (Live Activities and widgets) draws with (targets/widgets):
//   targets/widgets/assets/<head>-<palette>.png   each head in each kit palette, small, without eyes
//   targets/widgets/assets/provider-<id>.png      each model provider's mark (src/ui/ProviderIcon.tsx)
//   targets/widgets/symbols/botkin.<head>.svg      each head as a symbol, for the controls (scripts/botkin-symbols.py; needs Pillow and numpy)
//   targets/widgets/BotkinHeads.swift             where each head's eyes go, and its own eye color
//   targets/watch/WatchBotkinHeads.swift          the same geometry for the Watch app
// It reads the design kit directly (design/botkins-kit), like scripts/build-botkins.mjs, and needs
// macOS (the SVGs are drawn by AppKit).
//   node scripts/build-widget-assets.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETIRED_HEADS } from "../link-host/botkin-heads.mjs";

// An opted-in archive verifies these exact local outputs again after prebuild.
const finishWidgetBuild = process.env.BOTKINS_OTA_CHANNEL
  ? (await import("../ota/apple.mjs")).beginWidgetBuild(process.cwd())
  : undefined;
const require = createRequire(import.meta.url);
const kit = require("../design/botkins-kit/customize.js");
const SIZE = 192; // 64 points at 3x; only the small Botkin widget draws a head larger
const MARK = 48; // 16 points at 3x
const OUT = "targets/widgets/assets";
const work = mkdtempSync(join(tmpdir(), "botkins-widget-"));
const renderer = join(work, "render-svg");
execFileSync("swiftc", ["-O", "scripts/render-svg.swift", "-o", renderer], { stdio: "inherit" });
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const heads = [];
mkdirSync(join(work, "eyes"), { recursive: true });
for (const file of readdirSync("design/botkins-kit/avatars").filter((name) => name.endsWith(".svg")).sort()) {
  const id = file.replace(/\.svg$/, "");
  const source = readFileSync(join("design/botkins-kit/avatars", file), "utf8");
  const [, tx, ty, scale] = /<g transform="translate\(([\d.-]+) ([\d.-]+)\) scale\(([\d.-]+)\)">/.exec(source).map(Number);
  const [, anchors, ink] = /<g data-layer="eyes" data-anchors="([^"]+)" fill="(#[0-9a-fA-F]{6})"/.exec(source);
  const [left, right, y] = anchors.split(",").map(Number);
  heads.push({ id, tx, ty, scale, left, right, y, ink });
  for (const palette of Object.keys(kit.palettes)) {
    const art = kit.render(source, "Oval", palette, { blink: false }).replace(/<g data-layer="eyes"[\s\S]*?<\/g>/, "");
    const base = join(work, id + "-" + palette.toLowerCase());
    writeFileSync(base + ".svg", art);
    execFileSync(renderer, [base + ".svg", join(OUT, id + "-" + palette.toLowerCase() + ".png"), String(SIZE)]);
  }
  // In its own colors with open eyes, for the symbol.
  const withEyes = join(work, "eyes", id);
  writeFileSync(withEyes + ".svg", kit.render(source, "Oval", "Original", { blink: false }));
  execFileSync(renderer, [withEyes + ".svg", withEyes + ".png", "256"]);
  process.stdout.write(".");
}
rmSync("targets/widgets/symbols", { recursive: true, force: true });
execFileSync("python3", ["scripts/botkin-symbols.py", join(work, "eyes"), "targets/widgets/symbols"], { stdio: "inherit" });

// Layer masks and shading for custom 4-color palettes (BotkinLiveActivity.swift:BotkinFace).
execFileSync(
  "python3",
  [
    "-c",
    [
      "import glob, os, sys",
      "from PIL import Image",
      "src, dst, size = sys.argv[1], sys.argv[2], int(sys.argv[3])",
      "for path in sorted(glob.glob(os.path.join(src, '*.webp'))):",
      "    stem = os.path.basename(path)[:-5]",
      "    head, role = stem.rsplit('-', 1)",
      "    Image.open(path).convert('RGBA').resize((size, size), Image.LANCZOS).save(os.path.join(dst, f'{head}-layer-{role}.png'), 'PNG', optimize=True)",
    ].join("\n"),
    "assets/botkins/layers",
    OUT,
    String(SIZE),
  ],
  { stdio: "inherit" },
);

// The providers' marks, from the same paths the app draws them with. A mark with one color of its
// own (Claude's) keeps it; the others are drawn black and tinted by the widget, like a symbol.
const icon = readFileSync("src/ui/ProviderIcon.tsx", "utf8");
const marks = [];
for (const [, id, body] of icon.matchAll(/\n  (\w+): \{\n([\s\S]*?)\n  \},/g)) {
  const viewBox = /viewBox: "([^"]+)"/.exec(body)?.[1];
  if (!viewBox) continue;
  const own = /^\s{4}fill: "(#[0-9A-Fa-f]{6})"/m.exec(body)?.[1];
  const paths = [...body.matchAll(/d: "([^"]+)"(?:, (fill: [^,}]+|evenOdd: true))?/g)].map(([, d, extra]) => `<path d="${d}"${/evenOdd/.test(extra ?? "") || /evenOdd: true/.test(body) ? ' fill-rule="evenodd" clip-rule="evenodd"' : ""}${/fill: \[/.test(extra ?? "") ? ' fill-opacity=".45"' : ""}/>`);
  if (!paths.length) continue;
  const svg = join(work, "provider-" + id + ".svg");
  writeFileSync(svg, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${MARK}" height="${MARK}"><g fill="${own ?? "#000000"}">${paths.join("")}</g></svg>`);
  execFileSync(renderer, [svg, join(OUT, "provider-" + id + ".png"), String(MARK)]);
  marks.push(id + (own ? " (own color)" : ""));
}
// Kiro's four colored paths are shared constants in ProviderIcon, outside the inline marks above.
const kiroPath = (part) => {
  const path = new RegExp('^  ' + part + ': "([^"]+)"', 'm').exec(icon)?.[1];
  if (!path) throw new Error("Missing Kiro path: " + part);
  return path;
};
const kiro = join(work, "provider-kiro.svg");
writeFileSync(kiro, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1200">' + [["tile", "#9046ff"], ["ghost", "white"], ["left", "black"], ["right", "black"]].map(([part, color]) => '<path fill="' + color + '" d="' + kiroPath(part) + '"/>').join("") + '</svg>');
execFileSync(renderer, [kiro, join(OUT, "provider-kiro.png"), String(MARK)]);
marks.push("kiro (own color)");
// Antigravity's mark is a picture in the app too.
execFileSync("sips", ["-Z", String(MARK), "assets/images/providers/antigravity.png", "--out", join(OUT, "provider-antigravity.png")], { stdio: "ignore" });
marks.push("antigravity (picture)");
console.log("\nmarks: " + marks.join(", "));

const inks = Object.entries(kit.palettes).filter(([, colors]) => colors).map(([name, colors]) => `  "${name.toLowerCase()}": "${colors[3]}",`);
const paletteColors = Object.entries(kit.palettes)
  .filter(([, colors]) => colors)
  .map(([name, colors]) => `  "${name.toLowerCase()}": [${colors.map((c) => `"${c}"`).join(", ")}],`);
// The shared table of retired characters, for what a saved widget, a push or a cached chat still names.
const retired = (prefix) => [
  "/// Retired characters and what each is drawn as (link-host/botkin-heads.mjs).",
  `let ${prefix}RetiredHeads: [String: (head: String, palette: String)] = [`,
  ...Object.entries(RETIRED_HEADS).map(([id, [head, palette]]) => `  "${id}": ("${head}", "${palette}"),`),
  "]",
  "",
  "/// The character and palette to draw. A retired one is replaced; its own colors are kept.",
  `func ${prefix}Kept(_ head: String, _ palette: String) -> (head: String, palette: String) {`,
  `  guard let kept = ${prefix}RetiredHeads[head] else { return (head, palette) }`,
  `  return (kept.head, palette == "original" || palette.isEmpty ? kept.palette : palette)`,
  "}",
  "",
];
writeFileSync(
  "targets/widgets/BotkinHeads.swift",
  [
    "// Generated by scripts/build-widget-assets.mjs from design/botkins-kit. Do not edit by hand.",
    "import Foundation",
    "",
    "/// Where a head's eyes sit (in the head's own units, placed by tx, ty and scale on a 256 canvas) and its own eye color.",
    "struct BotkinHead {",
    "  let tx: Double, ty: Double, scale: Double, left: Double, right: Double, y: Double",
    "  let ink: String",
    "}",
    "",
    "let botkinHeads: [String: BotkinHead] = [",
    ...heads.map((h) => `  "${h.id}": BotkinHead(tx: ${h.tx}, ty: ${h.ty}, scale: ${h.scale}, left: ${h.left}, right: ${h.right}, y: ${h.y}, ink: "${h.ink}"),`),
    "]",
    "",
    ...retired("botkin"),
    "/// The eye color of each kit palette. Original keeps the head's own.",
    "let botkinPaletteInk: [String: String] = [",
    ...inks,
    "]",
    "",
    "/// The four colors [shell, accent, paper, ink] of each kit palette, for tinting downloaded faces.",
    "let botkinPaletteColors: [String: [String]] = [",
    ...paletteColors,
    "]",
    "",
  ].join("\n"),
);
writeFileSync(
  "targets/watch/WatchBotkinHeads.swift",
  [
    "// Generated by scripts/build-widget-assets.mjs from design/botkins-kit. Do not edit by hand.",
    "import Foundation",
    "",
    "struct WatchHeadGeometry {",
    "  let tx: Double, ty: Double, scale: Double, left: Double, right: Double, y: Double",
    "  let ink: String",
    "}",
    "",
    "let watchHeads: [String: WatchHeadGeometry] = [",
    ...heads.map((h) => `  "${h.id}": .init(tx: ${h.tx}, ty: ${h.ty}, scale: ${h.scale}, left: ${h.left}, right: ${h.right}, y: ${h.y}, ink: "${h.ink}"),`),
    "]",
    "",
    ...retired("watch"),
    "let watchPaletteColors: [String: [String]] = [",
    ...paletteColors,
    "]",
    "",
  ].join("\n"),
);
rmSync(work, { recursive: true, force: true });
finishWidgetBuild?.();
console.log("\n" + heads.length + " heads × " + Object.keys(kit.palettes).length + " palettes → " + OUT);

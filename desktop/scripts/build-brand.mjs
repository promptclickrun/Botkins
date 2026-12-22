#!/usr/bin/env node
// Draws every icon and logo from the Botkins artwork (The Crew) in assets/brand: for this app, the
// phone app, the browser extension, the profile page and the website. Change an SVG there, then run
//   node scripts/build-brand.mjs
// Uses Playwright's Chromium, or the one at CHROMIUM_PATH.
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const art = (name) => readFileSync(new URL("desktop/assets/brand/" + name + ".svg", root), "utf8");
const PHONE = "mobile/assets/images/";

// [artwork, file, width, opaque]. The height follows the artwork. At 32 pixels and under it is the
// solo face, as three faces blur together. App Store icons may not have an alpha channel.
const FILES = [
  ["icon-mac", "desktop/assets/icon-mac.png", 1024],
  ["icon-light", "desktop/assets/icon-win.png", 1024],
  ["icon-light", "desktop/public/icon.png", 256],
  ["solo", "desktop/public/tray.png", 64],
  // The menu bar icon is one color, which macOS tints.
  ["solo-black", "desktop/public/trayTemplate.png", 18],
  ["solo-black", "desktop/public/trayTemplate@2x.png", 36],
  ["wordmark-light", "desktop/public/wordmark.png", 640],
  ["wordmark-dark", "desktop/public/wordmark-dark.png", 640],
  // The middle of a managed Botkins display (docker/desktop/botkins-desktop).
  ["horizontal-dark", "desktop/docker/desktop/botkins-mark.png", 320],
  ["icon-full-light", PHONE + "icon.png", 1024, true],
  ["icon-full-dark", PHONE + "icon-dark.png", 1024, true],
  ["icon-full-tinted", PHONE + "icon-tinted.png", 1024, true],
  ["adaptive-light", PHONE + "adaptive-foreground.png", 1024],
  ["adaptive-monochrome", PHONE + "adaptive-monochrome.png", 1024],
  ["solo-white", PHONE + "notification.png", 96],
  ["splash-light", PHONE + "splash.png", 1024],
  ["splash-dark", PHONE + "splash-dark.png", 1024],
  ["wordmark-light", PHONE + "wordmark.png", 1400],
  ["wordmark-dark", PHONE + "wordmark-dark.png", 1400],
  // The icons a person can pick in Settings › Appearance (plugins/withAppIcons.js).
  ...["light", "dark", "black", "white"].flatMap((name) => [
    ["icon-full-" + name, PHONE + "app-icons/" + name + ".png", 1024, true],
    ["adaptive-" + name, PHONE + "app-icons/android/" + name + "_foreground.png", 432],
    ["icon-" + name, PHONE + "app-icons/android/" + name + ".png", 192],
  ]),
  ["solo", "extension/icons/icon-16.png", 16],
  ["solo", "extension/icons/icon-32.png", 32],
  ["icon-light", "extension/icons/icon-48.png", 48],
  ["icon-light", "extension/icons/icon-128.png", 128],
  ["icon-light", "profiles/public/mark.png", 256],
  ["icon-light", "docs/assets/icon.png", 256],
  ["icon-light", "docs/assets/mark.png", 256],
  ["wordmark-light", "docs/assets/wordmark.png", 960],
  ["wordmark-dark", "docs/assets/wordmark-dark.png", 960],
];

const TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}
/** RGBA pixels as a PNG, without its alpha channel when `opaque`. */
function png(rgba, width, height, opaque) {
  const channels = opaque ? 3 : 4;
  const rows = Buffer.alloc(height * (width * channels + 1));
  let at = 0;
  for (let y = 0; y < height; y++) {
    at++; // Each row starts with its filter: none.
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) rows[at++] = rgba[(y * width + x) * 4 + c];
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, opaque ? 2 : 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
try {
  const page = await browser.newPage();
  for (const [name, file, width, opaque] of FILES) {
    const drawn = await page.evaluate(async ({ svg, width }) => {
      const image = new Image();
      image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      await image.decode();
      const height = Math.round((width * image.naturalHeight) / image.naturalWidth);
      // Drawn large and halved, so a small icon keeps clean edges.
      let scale = 1;
      while (scale < 16 && width * scale * 2 <= 2048) scale *= 2;
      const canvasOf = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });
      let canvas = canvasOf(width * scale, height * scale);
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      for (; scale > 1; scale /= 2) {
        const half = canvasOf(canvas.width / 2, canvas.height / 2);
        const context = half.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(canvas, 0, 0, half.width, half.height);
        canvas = half;
      }
      const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
      let text = "";
      for (let i = 0; i < data.length; i += 32768) text += String.fromCharCode(...data.subarray(i, i + 32768));
      return { height, pixels: btoa(text) };
    }, { svg: art(name), width });
    writeFileSync(new URL(file, root), png(Buffer.from(drawn.pixels, "base64"), width, drawn.height, opaque));
  }
} finally {
  await browser.close();
}
console.log(FILES.length + " icons and logos drawn.");

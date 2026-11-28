// The gadget's screen, drawn on this computer: every screen to a PNG file (firmware/host/screens.cpp),
// then a look at the pixels that say the most: the Botkin's own colours, the ring's colour for the
// state, and a dimmed screen darker than an awake one.
//
//   sh firmware/build-host.sh && node --test tests/*.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const SCREENS = process.env.BOTKINS_GADGET_SCREENS ?? join(here, "../firmware/build/botkins-gadget-screens");
const dir = mkdtempSync(join(tmpdir(), "gadget-screens-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let output = "";
before(() => {
  output = execFileSync(SCREENS, [dir], { encoding: "utf8" });
});

/** An 8-bit RGB or RGBA PNG, as stb_image_write writes it: { width, height, at(x, y) -> [r, g, b] }. */
function png(file) {
  const bytes = readFileSync(file);
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${file} is a PNG`);
  let width = 0, height = 0, channels = 0;
  const data = [];
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0), height = body.readUInt32BE(4);
      assert.equal(body[8], 8, "8 bits a channel");
      channels = { 2: 3, 6: 4 }[body[9]];
    } else if (type === "IDAT") data.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels, pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? pixels[y * stride + i - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= channels ? pixels[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      pixels[y * stride + i] = (line[i] + predictor) & 0xff;
    }
  }
  const at = (x, y) => [...pixels.subarray((y * width + x) * channels, (y * width + x) * channels + 3)];
  return { width, height, at };
}

const hex = (value) => [value >> 16, (value >> 8) & 0xff, value & 0xff];
const near = (pixel, colour, tolerance = 12) => pixel.every((v, i) => Math.abs(v - colour[i]) <= tolerance);
/** How many pixels of the square (the 466 design's units, at 466) are near `colour`. */
function count(image, colour, [x0, y0, x1, y1], tolerance = 12) {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (near(image.at(x, y), colour, tolerance)) n++;
  return n;
}
function brightness(image, [x0, y0, x1, y1]) {
  let sum = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += image.at(x, y).reduce((a, b) => a + b, 0);
  return sum / ((x1 - x0) * (y1 - y0) * 3);
}
const FACE = [123, 62, 343, 282]; // where the large Botkin sits
const read = (name) => png(join(dir, `${name}.png`));
/** The ring's colour at the top of the screen, just right of centre. */
const top = (image) => image.at(Math.floor(image.width / 2) + 3, 1);

test("every screen is a PNG of its canvas's size", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".png"));
  const listed = output.split("\n").filter((l) => l.includes(".png")).map((l) => l.split(" ")[0]);
  assert.ok(files.length >= 39, `${files.length} screens`);
  assert.deepEqual(files.sort(), listed.sort());
  for (const file of files) {
    const { width, height } = png(join(dir, file));
    const want = file.includes("-320x240") ? [320, 240] : file.includes("-240") ? [240, 240] : [466, 466];
    assert.deepEqual([width, height], want, file);
  }
  assert.match(output, /quick checks ok/);
});

test("the Botkin is drawn in its own colours", () => {
  // Tidepool's honey paint and teal shell; Spool's gold; the original Botkin's green at first start.
  const ready = read("ready");
  assert.ok(count(ready, hex(0xe1b364), FACE) > 500, "Tidepool's honey");
  assert.ok(count(ready, hex(0x426c62), FACE) > 300, "Tidepool's shell");
  assert.ok(count(read("spool-ready"), hex(0xc58e29), FACE) > 300, "Spool's gold");
  assert.ok(count(read("setup"), hex(0x75926c), FACE) > 300, "the original Botkin's green");
  assert.equal(count(read("setup"), hex(0x426c62), FACE, 6), 0, "not Tidepool at first start");
  // A pose the bot has no face for: the original Botkin stands in.
  assert.ok(count(read("missing-face"), hex(0x75926c), FACE) > 300);
});

test("the ring says the state", () => {
  assert.ok(near(top(read("working")), hex(0xe8a945)), "honey while working");
  assert.ok(near(top(read("working-240")), hex(0xe8a945)), "honey at 240 too");
  assert.ok(near(top(read("needs-permission")), hex(0xe07a55)), "clay while a request waits");
  assert.ok(near(top(read("listening")), hex(0xfff8ea)), "cream while listening");
  assert.ok(near(top(read("ready")), hex(0x3a332e), 16), "a hairline at rest");
  assert.ok(near(top(read("removed")), hex(0xe07a55)), "clay when removed");
  // Speaking: the shell colour from the face (Tidepool's #548679, a fifth of the way to white).
  assert.ok(near(top(read("speaking")), hex(0x769e94)), "Tidepool's shell while speaking");
  assert.ok(!near(top(read("spool-speaking")), hex(0x769e94)), "another bot, another colour");
  // The working arc grows with the steps: it reaches the left side (three quarters round) only after many.
  const left = (name) => read(name).at(1, 233);
  assert.ok(!near(left("working-first-step"), hex(0xe8a945)));
  assert.ok(near(left("working-many-steps"), hex(0xe8a945)));
  for (const name of ["setup", "dimmed"]) assert.ok(near(top(read(name)), [0, 0, 0], 4), `no ring: ${name}`);
});

test("dimmed is much darker than ready", () => {
  const awake = brightness(read("ready"), FACE), dimmed = brightness(read("dimmed"), FACE);
  assert.ok(dimmed < awake * 0.45, `${dimmed} against ${awake}`);
  assert.ok(dimmed > 0, "the Botkin is still there");
});

test("the quick controls show a Wi-Fi button only on a board that asks for one", () => {
  const CREAM = hex(0xfff8ea);
  const CENTRE = [213, 202, 253, 242];
  assert.equal(count(read("quick"), CREAM, CENTRE), 0, "no button without it");
  assert.ok(count(read("quick-wifi"), CREAM, CENTRE) > 20, "the Wi-Fi icon at the centre");
  const rest = [0, 0, 466, 190];
  assert.equal(brightness(read("quick-wifi"), rest), brightness(read("quick"), rest), "the rest of the panel is the same panel");
});

// The battery row at the top of the quick controls, inside the volume dial's ends.
const BATTERY_ROW = [170, 26, 296, 50];
const nonBlack = (image, [x0, y0, x1, y1], tolerance = 8) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!near(image.at(x, y), [0, 0, 0], tolerance)) n++;
  return n;
};

test("the quick controls show the battery on a board that has one", () => {
  const CREAM = hex(0xfff8ea), HONEY = hex(0xe8a945), CLAY = hex(0xe07a55), MUTED = hex(0xb9ae9c);
  assert.equal(nonBlack(read("quick"), BATTERY_ROW), 0, "no gauge without a battery");
  const known = read("quick-battery"), charging = read("quick-battery-charging"), low = read("quick-battery-low"), unknown = read("quick-battery-unknown");
  assert.ok(count(known, CREAM, BATTERY_ROW) > 80, "a reading: a cream level and its percent");
  assert.equal(count(known, HONEY, BATTERY_ROW, 20), 0, "not charging: no honey bolt");
  assert.ok(count(charging, HONEY, BATTERY_ROW) > 60, "charging: honey");
  assert.ok(count(low, CLAY, BATTERY_ROW) > 20, "low: clay");
  assert.ok(count(unknown, MUTED, BATTERY_ROW) > 40, "unknown: muted words");
  assert.ok(count(unknown, CREAM, BATTERY_ROW, 6) < 10, "unknown: no level drawn");
  assert.ok(nonBlack(read("quick-battery-240"), [88, 12, 152, 28]) > 20, "scaled to a 240 screen");
  const rest = [0, 70, 466, 466];
  assert.equal(brightness(known, rest), brightness(read("quick"), rest), "the buttons and the dial are unchanged");
});

// ── The menus (botkins/nav.hpp) ──
const CREAM = hex(0xfff8ea), HONEY = hex(0xe8a945), CLAY = hex(0xe07a55), TIDE = hex(0x6fa596);
const CARD = hex(0x1b1715), PRESSED = hex(0x2f2824), DOT_OFF = hex(0x46403b);
const LIST_PAGES = ["nav-settings", "nav-settings-scrolled", "nav-settings-muted", "nav-sound", "nav-sound-muted", "nav-display", "nav-display-scrolled",
  "nav-wifi", "nav-wifi-empty", "nav-battery", "nav-battery-unknown", "nav-battery-low", "nav-status", "nav-power", "nav-power-armed"];
/** The two page dots' centres at 466 (8 px dots, 20 apart, at y 446). */
const DOTS = [[223, 446], [243, 446]];

test("page dots: Home and Settings only, the page on show in cream", () => {
  const home = read("nav-home"), settings = read("nav-settings");
  assert.ok(near(home.at(...DOTS[0]), CREAM, 10) && near(home.at(...DOTS[1]), DOT_OFF, 10), "Home: the first dot is lit");
  assert.ok(near(settings.at(...DOTS[1]), CREAM, 10) && near(settings.at(...DOTS[0]), DOT_OFF, 10), "Settings: the second dot is lit");
  for (const name of ["nav-sound", "nav-battery", "nav-power", "nav-wifi"]) {
    const image = read(name);
    assert.ok(!near(image.at(...DOTS[0]), CREAM, 10) && !near(image.at(...DOTS[1]), CREAM, 10), `no dots on ${name}`);
  }
  // The dots stay put while the pages slide, lit half way between.
  const mid = read("nav-swipe-mid");
  const lit = (p) => p.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(lit(mid.at(...DOTS[0])) - lit(mid.at(...DOTS[1]))) < 40, "half way: both dots half lit");
});

test("menus: a honey title, cards in the Halo fill, nothing outside the column", () => {
  for (const name of LIST_PAGES) {
    const image = read(name);
    assert.ok(count(image, HONEY, [100, 30, 366, 70]) > 60, `${name}: the title in honey`);
    // The column is 330 wide at x 68; outside it, under the title, the screen is black.
    assert.equal(nonBlack(image, [0, 76, 62, 466]), 0, `${name}: nothing left of the column`);
    assert.equal(nonBlack(image, [404, 76, 466, 466]), 0, `${name}: nothing right of the column (values cut with "…")`);
  }
  assert.ok(count(read("nav-settings"), CARD, [68, 84, 398, 142], 3) > 8000, "the first card is #1B1715");
  assert.ok(count(read("nav-settings-pressed"), PRESSED, [68, 152, 398, 210], 3) > 8000, "a pressed card is #2F2824");
  assert.ok(count(read("nav-settings"), PRESSED, [68, 84, 398, 466], 3) < 50, "and only while pressed");
  assert.ok(count(read("nav-back-pressed"), PRESSED, [120, 28, 346, 72], 3) > 1500, "the header lights while pressed");
});

test("menus: values that say the state", () => {
  assert.ok(count(read("nav-settings"), TIDE, [300, 424, 400, 466]) > 20, "Status: Online in tide");
  assert.ok(count(read("nav-settings"), HONEY, [300, 356, 400, 414]) > 30, "Battery: honey while charging");
  assert.ok(count(read("nav-settings-muted"), CLAY, [300, 356, 400, 414]) > 6, "Battery: clay when low");
  assert.ok(count(read("nav-sound"), TIDE, [320, 84, 400, 142]) > 300, "the microphone's switch on, in tide");
  assert.equal(count(read("nav-sound-muted"), TIDE, [320, 84, 400, 142]), 0, "and off when muted");
  assert.ok(count(read("nav-sound"), HONEY, [90, 214, 380, 230]) > 400, "the volume's track filled in honey");
  assert.ok(count(read("nav-battery"), HONEY, [100, 100, 366, 170]) > 400, "the battery's percent in honey while charging");
  assert.ok(count(read("nav-battery-low"), CLAY, [100, 100, 366, 170]) > 300, "and clay when low");
  assert.ok(count(read("nav-power-armed"), CLAY, [100, 152, 400, 210]) > 150, "Restart asks for its second tap in clay");
  assert.ok(count(read("nav-power"), CLAY, [100, 152, 400, 210]) < 20, "but only once tapped");
});

test("slides: two pages side by side", () => {
  const mid = read("nav-swipe-mid");
  assert.ok(count(mid, hex(0xe1b364), [0, 0, 233, 466]) > 150, "Home's Botkin on the left half");
  assert.ok(count(mid, CARD, [233, 84, 466, 400], 3) > 8000, "Settings' cards on the right half");
  const push = read("nav-push-mid");
  assert.ok(count(push, HONEY, [340, 90, 420, 140]) > 30, "pushing Sound: its microphone card comes in from the right");
  assert.ok(count(push, HONEY, [0, 30, 280, 70]) > 30, "while Settings' title leaves to the left");
  const pop = read("nav-pop-mid");
  assert.ok(count(pop, CARD, [0, 84, 140, 400], 3) > 3000, "popping: Settings comes back from the left");
});

test("scrolling: frames copied from the list drawn once are the same pixels as a still page", () => {
  const same = (a, b) => {
    const x = read(a), y = read(b);
    for (let row = 0; row < 466; row += 1) for (let col = 0; col < 466; col += 3) assert.deepEqual(x.at(col, row), y.at(col, row), `${a} and ${b} at ${col},${row}`);
  };
  same("nav-settings-scrolled", "nav-settings-scrolling");
  same("nav-display-still", "nav-display-gliding");
  // Pulled past the top: the cards move down, the title stays.
  const pulled = read("nav-settings-pulled");
  assert.ok(count(pulled, HONEY, [100, 30, 366, 70]) > 60, "the title stays put");
  assert.ok(nonBlack(pulled, [62, 84, 404, 120]) < nonBlack(read("nav-settings"), [62, 84, 404, 120]), "black above the first card");
});

import {
  beamPath, burst, cliffs, clouds, coastLight, far, gulls, lantern, moon, near, planetPosition, planets,
  reflection, ribbons, ripples, shore, sky, spark, stars, tower, trees, type ThinkingStyle,
} from "./shared/thinkingScene";
import { inset, stopX } from "./thinking";

type Paint = string | CanvasGradient;
const art = new Map<string, Path2D>();
function path(d: string) {
  if (!art.has(d)) art.set(d, new Path2D(d));
  return art.get(d)!;
}

export function paintScene(c: CanvasRenderingContext2D, width: number, height: number, style: ThinkingStyle,
  count: number, effort: number, phase: number, sparkle: number) {
  const gradient = (colors: string[], end = 70, start = 0, horizontal = false) => {
    const g = horizontal ? c.createLinearGradient(start, 0, end, 0) : c.createLinearGradient(0, start, 0, end);
    colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
    return g;
  };
  const fill = (d: string | Path2D, color: Paint, opacity = 1) => {
    c.globalAlpha = opacity;
    c.fillStyle = color;
    c.fill(typeof d === "string" ? path(d) : d);
  };
  const line = (d: string | Path2D, color: Paint, size: number, opacity = 1) => {
    c.globalAlpha = opacity;
    c.strokeStyle = color;
    c.lineWidth = size;
    c.stroke(typeof d === "string" ? path(d) : d);
  };
  const disc = (x: number, y: number, r: number, color: Paint, opacity = 1) => {
    c.globalAlpha = opacity;
    c.fillStyle = color;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  };
  const glow = (x: number, y: number, r: number, color: string) => {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, color.slice(0, 7) + "00");
    disc(x, y, r, g);
  };
  const wash = (colors: string[], opacity = 1, start = 0, end = 70) => {
    c.fillStyle = gradient(colors, end, start);
    c.globalAlpha = opacity;
    c.fillRect(0, start, 320, end - start);
  };
  const xScale = width / 320, yScale = height / 70;
  const starLight = 0.6 + 0.2 * Math.cos(phase * 1.4);
  c.save();
  c.scale(xScale, yScale);
  c.lineCap = "round";
  if (style === "coast") {
    const { dusk, night, sunX, sunY, moonY } = coastLight(effort);
    wash(sky.day, 1, 0, 44);
    wash(sky.dusk, dusk, 0, 44);
    wash(sky.night, night, 0, 44);
    line(stars, "white", 1, night * starLight);
    line(clouds, "#fff0dd", 1, 0.32 - night * 0.2);
    line(gulls, "#544357", 0.95, 1 - night);
    c.save();
    c.translate(sunX, 0);
    c.scale(yScale / xScale, 1);
    glow(0, sunY, 38, "#ffe6a888");
    disc(0, sunY, 9, "#fff9d8", 1 - night);
    c.translate(0, moonY);
    fill(moon, "#fff6dc", night);
    c.restore();
    fill(far, "#db876e");
    fill(far, "#7453a2", night);
    fill(near, "#925369");
    fill(near, "#4d3b83", night);
    wash(sky.sea, 1, 43);
    wash(sky.deep, effort, 43);
    c.save();
    c.translate(3 * Math.sin(phase), 0);
    line(ripples, "#bbf2ff", 0.7, 0.33);
    c.translate(sunX + 2 * Math.sin(phase * 1.8), 0);
    line(reflection, gradient(["#fff5ad", "#ffda8033"], 70, 43), 1);
    c.restore();
    for (const shape of [trees, cliffs]) {
      fill(shape, "#373952");
      fill(shape, "#201d42", night);
    }
    fill(shore, "#13213a");
    fill(tower, "#ffe8c8");
    fill("M280 17H286V20H280Z", "#be5441");
    fill(lantern, "#262138");
    fill("M280 8H286V11H280Z", "#fff9aa");
    glow(283, 10, 14, "#ffeb87aa");
    fill(new Path2D(beamPath(phase)), gradient(["#fff4b400", "#fff8bd"], 281, 187, true), 0.53 + 0.42 * Math.sin(phase * 1.32));
  } else {
    wash(sky[style]);
    line(stars, "white", 0.9, starLight);
    if (style === "current") {
      glow(62, 34, 125, "#1845dd55");
      glow(239, 36, 108, "#a73ffa55");
      const ink = gradient(sky.ribbon, 320, 0, true);
      c.globalCompositeOperation = "lighter";
      const strands = new Path2D(ribbons(effort, phase, false));
      line(new Path2D(ribbons(effort, phase, true)), ink, 0.7, 0.24);
      line(strands, ink, 4, 0.16);
      line(strands, ink, 1.25, 0.88);
    } else {
      glow(232, 40, 126, "#ff6e4566");
      c.translate(102, 38);
      c.rotate(-0.16);
      planets.forEach(({ radius, size, color }, i) => {
        const ring = new Path2D();
        ring.ellipse(0, 0, radius, radius / 4, 0, 0, Math.PI * 2);
        line(ring, "#ffe1cc", 0.8, 0.38);
        const { cx, cy } = planetPosition(i, phase, effort);
        c.save();
        c.translate(cx, cy);
        c.scale(yScale / xScale, 1);
        glow(0, 0, 10, "#fff3cb88");
        disc(0, 0, size, color);
        c.restore();
      });
      c.scale(yScale / xScale, 1);
      glow(0, 0, 40, "#ff833bdd");
      glow(0, 0, 20, "#ffdf91cd");
      disc(0, 0, 9, "#ffe6a9");
    }
  }
  c.restore();

  const y = height * 0.56, x = stopX(effort * (count - 1), count, width);
  c.save();
  const rail = new Path2D();
  rail.moveTo(inset, y);
  rail.lineTo(width - inset, y);
  line(rail, "#080d2955", 4);
  line(rail, "#ffffff85", 1.4);
  const filled = new Path2D();
  filled.moveTo(inset, y);
  filled.lineTo(x, y);
  line(filled, "#fffde7", 2.4);
  for (let i = 0; i < count; i++) {
    const tick = stopX(i, count, width);
    disc(tick, y, 5.25, "#12193366");
    disc(tick, y, 3.7, "white");
    if (tick > x) disc(tick, y, 2.1, "#50476b");
  }
  if (sparkle < 1) for (const ray of burst) {
    c.save();
    c.translate(x + ray.x * (21 + sparkle * 30), y + ray.y * (19 + sparkle * 17));
    c.scale(ray.size, ray.size);
    fill(spark, "#fff8c2", 1 - sparkle);
    c.restore();
  }
  c.restore();
}

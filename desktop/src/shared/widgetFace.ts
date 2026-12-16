// One comparison drawing for both chats. Positions are in points inside the selected family,
// not percentages of a chat bubble. SVG is display-only; Save and Edit stay outside it.
import type { WidgetDraft, WidgetItem, WidgetOptions } from "./homeWidgets.ts";
import { ringArc, svgColor } from "./widgetArt.ts";
import { chartPoints, coastHills, widgetCanvas, widgetSample, widgetSizes } from "./widgetPreview.ts";
import { drawingSvg, drawingWords, paintColor } from "./generated/widget-drawing.mjs";

const cloud = "M6 16a4 4 0 0 1 0-8a6 6 0 0 1 11.7 1a3.5 3.5 0 0 1 0 7Z";
const symbols: Record<NonNullable<WidgetItem["condition"]>, string> = {
  sun: "M12 7a5 5 0 1 0 .01 0 M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2",
  cloud, "partly-cloudy": `${cloud} M17 5a4 4 0 1 1 4 5M16 1v1m6 1-1 1`,
  rain: `${cloud} M8 19l-1 2m6-2-1 3m6-3-1 2`, storm: `${cloud} M12 13l-2 5h4l-2 5`,
  snow: "M12 2v20M3 7l18 10M3 17 21 7M9 4l3 3 3-3M9 20l3-3 3 3M3 11l4-2V5m10 0v4l4 2M3 13l4 2v4m10 0v-4l4-2",
  fog: `${cloud} M2 19h14m-8 3h13`, wind: "M2 8h10a3 3 0 1 0-3-3M5 12h14a3 3 0 1 0-3-3M2 16h12a3 3 0 1 1-3 3",
};

// Truncate only the drawing. The accessibility label keeps the original words.
function fit(value: string, width: number, size: number) {
  let used = 0, result = "";
  for (const letter of value) {
    used += size * (/[\s.,:iltI]/.test(letter) ? .31 : /[MW@]|[^\u0000-\u02ff]/.test(letter) ? .95 : .61);
    if (used > width) return [...result].slice(0, -1).join("") + "…";
    result += letter;
  }
  return result;
}

type FaceOptions = { idPrefix?: string; platform?: "ios" | "android" | "web"; fluid?: boolean };

/**
 * A checked layout's drawing at its family's design box, or undefined for the legacy drawing.
 * `size` carries the canvas in points, so the chat keeps the widget's real proportions.
 */
export function drawnFace(widget: WidgetDraft, options: WidgetOptions, dark: boolean, now = Date.now(), extra: FaceOptions = {}) {
  const canvas = widgetCanvas(widget, options.size, now);
  if (!canvas) return;
  const { face, width, height } = canvas;
  const mode = dark ? "dark" : "light";
  const size = { ...(widgetSizes.find(s => s.value === options.size) ?? widgetSizes[1]), width, height };
  return {
    size, drawn: true as const, bg: paintColor(face.background, mode),
    description: [size.label, options.title, ...drawingWords(face)].filter(Boolean).join(", "),
    svg: drawingSvg(face, mode, { width, height, ...extra }),
  };
}

export function widgetFace(widget: WidgetDraft, options: WidgetOptions, dark: boolean, now = Date.now(), extra: FaceOptions = {}) {
  const drawn = drawnFace(widget, options, dark, now, extra);
  if (drawn) return drawn;
  const sample = widgetSample(widget, options, now, dark);
  const { size, palette, small, large, art, coast, rows, progress, trend, unit, updated, join } = sample;
  const [fg, bg, accent] = [palette.fg, palette.bg, palette.accent].map(svgColor);
  const { width, height } = size;
  const pad = small ? 14 : sample.extraLarge || sample.tall ? 22 : 16;
  const { left, top, bottom, right } = art?.reserve ?? { left: 0, top: 0, bottom: 0, right: coast ? width * .30 : 0 };
  const w = width - 2 * pad - left - right, h = height - 2 * pad - top - bottom;
  const inner = h - (updated ? 19 : 0);
  const wideTablet = sample.extraLarge && w >= 450 && h >= 190;
  const column = w * .35, rightX = column + 41, rightWidth = w - rightX;
  const shapes: string[] = [];
  const words: string[] = [size.label, options.title];
  const text = (raw: string | undefined, x: number, y: number, max: number, pt = 14, weight = 500, color = fg, center = false) => {
    if (!raw || max < 6) return;
    if (raw !== options.title) words.push(raw);
    // SvgXml keeps XML entities as literal letters. CDATA handles punctuation on both
    // clients. Always split the terminator and keep malformed UTF-16 out of data URIs.
    const value = fit(raw, max, pt).replace(/[\ud800-\udfff\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "�");
    const str = /[&<>]/.test(value) ? `<![CDATA[${value.replaceAll("]]>", "]]]]><![CDATA[>")}]]>` : value;
    shapes.push(`<text x="${x}" y="${y}" font-size="${pt}" font-weight="${weight}" text-anchor="${center ? "middle" : "start"}" fill="${color}">${str}</text>`);
  };
  const block = (x: number, y: number, width: number, height: number, radius: number, opacity = 1, fill = accent) => {
    if (width > 0 && height > 0) shapes.push(`<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}" opacity="${opacity}"/>`);
  };
  const pill = (s: string, x: number, y: number, width: number) => {
    block(x, y, width, 23, 12, .12);
    text(s, x + width / 2, y + 16, width - 6, 12, 700, accent, true);
  };
  const icon = (row: typeof rows[number], x: number, y: number, width: number) => {
    if (!row.condition || !Object.hasOwn(symbols, row.condition)) return;
    if (row.weather) words.push(row.weather);
    shapes.push(`<path d="${symbols[row.condition]}" transform="translate(${x} ${y}) scale(${width / 24})" fill="none" stroke="${accent}" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/>`);
  };
  const title = (width = w, y = 0) => text(options.title, 0, y + 15, width, 15, 700);
  const first = rows[0];
  const number = (width: number, y: number) => {
    const value = first.value ?? "";
    const unitPt = Math.min(18, width / Math.max(3, unit.length * 1.5));
    const unitWidth = unit ? unit.length * unitPt * .68 + 4 : 0;
    const digits = [...value].reduce((sum, c) => sum + (/[.,]/.test(c) ? .31 : /[-−]/.test(c) ? .42 : .65), 0);
    const pt = Math.max(12, Math.min(wideTablet ? 62 : large ? 48 : 43, y - 18, (width - unitWidth) / Math.max(1, digits)));
    const extent = Math.min(width - unitWidth, digits * pt);
    text(value, 0, y, width - unitWidth, pt, 700);
    text(unit, extent + 3, y, width - extent - 3, unitPt, 600);
  };
  const gauge = (x: number, y: number, width: number, height: number) => {
    if (!progress || width <= 0 || height <= 0) return;
    const { share, shape, done, count, percent } = progress;
    if (shape === "bar") {
      const thickness = Math.min(height, Math.max(6, height * .25));
      const top = y + (height - thickness) / 2;
      block(x, top, width, thickness, thickness / 2, .17);
      block(x, top, width * share, thickness, thickness / 2);
    } else if (shape === "marks") {
      const cols = height <= 14 ? count : Math.min(count, Math.ceil(Math.sqrt(count * width / height)));
      const dx = width / cols, dy = height / Math.ceil(count / cols);
      for (let i = 0; i < count; i++) block(x + (i % cols + .12) * dx, y + (Math.floor(i / cols) + .12) * dy,
        dx * .76, dy * .76, Math.min(dx, dy) * .17, i < done ? 1 : .17);
    } else {
      const cx = x + width / 2, cy = y + height / 2, radius = Math.min(width, height) * .45;
      shapes.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="${accent}" stroke-width="${radius * .21}" opacity="0.17"/>`);
      if (share > 0) shapes.push(`<path d="${ringArc(cx, cy, radius, share)}" fill="none" stroke="${accent}" stroke-width="${radius * .21}" stroke-linecap="round"/>`);
      text(percent, cx, cy + radius * .15, radius * 1.6, radius * .43, 700, fg, true);
    }
  };
  const line = (x: number, y: number, width: number, height: number) => {
    if (!trend.length || height <= 20) return;
    const plot = height - 20, points = chartPoints(trend, width, plot);
    const end = points[points.length - 1];
    const low = Math.min(...trend), high = Math.max(...trend);
    if (low < 0 && high > 0) {
      const mid = y + chartPoints([low, 0, high], width, plot)[1].y;
      shapes.push(`<path d="M${x} ${mid}h${width}" stroke="${accent}" opacity=".5" stroke-dasharray="3 3"/>`);
    }
    if (points.length > 1) shapes.push(`<polyline points="${points.map(p => `${x + p.x},${y + p.y}`).join(" ")}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-linejoin="round"/>`);
    shapes.push(`<circle cx="${x + end.x}" cy="${y + end.y}" r="4" fill="${accent}"/>`);
    const samples = widget.items.slice(-trend.length);
    const caption = (i: number) => `${samples[i].label} · ${trend[i].toLocaleString()}`;
    text(caption(0), x, y + height - 3, width / 2, 11);
    if (trend.length > 1) text(caption(trend.length - 1), x + width * .75, y + height - 3, width / 2, 11, 500, fg, true);
  };

  const ranges = (x: number, top: number, width: number) => {
    const limit = wideTablet ? 8 : sample.tall ? 10 : 6;
    const days = rows.slice(0, Math.min(limit, Math.max(1, Math.floor((inner - top) / 28))));
    const temps = widget.items.slice(0, days.length);
    const min = Math.min(...temps.map(t => t.low!)), max = Math.max(...temps.map(t => t.high!));
    const rowH = (inner - top) / days.length;
    days.forEach((row, i) => {
      const y = top + rowH * (i + .5);
      block(x, y - rowH / 2, width, 1, 0, .1, fg);
      text(row.label, x, y + 5, width * .19); icon(row, x + width * .21, y - 8, 17);
      text(`${row.low}°`, x + width * .36, y + 5, width * .16, 13, 500, fg, true);
      text(`${row.high}°`, x + width * .92, y + 5, width * .16, 13, 700, fg, true);
      const start = x + width * .45, length = width * .37 - 6;
      const pos = (n: number) => max === min ? length / 2 : (n - min) / (max - min) * length;
      block(start, y - 3, length + 6, 6, 3, .1, fg);
      block(start + pos(temps[i].low!), y - 3, pos(temps[i].high!) - pos(temps[i].low!) + 6, 6, 3);
    });
  };
  const condition = first && `${widget.items[0].value == null ? "High · " : ""}${first.weather ?? ""}`;
  const highLow = first && `H ${first.high}°    L ${first.low}°`;
  const goalLabel = progress ? `${progress.reached ? "Goal reached · " : "Goal: "}${progress.goal}` : "";
  const status = progress ? progress.reached ? "Complete" : `${progress.percent} · ${progress.remaining} left` : "";
  const divider = () => block(column + 20, 0, 1, inner, 0, .13, fg);
  if (!first) {
    title(); text(sample.empty, 0, inner * .65, w, 16, 600);
  } else if (wideTablet && widget.kind === "forecast") {
    const y = Math.max(0, (inner - 210) / 2);
    icon(first, 0, y, 64); title(column, y + 73); number(column, y + 148);
    text(condition, 0, y + 172, column, 16, 600);
    text(highLow, 0, y + 194, column, 13);
    divider(); ranges(rightX, 0, rightWidth);
  } else if (wideTablet && widget.kind === "agenda" && rows.length > 1) {
    const y = Math.max(0, (inner - (join ? 158 : 116)) / 2);
    title(column, y); pill(first.time ?? "", 0, y + 30, 112);
    text(first.label, 0, y + 85, column, 22, 700); text(first.detail, 0, y + 111, column);
    if (join) pill("Join", 0, y + 126, 76);
    divider();
    const events = rows.slice(1, 1 + Math.floor(inner / 36));
    const step = inner / events.length;
    events.forEach((row, i) => {
      const cy = (i + .5) * step;
      if (i) block(rightX, cy - step / 2, rightWidth, 1, 0, .1, fg);
      const label = (row.time?.length ?? 0) > 9 ? 122 : 78;
      pill(row.time ?? "", rightX, cy - 12, label);
      text(row.label, rightX + label + 9, cy + 5, rightWidth - label - 9, 15, 600);
    });
  } else if (wideTablet && (progress || trend.length)) {
    const y = Math.max(0, (inner - (progress && trend.length ? 260 : 145)) / 2);
    title(column, y); number(column, y + 78);
    text(goalLabel || first.label, 0, y + 102, column, 14, 600, progress ? accent : fg);
    if (progress && trend.length) gauge(0, y + 114, column, Math.min(104, inner - 157));
    const bottom = y + (trend.length && progress ? Math.min(239, inner - 25) : 126);
    text(status, 0, bottom, column, 14, 600, accent);
    text(first.detail, 0, bottom + (progress ? 20 : 0), column, 13);
    divider();
    if (trend.length) line(rightX, 18, rightWidth, inner - 36);
    else gauge(rightX, 16, rightWidth, inner - 32);
  } else if (widget.kind === "forecast") {
    const tall = large && h >= 190, wide = !tall && !small && w >= 212;
    const hero = wide ? w * .4 : tall ? w * .72 : w;
    title(wide || tall ? hero : w - 21);
    number(hero, Math.min(64, inner * .57));
    text(condition, 0, Math.min(85, inner * .78), hero, 13, 600);
    if (tall) {
      icon(first, w * .79, 8, w * .20);
      ranges(0, Math.max(96, h * (sample.tall ? .22 : .30)), w);
    } else {
      if (inner > 90) text(highLow, 0, inner - 4, hero, 12, 600);
      if (!wide) icon(first, w - 19, 0, 19);
      else if (rows.length === 1) icon(first, w * .68, inner * .18, Math.min(w * .23, inner * .55));
      else {
        block(hero + 4, 0, 1, inner, 0, .12, fg);
        const pitch = (w - hero - 6) / (rows.length - 1);
        rows.slice(1).forEach((row, i) => {
          const x = hero + 6 + pitch * (i + .5);
          text(row.label, x, inner * .20, pitch, 12, 600, fg, true);
          icon(row, x - 11, inner * .38 - 11, 22);
          text(`${row.high}°`, x, inner * .70, pitch, 15, 700, fg, true);
          text(`${row.low}°`, x, inner * .88, pitch, 12, 500, fg, true);
        });
      }
    }
  } else if (widget.kind === "agenda") {
    const tall = large && h >= 195, split = !small && !tall && w > 230 && rows.length > 1;
    const hero = split ? w * .55 : w - (join ? 86 : 0);
    const y = small ? 0 : tall ? 6 : Math.max(0, (inner - (join && split ? 111 : 73)) / 2);
    const pillWidth = Math.min(hero, first.time && first.time.length > 9 ? 118 : 76);
    pill(first.time ?? "", 0, y, pillWidth);
    if (!small && hero - pillWidth > 55) text(first.duration, pillWidth + 7, y + 16, hero - pillWidth - 7, 12);
    if (small && first.label.length > 13 && inner >= 88) {
      const letters = [...first.label];
      const next = letters.lastIndexOf(" ", Math.floor(hero / 9));
      const cut = next > 0 ? next : Math.max(1, Math.floor(hero / 10));
      text(letters.slice(0, cut).join(""), 0, inner * .56, hero, 17, 700);
      text(letters.slice(cut).join("").trim(), 0, inner * .56 + 21, hero, 17, 700);
    } else text(first.label, 0, small ? inner * .64 : y + 48, hero, split ? 18 : small ? 17 : 22, 700);
    if (!small && inner > 68) text(first.detail, 0, y + 66, hero, 12);
    if (join) pill("Join", split ? 0 : w - 76, split ? inner - 23 : y + 15, 76);
    if (split) block(hero + 4, 0, 1, inner, 0, .12, fg);
    if (split || tall) rows.slice(1).forEach((row, i) => {
      const x = split ? hero + 14 : 0, start = split ? 0 : h * (sample.tall ? .21 : .32);
      const step = (inner - start) / (rows.length - 1), y = start + (i + .5) * step;
      if (tall || i) block(x, y - step / 2, w - x, 1, 0, .12, fg);
      if (split) {
        text(row.time, x, y - 3, w - x, 11, 700, accent);
        text(row.label, x, y + 13, w - x, 12, 600);
      } else {
        pill(row.time ?? "", 0, y - 12, pillWidth);
        text(row.label, pillWidth + 9, y + 5, w - pillWidth - 9, 14, 600);
      }
    });
  } else if (sample.list) {
    title(w - 36); pill(String(sample.total), w - 32, 0, 32);
    const list = rows.slice(0, wideTablet ? 2 * Math.floor((h - 54) / 28) : Math.max(1, Math.floor((h - 46) / 21)));
    const two = wideTablet && list.length > 1;
    const perColumn = two ? Math.ceil(list.length / 2) : list.length;
    const step = (inner - 26) / perColumn;
    const width = two ? (w - 32) / 2 : w;
    if (two) block(w / 2, 28, 1, inner - 28, 0, .1, fg);
    list.forEach((row, i) => {
      const x = i >= perColumn ? width + 32 : 0;
      const y = 26 + (i % perColumn + .5) * step;
      if (large && i % perColumn) block(x, y - step / 2, width, 1, 0, .12, fg);
      const prefix = row.aisle ?? (!small && widget.kind === "list" ? String(i + 1) : "");
      const indent = prefix ? Math.min(width * .4, prefix.length * 7 + 10) : 0;
      text(prefix, x, y + 5, indent, 12, 700, accent);
      text(row.label + (row.value != null ? ` × ${row.value}` : ""), x + indent, y + 5, (row.detail ? width * .58 : width) - indent, 14, 600);
      text(row.detail, x + width * .6, y + 5, width * .40, 12);
    });
  } else if (widget.kind === "score") {
    title();
    rows.forEach((row, i) => {
      if (wideTablet || sample.tall) {
        const cx = wideTablet ? (i + .5) * w / 2 : w / 2;
        const cy = wideTablet ? h / 2 : (i + .5) * h / 2;
        text(row.label, cx, cy - 58, 255, 22, 700, fg, true);
        text(row.value, cx, cy + 36, 258, 80, 700, fg, true);
        pill("+", cx - 54, cy + 65, 108);
        return;
      }
      const x = large ? 0 : i * w / 2, y = 22 + (large ? i * (h - 22) / 2 : 0), width = large ? w : w / 2;
      const mid = y + (h - 22) / (large ? 4 : 2);
      text(row.label, large ? 0 : x + width / 2, large ? mid : y + 15, large ? width * .32 : width, 13, 600, fg, !large);
      text(row.value, x + width / 2, mid + (large ? 15 : 0), width, large ? 48 : small ? 28 : 37, 700, fg, true);
      pill("+", large ? w - 55 : x + 3, large ? mid - 12 : h - 30, large ? 55 : width - 6);
    });
  } else {
    const compact = small || w < 158 || h < 96, tall = !compact && large && h >= 190;
    const hero = compact ? w : tall ? w * .65 : progress || trend.length ? w * .52 : w;
    title(hero); number(hero, Math.min(67, inner * .61));
    text(progress ? goalLabel : first.label !== options.title ? first.label : "",
      0, Math.min(88, inner * .81), hero, 13, 600, progress ? accent : fg);
    if (compact) {
      if (progress && progress.shape !== "ring" && h > 105) gauge(0, inner - 14, w, 12);
      if (!progress && inner > 105) text(first.detail, 0, inner - 4, w, 12);
    } else {
      const last = inner - (first.detail ? 20 : 1);
      if (progress) {
        if (tall && !trend.length) gauge(0, 105, w, last - 138);
        else gauge(w - (tall ? w * .31 : w * .40), 0, tall ? w * .31 : w * .40, tall ? h * (sample.tall ? .23 : .32) : last - (progress.shape === "ring" ? 2 : 21));
        if (tall || progress.shape !== "ring") text(status, tall ? 0 : w * .8, last - 4, tall ? w : w * .4, 12, 600, accent, !tall);
      }
      if (sample.tall && h >= 460 && trend.length) {
        const recent = widget.items.slice(1).slice(-4);
        const start = last - Math.min(h * .30, recent.length * 45) - (progress ? 24 : 0);
        const step = Math.min(h * .30 / recent.length, 45);
        line(0, h * .25, w, start - h * .25 - 12);
        recent.forEach((row, i) => {
          const y = start + i * step;
          block(0, y, w, 1, 0, .1, fg);
          text(row.label, 0, y + step * .64, w * .64);
          text(row.value?.toLocaleString(), w * .82, y + step * .64, w * .36, 15, 700, fg, true);
        });
      } else if (tall) line(0, 112, w, last - (progress ? 144 : 112));
      else if (!progress) line(w * .55, 5, w * .45, last - 7);
      text(first.detail, 0, !progress && !trend.length ? 105 : inner - 2, w, 12);
    }
  }
  text(updated, 0, h - 2, w, 11, 500);
  const landscape = coast ? `<g transform="translate(${width - 166} ${height - 174})"><circle cx="114" cy="80" r="27" fill="#ffca73"/>${coastHills.map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`).join("")}</g>` : "";
  const canvas = art?.svg ?? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${landscape}</svg>`;
  const drawing = `<g transform="translate(${pad + left} ${pad + top})" font-family="-apple-system, system-ui, sans-serif">${shapes.join("")}</g>`;
  return { size, drawn: false as const, bg, description: words.join(", "), svg: canvas.replace(/<\/svg>$/, () => drawing + "</svg>") };
}

// Lay out a react-test-renderer tree with Yoga, the flexbox engine React Native uses, and report
// every box that spills past its parent. Text is measured with a width-per-character estimate that
// is a little wider than Open Sans, so a pass here leaves room on a real phone.
import * as YogaEnums from "yoga-layout/load";
const { loadYoga } = YogaEnums;
import type { ReactTestRendererJSON } from "react-test-renderer";

type Yoga = Awaited<ReturnType<typeof loadYoga>>;
type YNode = ReturnType<Yoga["Node"]["create"]>;
type Json = ReactTestRendererJSON | string;

const TYPE: Record<string, { fontSize: number; lineHeight: number; weight: number }> = {
  display: { fontSize: 32, lineHeight: 38, weight: 700 },
  title1: { fontSize: 26, lineHeight: 32, weight: 700 },
  title2: { fontSize: 21, lineHeight: 27, weight: 700 },
  name: { fontSize: 17, lineHeight: 22, weight: 700 },
  title3: { fontSize: 18, lineHeight: 24, weight: 700 },
  headline: { fontSize: 16, lineHeight: 22, weight: 600 },
  body: { fontSize: 16, lineHeight: 24, weight: 400 },
  callout: { fontSize: 16, lineHeight: 22, weight: 400 },
  subhead: { fontSize: 14, lineHeight: 20, weight: 400 },
  footnote: { fontSize: 13, lineHeight: 18, weight: 400 },
  caption: { fontSize: 12, lineHeight: 16, weight: 600 },
  label: { fontSize: 12, lineHeight: 16, weight: 700 },
  mono: { fontSize: 13, lineHeight: 19, weight: 400 },
};

export type Spill = { path: string; text: string; over: number; side: "left" | "right" };

let yogaPromise: Promise<Yoga> | null = null;
export const yoga = () => (yogaPromise ??= loadYoga().then((y) => Object.assign(Object.create(y), YogaEnums) as Yoga));

function flatStyle(style: unknown, pressed = false): Record<string, any> {
  if (typeof style === "function") return flatStyle(style({ pressed }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map((s) => flatStyle(s)));
  return style && typeof style === "object" ? (style as Record<string, any>) : {};
}

function textOf(node: Json | null | undefined): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return (node.children ?? []).map(textOf).join("");
}

function charWidth(fontSize: number, weight: number, letterSpacing = 0) {
  return fontSize * (weight >= 600 ? 0.6 : 0.56) + letterSpacing;
}

/** Width of the text laid out in at most `max` points, wrapping on spaces and breaking long words. */
function measureText(text: string, cw: number, lineHeight: number, max: number, lines: number) {
  const natural = Math.max(...text.split("\n").map((l) => l.length)) * cw;
  if (!Number.isFinite(max) || natural <= max) {
    return { width: natural, height: lineHeight * Math.max(1, text.split("\n").length) };
  }
  if (lines === 1) return { width: max, height: lineHeight };
  const perLine = Math.max(1, Math.floor(max / cw));
  let count = 0;
  for (const para of text.split("\n")) {
    let used = 0;
    count += 1;
    for (const word of para.split(" ")) {
      let len = word.length;
      const need = used === 0 ? len : used + 1 + len;
      if (need <= perLine) {
        used = need;
        continue;
      }
      if (used > 0) count += 1;
      while (len > perLine) {
        len -= perLine;
        count += 1;
      }
      used = len;
    }
  }
  if (lines > 0) count = Math.min(count, lines);
  return { width: max, height: count * lineHeight };
}

function num(v: unknown): number | `${number}%` | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?%$/.test(v)) return v as `${number}%`;
  return undefined;
}

function applyStyle(Y: Yoga, n: YNode, s: Record<string, any>) {
  const { Edge, FlexDirection, Wrap, Justify, Align, PositionType, Gutter, Display, Overflow } = Y as any;
  const align = (v: string) =>
    ({ "flex-start": Align.FlexStart, "flex-end": Align.FlexEnd, center: Align.Center, stretch: Align.Stretch, baseline: Align.Baseline, "space-between": Align.SpaceBetween, "space-around": Align.SpaceAround, auto: Align.Auto })[v];
  if (s.display === "none") n.setDisplay(Display.None);
  if (s.flexDirection) n.setFlexDirection({ row: FlexDirection.Row, column: FlexDirection.Column, "row-reverse": FlexDirection.RowReverse, "column-reverse": FlexDirection.ColumnReverse }[s.flexDirection as string]);
  if (s.flexWrap) n.setFlexWrap(s.flexWrap === "wrap" ? Wrap.Wrap : Wrap.NoWrap);
  if (s.justifyContent) n.setJustifyContent({ "flex-start": Justify.FlexStart, "flex-end": Justify.FlexEnd, center: Justify.Center, "space-between": Justify.SpaceBetween, "space-around": Justify.SpaceAround, "space-evenly": Justify.SpaceEvenly }[s.justifyContent as string]);
  if (s.alignItems && align(s.alignItems) !== undefined) n.setAlignItems(align(s.alignItems));
  if (s.alignSelf && align(s.alignSelf) !== undefined) n.setAlignSelf(align(s.alignSelf));
  if (s.alignContent && align(s.alignContent) !== undefined) n.setAlignContent(align(s.alignContent));
  if (typeof s.flex === "number") {
    if (s.flex > 0) {
      n.setFlexGrow(s.flex);
      n.setFlexShrink(1);
      n.setFlexBasis(0);
    } else if (s.flex < 0) n.setFlexShrink(1);
  }
  if (typeof s.flexGrow === "number") n.setFlexGrow(s.flexGrow);
  if (typeof s.flexShrink === "number") n.setFlexShrink(s.flexShrink);
  if (s.flexBasis !== undefined && num(s.flexBasis) !== undefined) n.setFlexBasis(num(s.flexBasis) as any);
  for (const k of ["width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight"] as const) {
    const v = num(s[k]);
    if (v === undefined) continue;
    const setter = `set${k[0].toUpperCase()}${k.slice(1)}` as const;
    (n as any)[setter](v);
  }
  if (typeof s.aspectRatio === "number") n.setAspectRatio(s.aspectRatio);
  if (s.position === "absolute") n.setPositionType(PositionType.Absolute);
  const edges: Array<[string, number]> = [
    ["Left", Edge.Left], ["Right", Edge.Right], ["Top", Edge.Top], ["Bottom", Edge.Bottom],
    ["Horizontal", Edge.Horizontal], ["Vertical", Edge.Vertical], ["", Edge.All], ["Start", Edge.Start], ["End", Edge.End],
  ];
  for (const [suffix, edge] of edges) {
    const p = num(s[`padding${suffix}`]);
    if (p !== undefined) n.setPadding(edge, p as any);
    const m = num(s[`margin${suffix}`]);
    if (m !== undefined) n.setMargin(edge, m as any);
    else if (s[`margin${suffix}`] === "auto") n.setMarginAuto(edge);
    const b = s[`border${suffix}Width`];
    if (typeof b === "number") n.setBorder(edge, b);
  }
  for (const [k, edge] of [["left", Edge.Left], ["right", Edge.Right], ["top", Edge.Top], ["bottom", Edge.Bottom]] as const) {
    const v = num(s[k]);
    if (v !== undefined) n.setPosition(edge, v as any);
  }
  if (num(s.inset) !== undefined) n.setPosition(Edge.All, num(s.inset) as any);
  if (typeof s.gap === "number") n.setGap(Gutter.All, s.gap);
  if (typeof s.rowGap === "number") n.setGap(Gutter.Row, s.rowGap);
  if (typeof s.columnGap === "number") n.setGap(Gutter.Column, s.columnGap);
  if (s.overflow === "hidden") n.setOverflow(Overflow.Hidden);
  if (s.overflow === "scroll") n.setOverflow(Overflow.Scroll);
}

type Info = { node: YNode; label: string; skip: boolean; children: Info[] };

/** Visual size a stubbed component draws at, from the real component's source. */
function hostBox(Y: Yoga, el: ReactTestRendererJSON, n: YNode, rowHeight: (size: string) => number): boolean {
  const p = el.props as Record<string, any>;
  if (typeof p.size === "number" && /^[A-Z]/.test(el.type) && !["T", "Button", "Badge", "BotAvatar"].includes(el.type)) {
    // lucide icon stub
    n.setWidth(p.size);
    n.setHeight(p.size);
    return true;
  }
  if (el.type === "BotAvatar") {
    const px = p.size === "lg" ? 56 : p.size === "sm" ? 28 : 40;
    n.setWidth(typeof p.size === "number" ? p.size : px);
    n.setHeight(typeof p.size === "number" ? p.size : px);
    return true;
  }
  if (el.type === "Svg" || el.type === "Switch") {
    n.setWidth(num(p.width) ?? (el.type === "Switch" ? 51 : 24) as any);
    n.setHeight(num(p.height) ?? (el.type === "Switch" ? 31 : 24) as any);
    return true;
  }
  if (el.type === "Badge" || el.type === "Button") {
    const isButton = el.type === "Button";
    const t = isButton ? (p.size === "sm" ? TYPE.subhead : TYPE.headline) : TYPE.caption;
    const label = String(isButton ? p.title ?? "" : p.label ?? "");
    const padX = isButton ? (p.size === "sm" ? 14 : 20) : 8;
    const icon = p.icon ? (isButton ? (p.size === "sm" ? 16 : 19) + 8 : 16) : 0;
    n.setPadding((Y as any).Edge.Horizontal, padX);
    n.setMinHeight(isButton ? rowHeight(p.size ?? "md") : 22);
    n.setAlignSelf(p.wide ? (Y as any).Align.Stretch : (Y as any).Align.FlexStart);
    // Badge and Button cap themselves at their parent's width and shrink (Bits.tsx, Button.tsx).
    n.setMaxWidth("100%");
    n.setFlexShrink(1);
    applyStyle(Y, n, flatStyle(p.style));
    const cw = charWidth(t.fontSize, 600);
    n.setMeasureFunc((width: number, mode: number) => {
      const max = mode === (Y as any).MeasureMode.Undefined ? Infinity : width - 2 * padX;
      const m = measureText(label, cw, t.lineHeight, Math.max(0, max - icon), isButton ? 0 : 1);
      return { width: m.width + icon + 2 * padX, height: m.height };
    });
    n.setPadding((Y as any).Edge.Horizontal, 0);
    return true;
  }
  return false;
}

let config: ReturnType<Yoga["Config"]["create"]> | null = null;

function build(Y: Yoga, el: Json, path: string, rowHeight: (size: string) => number, measureScroll = false): Info | null {
  if (typeof el === "string") return null;
  if (!config) {
    config = Y.Config.create();
    // A 3x phone screen, like an iPhone.
    config.setPointScaleFactor(3);
  }
  const n = Y.Node.create(config);
  const depth = path.split('>').length;
  const label = `${depth}:${el.type}`;
  const p = el.props as Record<string, any>;
  if (el.type === "T") {
    const v = TYPE[p.variant ?? "body"] ?? TYPE.body;
    const s = flatStyle(p.style);
    applyStyle(Y, n, s);
    const fontSize = typeof s.fontSize === "number" ? s.fontSize : v.fontSize;
    const lineHeight = typeof s.lineHeight === "number" ? s.lineHeight : Math.round(fontSize * (v.lineHeight / v.fontSize));
    const w = Number(s.fontWeight ?? p.weight ?? v.weight) || 400;
    const text = textOf(el);
    const cw = charWidth(fontSize, w, typeof s.letterSpacing === "number" ? s.letterSpacing : 0);
    const lines = typeof p.numberOfLines === "number" ? p.numberOfLines : 0;
    n.setMeasureFunc((width: number, mode: number) =>
      measureText(text, cw, lineHeight, mode === (Y as any).MeasureMode.Undefined ? Infinity : width, lines),
    );
    return { node: n, label: `${label}("${text.slice(0, 40)}")`, skip: false, children: [] };
  }
  if (el.type === "TextInput") {
    applyStyle(Y, n, { minHeight: 40, ...flatStyle(p.style) });
    return { node: n, label, skip: false, children: [] };
  }
  if (el.type === "Image") {
    applyStyle(Y, n, flatStyle(p.style));
    return { node: n, label, skip: false, children: [] };
  }
  const leaf = hostBox(Y, el, n, rowHeight);
  if (leaf) return { node: n, label: `${label}("${String(p.title ?? p.label ?? p.name ?? "").slice(0, 40)}")`, skip: false, children: [] };
  const s = flatStyle(p.style);
  applyStyle(Y, n, s);
  const horizontalScroll = el.type === "ScrollView" && p.horizontal;
  let parent = n;
  if (el.type === "ScrollView") {
    // The scroll view is its own box; its content container can be any size along the scroll axis.
    const content = Y.Node.create(config!);
    applyStyle(Y, content, flatStyle(p.contentContainerStyle));
    if (horizontalScroll) content.setFlexDirection((Y as any).FlexDirection.Row);
    if (measureScroll) n.setOverflow(YogaEnums.Overflow.Scroll);
    else content.setPositionType((Y as any).PositionType.Absolute);
    if (!horizontalScroll) {
      content.setPosition((Y as any).Edge.Left, 0);
      content.setPosition((Y as any).Edge.Right, 0);
    }
    n.insertChild(content, 0);
    parent = content;
  }
  const info: Info = { node: n, label, skip: false, children: [] };
  let i = 0;
  for (const child of el.children ?? []) {
    const c = build(Y, child, path + ">" + el.type, rowHeight, measureScroll);
    if (!c) continue;
    if (horizontalScroll) c.skip = true;
    parent.insertChild(c.node, i++);
    info.children.push(c);
  }
  if (el.type === "ScrollView") {
    if (horizontalScroll) {
      // Height follows the content; give it the row's height after a first pass.
      info.children.forEach((c) => (c.skip = true));
    }
  }
  return info;
}

/** Keep scroll content in flow so its intrinsic height competes with the footer. */
export async function layoutBoxes(tree: ReactTestRendererJSON, width: number, height: number) {
  const Y = await yoga();
  const root = build(Y, tree, "", () => 46, true)!;
  const boxes: { label: string; x: number; y: number; width: number; height: number; contentHeight?: number }[] = [];
  function visit(info: Info, left: number, top: number) {
    const rect = info.node.getComputedLayout();
    const x = left + rect.left, y = top + rect.top;
    const content = info.label.endsWith(":ScrollView") ? info.node.getChild(0).getComputedLayout() : undefined;
    boxes.push({ label: info.label, x, y, width: rect.width, height: rect.height, contentHeight: content?.height });
    for (const child of info.children) visit(child, x + (content?.left ?? 0), y + (content?.top ?? 0));
  }
  root.node.calculateLayout(width, height);
  visit(root, 0, 0);
  root.node.freeRecursive();
  return boxes;
}

function firstText(info: Info): string {
  const m = info.label.match(/\("([^"]*)"\)$/);
  if (m && m[1]) return "";
  for (const c of info.children) {
    const t = c.label.match(/\("([^"]*)"\)$/);
    if (t && t[1]) return `{${t[1].slice(0, 24)}}`;
    const deeper = firstText(c);
    if (deeper) return deeper;
  }
  return "";
}

function collect(Y: Yoga, info: Info, absLeft: number, parentLeft: number, parentRight: number, out: Spill[]) {
  const l = info.node.getComputedLayout();
  const left = absLeft + l.left;
  const right = left + l.width;
  const absolute = info.node.getPositionType() === (Y as any).PositionType.Absolute;
  if (!info.skip && !absolute) {
    const where = `${info.label} [w=${Math.round(l.width)} in parent w=${Math.round(parentRight - parentLeft)}] ${firstText(info)}`;
    if (right > parentRight + 1.5) out.push({ path: where, text: info.label, over: Math.round(right - parentRight), side: "right" });
    if (left < parentLeft - 1.5) out.push({ path: where, text: info.label, over: Math.round(parentLeft - left), side: "left" });
  }
  for (const c of info.children) {
    if (info.skip) c.skip = true;
    const isScroll = info.label.endsWith(">ScrollView");
    const base = isScroll ? left + info.node.getChild(0).getComputedLayout().left : left;
    collect(Y, c, base, left, right, out);
  }
}

/** Lay out the tree at `width` points and return every box that crosses its parent's left or right edge. */
export async function findSpills(tree: Json | Json[] | null, width: number): Promise<Spill[]> {
  const Y = await yoga();
  build(Y, { type: "View", props: {}, children: null } as never, "", () => 0);
  const root = Y.Node.create(config!);
  root.setWidth(width);
  const rowHeight = (size: string) => ({ lg: 54, md: 46, sm: 36 })[size] ?? 46;
  const infos: Info[] = [];
  let i = 0;
  for (const t of Array.isArray(tree) ? tree : tree ? [tree] : []) {
    const info = build(Y, t, "", rowHeight);
    if (!info) continue;
    root.insertChild(info.node, i++);
    infos.push(info);
  }
  root.calculateLayout(width, undefined);
  const out: Spill[] = [];
  for (const info of infos) collect(Y, info, 0, 0, width, out);
  root.freeRecursive();
  return out;
}

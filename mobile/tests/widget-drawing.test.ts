// The phone hands native widgets only a drawing it can read, and keeps the legacy fields beside it.
import assert from "node:assert/strict";
import test from "node:test";
import { DOMParser } from "@xmldom/xmldom";
import { nativeWidget } from "../src/state/widgetData";
import { widgetFace } from "../../desktop/src/shared/widgetFace";
import type { HomeWidget } from "../../desktop/src/shared/homeWidgets";

const NOW = 1_800_000_000_000;
const text = { type: "text", x: 14, y: 14, w: 120, h: 30, text: "Tea & <b>cake</b> ]]>", fontSize: 20, weight: 700, design: "serif", align: "center", fill: "#17191d" } as const;
const face = (width: number, height: number) => ({ width, height, background: { colors: ["#ffffff", "#eeeeee"], angle: 90 }, layers: [text] });
const widget = {
  id: "w", chatId: "c", title: "Tea", size: "small", style: "ink", kind: "list", revision: 2, updatedAt: NOW, everyMinutes: 0,
  showNotes: false, showJoin: false, items: [{ label: "Tea & cake" }],
  drawing: { version: 1, faces: { small: face(160, 160), medium: face(340, 160), large: face(340, 340) } },
} as unknown as HomeWidget;

test("a readable drawing reaches the native snapshot with its legacy fallback", () => {
  const native = nativeWidget(widget);
  assert.deepEqual(Object.keys(native.drawing!.faces), ["small", "medium", "large"]);
  assert.deepEqual(native.items, widget.items);
  assert.equal(nativeWidget(widget), native, "composed once per source object");
});

test("a newer or malformed drawing is dropped so the native widget draws the list", () => {
  const newer = nativeWidget({ ...widget, drawing: { ...widget.drawing!, version: 2 as 1 } });
  assert.equal(newer.drawing, undefined);
  assert.equal(newer.items[0].label, "Tea & cake");
  const broken = nativeWidget({ ...widget, drawing: { version: 1, faces: { small: { ...face(160, 160), background: "url(x)" } } } as unknown as HomeWidget["drawing"] });
  assert.equal(broken.drawing, undefined);
});

test("SvgXml receives well-formed XML whose text is literal", () => {
  for (const platform of ["ios", "android"] as const) {
    const { svg, drawn } = widgetFace(widget, { ...widget }, true, NOW, { idPrefix: "p1", platform });
    assert.equal(drawn, true);
    const errors: string[] = [];
    const doc = new DOMParser({ onError: (_level: string, message: string) => { errors.push(message); } }).parseFromString(svg, "image/svg+xml");
    assert.deepEqual(errors, []);
    assert.equal(doc.getElementsByTagName("text").item(0)!.textContent, "Tea & <b>cake</b> ]]>");
    assert.equal(doc.getElementsByTagName("b").length, 0);
    assert.match(svg, /font-family="Lora,/);
    assert.match(svg, /id="p1g0"/);
  }
});

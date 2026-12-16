import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import * as picker from "../../desktop/src/shared/widgetIconPicker";
import * as catalog from "../../desktop/src/shared/widgetIconCatalog";

test("the real lazy catalog loads from the phone's own packages", async () => {
  const loaded = await new Promise<picker.IconCatalog>((ready, failed) => picker.loadIconCatalog(ready, message => failed(new Error(message))));
  const paths = loaded.iconPaths("book-open", "duotone");
  assert.ok(paths.length > 1);
  assert.ok(paths.every(path => path.d.startsWith("M")));
  assert.ok(paths.some(path => path.opacity === 0.2));
});

test("the phone picker stages an icon and cancels removal without committing paths or resuming chat", async () => {
  const capabilities = ["home-widgets-v1", "widget-icons-v1"];
  const host = { pairing: { serverId: "local", name: "Mac" }, synced: true, link: "online", unified: false, fromDevice: {}, parts: { meta: { capabilities } } };
  const changes: unknown[][] = [];
  const widget = { id: "reading", chatId: "main", title: "Reading", size: "medium", revision: 1, updatedAt: Date.now(),
    style: "lilac", kind: "metric", showNotes: false, showJoin: false, everyMinutes: 0, items: [{ label: "Books", value: 18 }],
    icon: { name: "book", position: "right", weight: "duotone" }, iconPaths: catalog.iconPaths("book", "duotone") };
  let confirm: (() => void) | undefined;
  const imports = {
    "@/ui": { T: "T", Button: "Button", Row: "Row", Chip: "Chip", Tap: "Tap", Field: "Field", Segmented: "Segmented", LoadingGrid: "LoadingGrid",
      radius: {}, space: { lg: 16, md: 12, sm: 8, xs: 4 }, useTheme: () => ({ colors: {} }) },
    "react-native": { Platform: { OS: "ios" }, ScrollView: "ScrollView", View: "View", Modal: "Modal", KeyboardAvoidingView: "KAV",
      Keyboard: { dismiss() {} }, useWindowDimensions: () => ({ height: 850 }), StyleSheet: { create: (s: object) => s },
      FlatList: ({ data, renderItem }) => el("Grid", {}, ...data.slice(0, 20).map(item => renderItem({ item }))),
      Alert: { alert: (_title, _text, actions) => { confirm = actions[1].onPress; } } },
    "react-native-svg": { __esModule: true, default: "Svg", SvgXml: "SvgXml", Path: "Path" },
    "react-native-safe-area-context": { SafeAreaView: "Safe" }, "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": { Ban: "Ban", Check: "Check", ChevronDown: "Chevron", Search: "Search" },
    "@/state/hooks": { useHostMember: () => false, useHostCapability: (key: string) => capabilities.includes(key) },
    "@/state/store": { useApp: Object.assign((select: (s: typeof host) => unknown) => select(host), { getState: () => host }) },
    "@/state/link": { api: { "chat.saveWidget": async (...args: unknown[]) => { changes.push(args); return { id: widget.id, title: widget.title }; } },
      attempt: (p: Promise<unknown>) => p, hostView: () => host },
    "@/state/widgets": {}, "./A2uiSurface": { A2uiSurface: "Status" },
    "../../../../desktop/src/shared/widgetIconPicker": { ...picker, loadIconCatalog: ready => { ready(catalog); } },
  };
  const icons = phoneModule("../src/features/chat/WidgetIconPicker", imports);
  const { WidgetPreview } = phoneModule("../src/features/chat/WidgetPreview", { ...imports, "./WidgetIconPicker": icons });
  const screen = await mount(el(WidgetPreview, { chatId: widget.chatId, cardId: widget.id, widget, rich: true }));
  const press = (title: string) => act(async () => screen.root.root.findByProps({ title }).props.onPress());
  try {
    const comparison = screen.root.root.findByProps({ accessibilityLabel: "Compare widget sizes" });
    assert.equal(comparison.props.horizontal, true);
    const faces = comparison.findAllByType("SvgXml");
    assert.equal(faces.length, 3);
    assert.deepEqual(faces.map(f => f.props.xml.match(/viewBox="([^"]+)"/)[1]), ["0 0 170 170", "0 0 360 170", "0 0 360 360"]);
    const devices = screen.root.root.findByType("Segmented");
    await act(async () => devices.props.onChange("tablet"));
    assert.deepEqual(screen.root.root.findAllByType("SvgXml").map(f => f.props.xml.match(/viewBox="([^"]+)"/)[1]), ["0 0 740 360", "0 0 360 740"]);
    await act(async () => devices.props.onChange("phone"));
    assert.equal(changes.length, 0);
    await press("Edit");
    await press("Icon");
    await act(async () => screen.root.root.findByProps({ placeholder: "Search Phosphor icons" }).props.onChangeText("book-open"));
    await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Book open" }).props.onPress());
    await act(async () => screen.root.root.find(node => node.type === "Menu" && node.props.title === "Icon weight").props.onPressAction({ nativeEvent: { event: "bold" } }));
    await press("Done");
    assert.equal(screen.root.root.findByProps({ title: "Icon" }).props.subtitle, "Book open");
    await press("Icon");
    await press("No icon");
    await press("Done");
    assert.ok(confirm);
    await press("Cancel");
    assert.equal(changes.length, 0);
    await press("Save");
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0], ["main", "reading", { title: "Reading", size: "medium", revision: 1,
      style: "lilac", showNotes: false, showJoin: false, everyMinutes: 0, icon: { name: "book-open", weight: "bold", position: "right" } }]);
    capabilities.pop();
    await act(async () => screen.root.update(el(WidgetPreview, { widget, chatId: "main", cardId: "reading", rich: true })));
    await press("Edit");
    assert.equal(screen.root.root.findByProps({ title: "Icon" }).props.disabled, true);
    await press("Save");
    assert.equal(changes.length, 2);
    assert.equal(Object.hasOwn(changes[1][2], "icon"), false);
    capabilities.push('widget-layouts-v2');
    const face = (width: number, height: number, text: string) => ({ width, height, background: '#ffffff', layers: [
      { type: 'text', text, x: 14, y: 14, w: 120, h: 25, fontSize: 18, weight: 700, design: 'default', align: 'leading', fill: '#182022' },
    ] });
    const custom = { ...widget, kind: 'list', revision: 2, icon: undefined, iconPaths: undefined, drawing: { version: 1, faces: {
      small: face(160, 160, '4 left'), medium: face(340, 160, 'Shelf 4'), large: face(340, 340, 'Reserved 4'),
      extraLarge: face(700, 340, 'Wide 4'), tall: face(340, 700, 'Tall 4'),
    } } };
    await act(async () => screen.root.update(el(WidgetPreview, { widget: custom, chatId: 'main', cardId: 'reading', rich: true })));
    assert.match(screen.root.root.findAllByType('SvgXml')[1].props.xml, /Shelf 4/);
    await act(async () => screen.root.root.findByType('Segmented').props.onChange('tablet'));
    assert.match(screen.root.root.findAllByType('SvgXml')[1].props.xml, /Tall 4/);
    await press('Edit');
    assert.equal(screen.root.root.findAllByProps({ title: 'Icon' }).length, 0);
    await press('Save');
    assert.deepEqual(changes[2], ['main', 'reading', { title: 'Reading', size: 'medium', revision: 2,
      style: 'lilac', showNotes: false, showJoin: false, everyMinutes: 0 }]);
  } finally {
    await screen.unmount();
  }
});

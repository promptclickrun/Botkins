import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { decisionKit, requestPanel } from "./decision-kit";
import { layoutBoxes } from "./yoga-layout";
import { EventEmitter } from "node:events";
import { Interactions } from "../../desktop/desktop/interactions.mjs";
import { askPersonTool } from "../../desktop/desktop/ask.mjs";

function requestViews(respond: (...args: unknown[]) => Promise<unknown>) {
  const native = { View: "View", Text: "Text", ScrollView: "ScrollView", Pressable: "Pressable", TextInput: "TextInput", AccessibilityInfo: { announceForAccessibility() {} },
    StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ fontScale: 1 }) };
  const ui = { ...decisionKit(), FullTextScale: createContext(false), FrostLayer: "FrostLayer", Button: "Button", T: "T", Badge: "Badge", Tap: "Tap", space: { xs: 4, sm: 8, md: 12, lg: 16 },
    radius: { md: 14 }, haptic: { success() {}, select() {} }, useTheme: () => ({ colors: {}, type: { mono: {}, callout: { lineHeight: 22 }, headline: { fontSize: 16 } }, control: { row: 44, field: 46 } }) };
  const icons = new Proxy({}, { get: (_, key) => String(key) });
  const parts = phoneModule("../src/features/chat/request/parts", {
    "react-native": native, "@/ui": ui, "lucide-react-native": icons,
    "react-native-reanimated": { createAnimatedComponent: (component: string) => component },
    "react-native-svg": { Circle: "Circle" }, "expo-web-browser": {}, "@/features/credentials/CredentialPicker": {},
  });
  const { RequestPanel } = requestPanel({
    "expo-crypto": { randomUUID: () => crypto.randomUUID() },
    "react-native": native, "@/ui": ui, "lucide-react-native": icons, "./request/parts": parts, "./request/SecureInput": {},
    "@/ui/shownText": { shownText: String }, "./request/focus": { useRequestFocus: () => 0 },
    "@/state/store": { useApp: (select: (s: object) => unknown) => select({}) },
    "@/state/link": { api: { respond }, attempt: (p: Promise<boolean>) => p },
  });
  const { RequestOverlay } = phoneModule("../src/features/chat/RequestOverlay", {
    "react-native": native, "@/ui": ui, "./RequestPanel": { RequestPanel },
  });
  return { RequestPanel, RequestOverlay };
}

test("a destination credential decision offers one use only and denies exactly once", async t => {
  const chat = { id: "dispatch", botId: "bot", hostDispatch: true, messages: [] as { receipt?: boolean }[] };
  const task = { run: { id: "turn" } };
  const host = new Interactions({ events: new EventEmitter(), active: new Map([[chat.id, task]]), notify() {}, save() {}, state: { chats: [chat], settings: {} } });
  t.after(() => host.cancel(chat.id));
  const replies: unknown[] = [];
  const { RequestOverlay } = requestViews(async (id, answer) => { replies.push(answer); return host.respond(id, answer); });
  let continued = 0;
  const pending = host.request(chat, task, { kind: "permission", title: "Use saved entry?", credentialGrant: true,
    credentialName: "Sample", destination: "example.test", operation: "Use once", ownerOnly: true, remember: false })
    .then((answer: { action: string }) => { continued++; return answer; });
  const [request] = host.snapshot();
  const screen = await mount(el(RequestOverlay, { request, folded: false, count: 1, onFold() {}, topInset: 24, fallbackHeight: 640 }));
  t.after(screen.unmount);
  await act(async () => {
    const body = screen.root.root.findAllByType("ScrollView" as never)[0].props;
    body.onLayout({ nativeEvent: { layout: { height: 400 } } });
    body.onContentSizeChange(320, 150);
  });
  const buttons = screen.root.root.findAllByType("Button" as never).map(node => node.props);
  assert.doesNotMatch(buttons.map(b => b.title).join(" "), /always|today|remember/i);
  assert.ok(buttons.some(b => b.title === "Allow this time"));
  await act(async () => buttons.find(b => b.title === "Deny").onPress());
  assert.equal((await pending).action, "deny");
  assert.deepEqual(replies, [{ action: "deny" }]);
  assert.equal(chat.messages.filter(m => m.receipt).length, 1);
  assert.equal(continued, 1);
  assert.equal(host.snapshot().length, 0);
});

test("ordinary answers follow a live request from chat to Questions across a real unmount", async t => {
  const replies: unknown[] = [];
  const { RequestOverlay } = requestViews(async (_,answer) => { replies.push(answer); });
  const steps = ['design','opening'].map(id=>({id,prompt:id,options:[{label:'Both'},{label:'Neither'}],allowCustom:true}));
  const base = {id:'live',hostId:'first',chatId:'c',time:42,kind:'question',title:'Card preferences',questions:steps};
  const draw = (request=base) => el(RequestOverlay,{request,folded:false,count:1,onFold(){},topInset:24,fallbackHeight:640});
  const screen=await mount(draw());t.after(screen.unmount);
  const nodes=(type:string)=>screen.root.root.findAllByType(type as never);
  const radios=()=>nodes('Pressable').filter(p=>p.props.accessibilityRole==='radio');
  const send=()=>nodes('Button').find(n=>n.props.title.startsWith('Send'))!.props;
  await act(async()=>radios()[0].props.onPress());
  await act(async()=>nodes('TextInput')[1].props.onChangeText('Only on request'));
  const reopen=async(request=base)=>{
    await act(async()=>screen.root.update(el('View')));
    await act(async()=>screen.root.update(draw(structuredClone(request))));
  };
  await reopen({...base,hostId:'second'});assert.ok(send().disabled);
  await reopen({...base,time:43});assert.ok(send().disabled);
  await reopen();assert.equal(radios()[0].props.accessibilityState.checked,true);
  assert.equal(nodes('TextInput')[1].props.defaultValue,'Only on request');
  assert.equal(send().disabled,false);
  const scrim=nodes('Pressable').find(p=>!p.props.accessibilityRole)!;
  assert.equal(scrim.props.focusable,false);assert.equal(scrim.props.accessible,false);
  await act(async()=>send().onPress());
  assert.deepEqual(replies,[{action:'answer',answers:{design:'Both',opening:'Only on request'}}]);
  await reopen();assert.ok(send().disabled);
});

test("Inbox script renders intact and every affirmative route waits for the bottom of this revision", async t => {
  const calls: unknown[] = [];
  const { RequestPanel } = requestViews(async (...args) => { calls.push(args); });
  const render = (detail: string) => el(RequestPanel, { request: { kind: "permission", id: "r", title: "Run script", review: true, dispatch: true, detail }, maxHeight: 640 });
  const script = "a".repeat(219) + "🌊" + "line\n".repeat(93);
  const screen = await mount(render(script));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const open = () => act(async () => tree.findByType("Tap" as never).props.onPress());
  const buttons = () => tree.findAllByType("Button" as never).map(node => node.props.title);
  assert.deepEqual(buttons(), []);
  await open();
  assert.equal(tree.findByType("Text" as never).props.children, script);
  const body = tree.findAllByType("ScrollView" as never).find(node => node.props.onContentSizeChange)!;
  await act(async () => {
    body.props.onLayout({ nativeEvent: { layout: { height: 200 } } });
    body.props.onContentSizeChange(280, 1200);
    body.props.onScroll({ nativeEvent: { contentOffset: { y: 997 } } });
  });
  assert.deepEqual(buttons(), ["Deny"]);
  await act(async () => body.props.onScroll({ nativeEvent: { contentOffset: { y: 1000 } } }));
  assert.ok(buttons().includes("Allow for today"));
  await act(async () => screen.root.update(render(script + "changed")));
  await open();
  assert.deepEqual(buttons(), ["Deny"]);
  assert.deepEqual(calls, []);
});

test("live approval then one ask_person keeps Send inside the sheet and resumes once", async t => {
  const chat = { id: "chat", botId: "bot", messages: [] };
  const task = { run: { id: "turn" } };
  const ws = { events: new EventEmitter(), active: new Map([[chat.id, task]]), notify() {}, save() {}, state: { chats: [chat], settings: {} } };
  const host = new Interactions(ws);
  t.after(() => host.cancel(chat.id));
  const calls: unknown[] = [];
  const { RequestOverlay } = requestViews(async (id, answer) => {
    calls.push(answer);
    return host.respond(id, answer);
  });
  const draw = (folded = false) => {
    const [request] = host.snapshot();
    return el(RequestOverlay, { key: request.id, request, count: 1, folded, fallbackHeight: 610, topInset: 44, onFold() {} });
  };
  const approval = host.permission(chat, task, { title: "Check cards?", kind: "tool" });
  const screen = await mount(draw());
  t.after(screen.unmount);
  const nodes = (type: string) => screen.root.root.findAllByType(type as never);
  const button = (pattern: RegExp) => nodes("Button").find(b => pattern.test(b.props.title))!.props;
  const layout = (height: number) => ({ nativeEvent: { layout: { height } } });
  await act(async () => {
    const body = nodes("ScrollView")[0].props;
    body.onLayout(layout(400));
    body.onContentSizeChange(320, 150);
  });
  await act(async () => button(/^(Allow|Approve)/).onPress());
  assert.equal((await approval).allow, true);
  const [ask] = askPersonTool(ws, {}, chat, task.run, task, request => host.question(chat, task, request));
  const options = ["Both cards", "Approval only", "Question only", "Neither"].map(label => ({ label }));
  let continued = 0;
  const questions = [
    { id: "design", prompt: "Which cards should use this design?", options },
    { id: "opening", prompt: "Which cards should open automatically?", options },
  ];
  const pending = ask.handler({ question: "Card preferences", questions }).then(result => { continued++; return JSON.parse(result).answers; });
  await act(async () => screen.root.update(draw()));
  const choices = () => nodes("Pressable").filter(n => n.props.accessibilityRole === "radio");
  assert.equal(choices().length, 8);
  await act(async () => choices()[0].props.onPress());
  assert.ok(button(/^Send/).disabled);
  await act(async () => choices()[6].props.onPress());
  await act(async () => screen.root.update(draw(true)));
  await act(async () => screen.root.update(draw()));
  assert.deepEqual(choices().filter(n => n.props.accessibilityState.checked).map(n => n.props.accessibilityLabel), ["Both cards", "Question only"]);
  async function checkSend(width: number, height: number, scrolls = true) {
    await act(async () => {
      screen.root.root.findByProps({ accessibilityViewIsModal: true }).props.onLayout(layout(height));
      nodes("View").find(n => n.props.onLayout && n.props.style?.flexDirection)?.props.onLayout({ nativeEvent: { layout: { width: width - 32 } } });
    });
    const boxes = await layoutBoxes(screen.root.toJSON(), width, height);
    const [body, footer] = boxes.filter(b => b.label.endsWith(":ScrollView"));
    const send = boxes.find(b => b.label.includes('Button("Send'))!;
    assert.ok(send.y >= 44 && send.y + send.height <= height && send.height >= 44, `Send at ${send.y} + ${send.height} outside ${height}`);
    assert.ok(send.x >= 0 && send.width >= 44 && send.x + send.width <= width);
    assert.ok(body.height > 0 && body.y + body.height <= footer.y + 1);
    assert.equal(body.contentHeight! > body.height + 1, scrolls);
    assert.ok(send.y >= footer.y && send.y + send.height <= footer.y + footer.height + 1);
    assert.equal(button(/^Send/).disabled, false);
  }
  await checkSend(430, 898);
  await checkSend(390, 610);
  await checkSend(320, 360);
  assert.equal(calls.length, 1);
  assert.equal(continued, 0);
  await act(async () => { button(/^Send/).onPress(); button(/^Send/).onPress(); });
  const answers = { design: "Both cards", opening: "Question only" };
  assert.deepEqual(calls.slice(1), [{ action: "answer", answers }]);
  assert.deepEqual(await pending, answers);
  assert.equal(continued, 1);
  assert.deepEqual(host.snapshot(), []);

  const short = ask.handler({ question: "Check?", options: [{ label: "Yes" }, { label: "No" }], allowCustom: false });
  await act(async () => screen.root.update(draw()));
  await act(async () => choices()[0].props.onPress());
  await checkSend(390, 610, false);
  await act(async () => button(/^Send/).onPress());
  assert.equal(await short, "Yes");

  const rich = { question: "Card preferences", topic: "Cards", summary: "Choose the design and opening behavior.", questions };
  const custom = ask.handler(rich);
  await act(async () => screen.root.update(draw()));
  await act(async () => choices()[1].props.onPress());
  await act(async () => nodes("TextInput")[1].props.onChangeText("Only on request"));
  await checkSend(320, 360);
  await act(async () => button(/^Send/).onPress());
  assert.deepEqual(JSON.parse(await custom).answers, { design: "Approval only", opening: "Only on request" });

  const grouped = host.stage(chat, task, [{ kind: "question", request: rich }, { kind: "question", request: { question: "Why?" } }]);
  await act(async () => screen.root.update(draw()));
  for (const i of [0, 6]) {
    await act(async () => choices()[i].props.onPress());
    await act(async () => screen.root.update(draw()));
  }
  assert.ok(button(/^Send/).disabled);
  await act(async () => nodes("TextInput")[2].props.onChangeText("Easier to read"));
  await checkSend(320, 390);
  await act(async () => button(/^Send/).onPress());
  const [first, second] = await grouped;
  assert.deepEqual(first.answers, answers);
  assert.equal(second.answer, "Easier to read");
});

test("Frost affects only the background and a staged choice shares one native review sheet", async () => {
  for (const android of [false, true]) for (const reduced of [false, true]) {
    const { DecisionBackdrop, ReviewSheet, DecisionModal } = decisionKit(reduced, android);
    const screen = await mount(el(DecisionBackdrop, null,
      el(ReviewSheet, { title: "Trip", actions: el("Button", { title: "Send" }) },
        el(DecisionModal, { title: "Seat", close() {} }, el("Field")))));
    const tree = screen.root.root;
    assert.equal(tree.findAllByType("Modal" as never).length, 0);
    const respond = tree.findByProps({ accessibilityLabel: "Respond: Trip" });
    assert.equal(respond.props.style.alignSelf, "flex-end");
    assert.equal(respond.props.style.maxWidth, "100%");
    assert.ok(respond.props.style.minHeight >= 48);
    const pill = respond.findByType("View" as never);
    assert.equal(pill.props.style.backgroundColor, "#336699");
    assert.equal(pill.props.style.minHeight, 34);
    assert.equal(respond.findByType("T" as never).props.color, "#ffffff");
    await act(async () => respond.props.onPress());
    const modal = tree.findByType("Modal" as never);
    const blur = modal.findAllByType("BlurView" as never);
    assert.equal(blur.length, reduced ? 0 : 1);
    if (!reduced) {
      assert.equal(blur[0].props.intensity, 17);
      if (android) assert.ok(blur[0].props.blurTarget);
    }
    const wash = modal.findAllByType("View" as never).find(node => node.props.style?.[1]?.backgroundColor === "#012345")!;
    assert.equal(wash.props.style[1].opacity, reduced ? 1 : 0.52);
    assert.equal(wash.children.length, 0);
    const [body, footer] = modal.findAllByType("ScrollView" as never);
    assert.ok(body.findByType("Field" as never));
    assert.equal(footer.findByType("Button" as never).props.title, "Send");
    await act(async () => modal.props.onRequestClose());
    assert.equal(tree.findAllByType("BlurView" as never).length, 0);
    await screen.unmount();
  }
});

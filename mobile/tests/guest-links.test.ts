// Channel > Invite > Guest link on the phone, a guest's message in the owner's chat, and the guest page's own reader.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { guestAuthored } from "../link-host/parts.mjs";
import { GUEST_INFO } from "../link-host/guests.mjs";
import { INFO, parseAddress, Refusal } from "../relay/guest/client";
import { type Letter, post } from "../relay/guest/outbox";
import { safeUrl } from "../relay/guest/text";
import { guestLinkDetail, guestMembers, type GuestLink, type GuestPatch } from "../../desktop/src/shared/guests";
import { guestPage } from "../scripts/build-guest-page.mjs";
import { mount, phoneModule } from "./render-phone";

const DAY = 24 * 60 * 60_000;
const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

type Asked = { title: string; message: string; buttons: { text: string; style?: string; onPress?: () => void }[] };
function screen() {
  let links: GuestLink[] = [];
  const state = { ready: true, refuse: "" };
  const calls: unknown[][] = [];
  const copied: string[] = [];
  const asked: Asked[] = [];
  const told = <T,>(name: string, change: (...args: never[]) => T) => async (...args: never[]) => {
    calls.push([name, ...args]);
    if (state.refuse) throw new Error(state.refuse);
    return change(...args);
  };
  const patch = (id: string, more: Partial<GuestLink>) => (links = links.map((l) => (l.id === id ? { ...l, ...more } : l))).find((l) => l.id === id)!;
  const api = {
    guestLinks: async () => ({ links, ready: state.ready }),
    createGuestLink: told("create", (_c: string, input: GuestPatch) => {
      const link: GuestLink = { id: "one", name: input.name!, access: input.access!, state: "on", createdAt: Date.now(), expiresAt: input.expiresAt!, guests: [] };
      links = [link];
      return { link, url: "https://relay.example/g#secret" };
    }),
    updateGuestLink: told("update", (_c: string, id: string, input: GuestPatch) => patch(id, input)),
    turnOffGuestLink: told("off", (_c: string, id: string) => patch(id, { state: "off", offAt: Date.now() })),
    renewGuestLink: told("renew", (_c: string, id: string) => ({ link: patch(id, { state: "on" }), url: "https://relay.example/g#new" })),
    previewGuests: told("preview", () => ({
      channel: { title: "Bike shop", purpose: "Opening day" }, bots: [], files: [], notes: [], wiki: [{ id: "w", title: "Opening plan", summary: "" }],
      messages: [{ id: "m", by: { kind: "guest", name: "Sam" }, text: "I'll bring coffee", at: 1 }],
    })),
  };
  const native = { View: "View", AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, AccessibilityInfo: { announceForAccessibility() {} }, Share: { share: async () => {} },
    Alert: { alert: (title: string, message: string, buttons: Asked["buttons"]) => void asked.push({ title, message, buttons }) } };
  const react = phoneModule("../src/features/face/guests/useGuestLinks.ts", {
    "react-native": native, "@/state/link": { api },
    "expo-router": { useFocusEffect: (effect: () => () => void) => (require("react") as typeof import("react")).useEffect(effect, [effect]) },
  }) as Record<string, unknown>;
  const box = (name: string) => (props: { children?: ReactNode }) => el(name, props);
  const { default: Page } = phoneModule("../src/features/face/guests/GuestLinks.tsx", {
    "react-native": native, "@/state/link": { api }, "./useGuestLinks": react,
    "expo-clipboard": { setStringAsync: async (text: string) => void copied.push(text) },
    "expo-router": { useLocalSearchParams: () => ({ id: "shop", name: "Bike shop" }) },
    "lucide-react-native": new Proxy({}, { get: (_t, name) => String(name) }),
    "@/ui": { Badge: box("Badge"), Button: box("Button"), Chip: box("Chip"), Field: box("Field"), Loading: box("Loading"), T: box("T"), Tap: box("Tap"), radius: {}, space: {}, useTheme: () => ({ colors: {} }) },
    "../FacePage": { FacePage: box("FacePage"), leaveFacePage: () => calls.push(["left"]) },
    "../tokens": { FACE_TOUCH: 44, useFaceType: () => ({ title: {} }) },
  }) as { default: () => ReactNode };
  return { Page, calls, copied, state, asked };
}

test("the phone makes, previews, changes and turns off a guest link", async () => {
  const { Page, calls, copied, state, asked } = screen();
  const { root, unmount } = await mount(el(Page));
  await wait();
  const find = (type: string, key: string, value: string) => root.root.findAll((n) => (n.type as unknown) === type && n.props[key] === value)[0];
  const press = async (title: string) => { const button = find("Button", "title", title); assert.ok(button, title); assert.ok(!button!.props.disabled, title + " is off"); await act(async () => button!.props.onPress()); await wait(); };
  const text = () => JSON.stringify(root.toJSON());
  const title = () => root.root.findAll((n) => (n.type as unknown) === "FacePage")[0]!.props.title;

  assert.equal(title(), "New guest link");
  assert.equal(find("Chip", "label", "7 days")!.props.selected, true);
  await act(async () => root.root.findAll((n) => (n.type as unknown) === "Field")[0]!.props.onChangeText("Maya"));
  await press("Preview what they see");
  assert.match(text(), /I'll bring coffee/);
  assert.equal(root.root.findAll((n) => (n.type as unknown) === "Badge")[0]!.props.label, "Guest");
  await act(async () => root.root.findAll((n) => (n.type as unknown) === "FacePage")[0]!.props.back());

  state.refuse = "Turn one off first.";
  await press("Make link");
  assert.match(text(), /Turn one off first/);
  assert.equal(root.root.findAll((n) => (n.type as unknown) === "Field")[0]!.props.value, "Maya", "what was typed stays");
  state.refuse = "";
  await press("Make link");
  assert.equal(title(), "Your guest link");
  const [, channel, input] = calls.at(-1) as [string, string, Required<GuestPatch>];
  assert.deepEqual([channel, input.name, input.access], ["shop", "Maya", "write"]);
  assert.ok(Math.abs(input.expiresAt - Date.now() - 7 * DAY) < 60_000);
  await press("Copy link");
  assert.deepEqual(copied, ["https://relay.example/g#secret"]);

  await act(async () => root.root.findAll((n) => (n.type as unknown) === "FacePage")[0]!.props.back());
  assert.equal(title(), "Guest links");
  assert.ok(!text().includes("#secret"), "the address is shown once");
  await press("Edit");
  await act(async () => root.root.findAll((n) => (n.type as unknown) === "Tap" && /^Read only/.test(n.props.accessibilityLabel))[0]!.props.onPress());
  await press("Save");
  assert.deepEqual(calls.at(-1), ["update", "shop", "one", { name: "Maya", access: "read" }]);
  // A working link can get a new address, once the owner has read what that ends.
  await press("New link");
  assert.equal(title(), "Make a new address?");
  assert.match(text(), /The old address stops working at once/);
  assert.equal(calls.at(-1)![0], "update", "nothing changed yet");
  await press("New address");
  assert.deepEqual([calls.at(-1), title()], [["renew", "shop", "one"], "Your guest link"]);
  await act(async () => root.root.findAll((n) => (n.type as unknown) === "FacePage")[0]!.props.back());
  // Turning it off ends it for everyone who uses it, so it asks first.
  await press("Turn off");
  assert.equal(calls.at(-1)![0], "renew", "nothing is off before the answer");
  const question = asked.at(-1)!;
  assert.equal(question.title, "Turn off this link?");
  assert.match(question.message, /loses access/);
  assert.deepEqual(question.buttons.map((b) => [b.text, b.style]), [["Cancel", "cancel"], ["Turn off", "destructive"]]);
  assert.equal(question.buttons[0]!.onPress, undefined);
  await act(async () => question.buttons[1]!.onPress!());
  await wait();
  assert.deepEqual(calls.at(-1), ["off", "shop", "one"]);
  await press("New link");
  assert.deepEqual(calls.at(-1), ["renew", "shop", "one"]);
  await unmount();
});

test("a guest's message is never the owner's own, also on a phone from before guests", () => {
  const from = { kind: "guest", id: "g1", linkId: "l1", name: "Maya" };
  assert.deepEqual(guestAuthored({ role: "user", text: "Hi", from }).author, { memberId: "guest:g1", name: "Maya (guest)" });
  const own = { role: "user", text: "Hi" };
  assert.equal(guestAuthored(own), own);
});

test("members and words about a link", () => {
  const now = Date.now();
  const link: GuestLink = { id: "a", name: "", access: "read", state: "on", createdAt: now, expiresAt: now + 5 * 3600_000, lastVisitAt: now - 60_000, guests: [{ id: "g", name: "Maya", lastVisitAt: now }] };
  assert.equal(guestLinkDetail(link, now), "Reads only · ends in 5 hours · last visit just now");
  assert.deepEqual(guestMembers([link, { ...link, state: "off" }]).map((g) => g.name), ["Maya"]);
});

test("the guest page speaks the host's protocol, and opens no unsafe address", () => {
  assert.deepEqual(INFO, GUEST_INFO);
  const good = ["l".repeat(16), "s".repeat(43), "k".repeat(43), "r".repeat(43)];
  assert.equal(parseAddress("#" + good.join("."))?.room, good[3]);
  for (const bad of ["", "#", "#a.b.c.d", "#" + good.slice(0, 3).join("."), "#" + good.join(".") + ".x", "#" + good.join(".").replace("l", "/")]) assert.equal(parseAddress(bad), null, bad);
  assert.equal(safeUrl("https://example.com/a"), "https://example.com/a");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://bank.example@evil.example/", "x"]) assert.equal(safeUrl(bad), null, bad);
});

test("the relay serves the page these sources make", async () => {
  assert.ok(readFileSync(new URL("../relay/src/guest-page.js.txt", import.meta.url), "utf8") === (await guestPage()), "Run: node scripts/build-guest-page.mjs");
});

test("a refused message keeps its uploads, and only files the computer let go are uploaded again", async () => {
  const file = new File(["12345"], "a.txt", { type: "text/plain" });
  const letter = (): Letter => ({ key: "k", text: "Hi", files: [{ file, sent: 0 }, { file, sent: 0 }] });
  const calls: string[] = [];
  let refusals: string[] = [];
  let next = 0;
  const call = async <T,>(op: string, args: Record<string, unknown>) => {
    calls.push(op + (op === "send" ? ":" + (args.files as string[]).join() : ""));
    if (op === "upload") return { id: String(++next), size: 5 } as T;
    const code = refusals.shift();
    if (code) throw new Refusal(code);
    return { sent: true } as T;
  };
  const mine = letter();
  refusals = ["slow", "busy"];
  await assert.rejects(post(call, mine));
  await assert.rejects(post(call, mine));
  await post(call, mine);
  assert.deepEqual(calls.splice(0), ["upload", "upload", "send:1,2", "send:1,2", "send:1,2"]);
  refusals = ["files"];
  await post(call, letter());
  assert.deepEqual(calls.splice(0), ["upload", "upload", "send:3,4", "upload", "upload", "send:5,6"]);
  refusals = ["files", "files"];
  await assert.rejects(post(call, letter()), Refusal);
  assert.equal(calls.length, 6, "and only once more");
});

// The page a guest link opens (/g on the relay). Built by mobile/scripts/build-guest-page.mjs into src/guest-page.js.txt.
//
// The link's secret is read from the part of the address after "#", which a browser never sends. The relay serves the
// same page to everyone. What a guest sees comes sealed from the owner's computer, which decides each request itself:
// nothing hidden here is a limit, only a kindness.
import { FACE_BANDS, faceColors } from "../../../desktop/src/shared/face.ts";
import { faceRoleVars } from "../../../desktop/src/shared/faceTokens.ts";
import { GuestClient, Offline, parseAddress, Refusal } from "./client";
import { rich } from "./text";

type Look = { head?: string; palette?: string };
type By = { kind: "person" | "guest" | "bot"; name: string; you?: boolean; look?: Look };
type FileRef = { id: string; name: string; kind: string; mime?: string; size: number; at?: number };
type Message = { id: string; v: string; by: By; text: string; at: number; quote?: string; files?: FileRef[]; waiting?: boolean; partial?: boolean };
type View = {
  channel: { title: string; purpose: string };
  you: { name: string; access: "read" | "write"; expiresAt: number };
  bots: { name: string; look?: Look }[];
  messages: Message[];
  files: FileRef[];
  wiki: { id: string; title: string; summary: string; at: number }[];
  notes: { id: string; kind: string; text: string; by: string; at: number }[];
  working?: string;
};
type Place = "chat" | "wiki" | "notes" | "files";

const SWATCHES: Record<string, string> = { terracotta: "#c75e35", honey: "#dfa12e", fern: "#748848", tidepool: "#518477", bluebell: "#738da4", fig: "#946079" };
const PIECE = 192 * 1024;
const FILE_MAX = 10 * 1024 * 1024;
const PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const app = document.getElementById("app")!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: { class?: string; text?: string; [name: string]: unknown } = {}, ...children: (Node | string | null | false | undefined)[]) => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (name === "class") node.className = value as string;
    else if (name === "text") node.textContent = value as string;
    else if (name.startsWith("on")) node.addEventListener(name.slice(2), value as EventListener);
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  node.append(...children.filter((c): c is Node | string => !!c));
  return node;
};
const PATHS: Record<string, string> = {
  plus: "M12 5v14M5 12h14", send: "M12 19V5M6 11l6-6 6 6", file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5",
  close: "M6 6l12 12M18 6L6 18", reply: "M9 14l-5-5 5-5M4 9h9a7 7 0 0 1 7 7v3", back: "M15 5l-7 7 7 7", clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0", down: "M12 5v11M7 12l5 5 5-5M5 20h14",
};
const icon = (name: string) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "20", height: "20", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", PATHS[name]!);
  svg.append(path);
  return svg;
};
const sizeOf = (bytes: number) => (bytes < 1024 ? bytes + " B" : bytes < 1024 * 1024 ? Math.round(bytes / 1024) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB");
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** A bot's own face, or its first letter while there is no picture of it. */
function face(by: { name: string; look?: Look }) {
  const node = el("span", { class: "face", "aria-hidden": "true" });
  const letter = () => node.replaceChildren(el("b", { text: [...by.name][0]?.toUpperCase() ?? "?" }));
  if (by.look?.head && /^[a-z0-9]{1,24}$/.test(by.look.head)) {
    const image = el("img", { alt: "", width: 32, height: 32, src: "/s/botkin/" + by.look.head + "-" + (by.look.palette && by.look.palette in SWATCHES ? by.look.palette : "original") + ".webp" });
    image.onerror = letter;
    node.append(image);
  } else letter();
  return node;
}
/** The Lead's color washes the channel, as it does in the app. */
function paint(look?: Look) {
  const shell = (look?.palette && SWATCHES[look.palette]) || FACE_BANDS[look?.head ?? ""]?.fill || FACE_BANDS.wisp!.fill;
  const vars = faceRoleVars(faceColors({ head: look?.head ?? "", palette: look?.palette ?? "original" }, shell));
  for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
}

/* ------------------------------------------------------------------ whole pages */

function page(title: string, body: string, ...more: (Node | null)[]) {
  document.title = title + " · Botkins";
  const heading = el("h1", { text: title, tabindex: "-1" });
  app.replaceChildren(el("main", { class: "notice" }, el("div", { class: "eyes", "aria-hidden": "true" }, el("i"), el("i")), heading, el("p", { text: body }), ...more));
  heading.focus();
}
const retry = (label: string, go: () => void) => el("button", { class: "pill solid", type: "button", onclick: go }, label);
const ENDED: Record<string, [string, string]> = {
  expired: ["This link has expired", "Guest links last for a set time. Ask the person who sent it for a new one."],
  off: ["This link was turned off", "The channel's owner ended it. If you still need to get in, ask them for a new one."],
  gone: ["This link doesn't work", "It may have been replaced, or part of it was lost on the way. Ask for it again."],
  full: ["This link is full", "It has as many guests as it can take. Ask the person who sent it for another."],
};

const address = parseAddress(location.hash);
const store = "botkins-guest:" + (address?.link ?? "");
const kept = {
  // A browser that keeps nothing (private mode, storage off) asks for the name each time.
  get: () => { try { return localStorage.getItem(store); } catch { return null; } },
  set: (value: string) => { try { localStorage.setItem(store, value); } catch { /* kept for this visit only */ } },
};
const client = address && new GuestClient(address, location.origin, kept);

function ended(code: string) {
  room?.stop();
  room = null;
  const [title, body] = ENDED[code] ?? ENDED.gone!;
  if (code === "expired" || code === "off") client?.rest();
  page(title, body);
}
function offline(error: Offline, again: () => void) {
  if (error.host) page("The channel is offline", "It lives on the owner's own computer, and that isn't connected right now. This page tries again by itself.", retry("Try again", again));
  else page("You're offline", "Botkins can't be reached from here. Check your connection.", retry("Try again", again));
}

function askName(asked: { channel: { title: string; purpose: string }; access: string; suggested: string }, problem = "", typed = asked.suggested) {
  const field = el("input", { id: "name", name: "name", autocomplete: "given-name", maxlength: 40, required: true, enterkeyhint: "go", ...(problem && { "aria-invalid": "true" }), "aria-describedby": "problem hint" });
  field.value = typed;
  const button = el("button", { class: "pill solid", type: "submit" }, "Join the channel");
  const form = el("form", { class: "join", onsubmit: async (event: Event) => {
    event.preventDefault();
    if (!field.value.trim()) return field.focus();
    button.disabled = true;
    try {
      if (await client!.enter(field.value)) return askName(asked, "Use letters or numbers in your name.", field.value);
      start();
    } catch (error) {
      if (error instanceof Refusal && (error.code === "name" || error.code === "slow")) askName(asked, error.message || "Wait a minute, then try again.", field.value);
      else if (error instanceof Refusal) ended(error.code);
      else askName(asked, "The channel can't be reached right now. Try again in a moment.", field.value);
    }
  } },
  el("label", { for: "name", text: "Your name" }), field,
  el("p", { id: "problem", class: "problem", role: "alert", text: problem }), button,
  el("p", { id: "hint", class: "quiet", text: "Everyone in the channel sees your name with “Guest” beside it. " + (asked.access === "write" ? "You can read, write and share files here." : "You can read here.") }));
  document.title = asked.channel.title + " · Botkins";
  app.replaceChildren(el("main", { class: "notice" }, el("p", { class: "eyebrow", text: "You're invited to" }), el("h1", { text: asked.channel.title }), asked.channel.purpose ? el("p", { text: asked.channel.purpose }) : null, form));
  field.focus();
}

async function begin() {
  if (!client) return ended("gone");
  try {
    const asked = await client.enter();
    if (asked) askName(asked);
    else start();
  } catch (error) {
    if (error instanceof Refusal && error.code === "slow") return page("Wait a minute", "This link was opened many times just now.", retry("Try again", begin));
    if (error instanceof Refusal) return ended(error.code);
    offline(error instanceof Offline ? error : new Offline(true), begin);
    // A page left open finds the computer when it is back, but only while someone is looking.
    setTimeout(() => document.visibilityState === "visible" && !room && app.querySelector(".notice .solid") && begin(), 15_000);
  }
}

/* ------------------------------------------------------------------ the channel */

type Draft = { key: string; text: string; quote?: string; files: Picked[]; state: "sending" | "failed"; why?: string };
type Picked = { file: File; id?: string; sent: number; error?: string; done?: boolean };
let room: Room | null = null;
function start() {
  room = new Room();
  void room.follow();
}

class Room {
  view: View | null = null;
  rev = "";
  place: Place = "chat";
  open: { id: string; title: string; text: string } | null = null;
  drafts: Draft[] = [];
  picked: Picked[] = [];
  quote = "";
  running = true;
  away = "";
  private wake: (() => void) | null = null;
  private shown = new Map<string, { v: string; node: HTMLElement }>();
  // The parts that stay while the rest is drawn again, so a draft and the keyboard are never lost.
  private title = el("h1");
  private tabs = el("div", { class: "tabs", role: "tablist", "aria-label": "Channel" });
  private banner = el("p", { class: "banner", role: "status", hidden: true });
  private log = el("div", { class: "log", role: "log", "aria-label": "Conversation", "aria-live": "polite" });
  private working = el("p", { class: "working", role: "status" });
  private side = el("section", { class: "side", role: "tabpanel", id: "side", tabindex: "-1" });
  private chat = el("section", { class: "chat", role: "tabpanel", id: "chat", "aria-label": "Chat" });
  private field = el("textarea", { rows: 1, maxlength: 8000, "aria-label": "Message" });
  private extras = el("div", { class: "extras" });
  private names = el("ul", { class: "names", role: "listbox", "aria-label": "Bots here", id: "names", hidden: true });
  private composer = el("form", { class: "composer" });
  private you = el("span", { class: "you" });
  private visible = () => {
    if (document.visibilityState === "visible") this.wake?.();
    else client!.rest();
  };
  private leaving = (event: BeforeUnloadEvent) => {
    if (this.field.value.trim() || this.drafts.length) event.preventDefault();
  };

  constructor() {
    const picker = el("input", { type: "file", multiple: true, hidden: true, onchange: () => { this.pick([...(picker.files ?? [])]); picker.value = ""; } });
    this.field.addEventListener("input", () => { this.grow(); this.mention(); });
    this.field.addEventListener("keydown", (event) => this.key(event));
    this.field.addEventListener("blur", () => setTimeout(() => (this.names.hidden = true), 150));
    this.field.addEventListener("paste", (event) => { const files = [...(event.clipboardData?.files ?? [])]; if (files.length) { event.preventDefault(); this.pick(files); } });
    this.composer.addEventListener("submit", (event) => { event.preventDefault(); this.submit(); });
    this.composer.append(this.names, this.extras, el("div", { class: "bar" },
      el("button", { class: "round", type: "button", "aria-label": "Attach files", onclick: () => picker.click() }, icon("plus")), picker, this.field,
      el("button", { class: "round solid", type: "submit", "aria-label": "Send" }, icon("send"))));
    this.chat.append(this.log, this.working, this.composer);
    app.replaceChildren(el("div", { class: "room" }, el("header", {}, el("div", { class: "names-row" }, this.title, this.you), this.tabs), this.banner, el("main", {}, this.chat, this.side)));
    document.addEventListener("visibilitychange", this.visible);
    addEventListener("beforeunload", this.leaving);
  }
  stop() {
    this.running = false;
    this.wake?.();
    document.removeEventListener("visibilitychange", this.visible);
    removeEventListener("beforeunload", this.leaving);
  }

  /** Asks for the channel, then waits for what is new. Nothing is asked while the page is out of sight. */
  async follow() {
    let wait = 1000;
    while (this.running) {
      if (document.visibilityState !== "visible") {
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = null;
        continue;
      }
      try {
        const have = Object.fromEntries((this.view?.messages ?? []).map((m) => [m.id, m.v]));
        const next = await client!.call<{ rev: string; view?: View }>("view", { rev: this.rev, have, wait: !!this.rev && !this.away });
        wait = 1000;
        if (!this.running) return;
        this.said("");
        if (next.view) {
          const before = new Map(this.view?.messages.map((m) => [m.id, m]));
          next.view.messages = next.view.messages.map((m) => (m.by ? m : before.get(m.id)!)).filter(Boolean);
          this.view = next.view;
          this.rev = next.rev;
          this.draw();
        }
        for (const draft of this.drafts) if (draft.state === "failed" && !draft.why) void this.deliver(draft);
      } catch (error) {
        if (!this.running) return;
        if (error instanceof Refusal && error.code in ENDED) return ended(error.code);
        if (error instanceof Refusal && error.code === "name") return void ((this.stop(), (room = null)), begin());
        if (document.visibilityState !== "visible") continue;
        if (!this.view && error instanceof Offline) {
          this.stop();
          room = null;
          return offline(error, begin);
        }
        this.said(error instanceof Offline && !error.host ? "You're offline. What you write is kept here." : "The channel's computer is offline. You can read what's here, and what you write is kept.");
        await new Promise<void>((resolve) => { this.wake = resolve; setTimeout(resolve, wait); });
        this.wake = null;
        wait = Math.min(wait * 2, 30_000);
      }
    }
  }
  said(text: string) {
    if (this.away === text) return;
    this.away = text;
    this.banner.textContent = text;
    this.banner.hidden = !text;
  }

  draw() {
    const view = this.view!;
    paint(view.bots[0]?.look);
    document.title = view.channel.title + " · Botkins";
    this.title.textContent = view.channel.title;
    this.you.replaceChildren(el("span", { text: view.you.name }), el("em", { class: "tag", text: "Guest" }));
    this.you.title = "This link works until " + day(view.you.expiresAt) + ", " + clock(view.you.expiresAt);
    this.composer.hidden = view.you.access !== "write";
    this.field.placeholder = "Message #" + view.channel.title;
    this.drawTabs();
    this.drawLog();
    this.working.textContent = view.working ? view.working + " is writing" : view.you.access === "read" ? "You can read here. Ask the owner if you need to write." : "";
    this.working.classList.toggle("dots", !!view.working);
    this.drawSide();
  }
  drawTabs() {
    const view = this.view!;
    const places: [Place, string, number][] = [["chat", "Chat", 0], ["wiki", "Wiki", view.wiki.length], ["notes", "Notes", view.notes.length], ["files", "Files", view.files.length]];
    const focused = this.tabs.contains(document.activeElement) ? this.place : null;
    this.tabs.replaceChildren(...places.map(([place, label, count]) => el("button", {
      class: "tab", type: "button", role: "tab", id: "tab-" + place, "aria-selected": this.place === place ? "true" : "false", "aria-controls": place === "chat" ? "chat" : "side", tabindex: this.place === place ? "0" : "-1",
      onclick: () => this.go(place),
      onkeydown: (event: KeyboardEvent) => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        this.go(places[(places.findIndex(([p]) => p === place) + step + places.length) % places.length]![0]);
        document.getElementById("tab-" + this.place)?.focus();
      },
    }, label, count ? el("span", { class: "count", text: String(count) }) : null)));
    if (focused) document.getElementById("tab-" + focused)?.focus();
  }
  go(place: Place) {
    this.place = place;
    this.open = null;
    this.drawTabs();
    this.drawSide(true);
    if (place === "chat") this.toEnd();
  }

  toEnd() { this.log.scrollTop = this.log.scrollHeight; }
  drawLog() {
    const { messages } = this.view!;
    const first = !this.log.childElementCount;
    const atEnd = first || this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 120;
    const nodes: HTMLElement[] = [];
    let last = "";
    let before: Message | null = null;
    for (const m of messages) {
      const date = m.at ? day(m.at) : last;
      if (date !== last) nodes.push(el("p", { class: "day", text: (last = date) }));
      const follows = !!before && before.by.kind === m.by.kind && before.by.name === m.by.name && !m.quote && m.at - before.at < 5 * 60_000;
      const v = m.v + follows;
      const known = this.shown.get(m.id);
      const node = known?.v === v ? known.node : this.message(m, follows);
      this.shown.set(m.id, { v, node });
      nodes.push(node);
      before = m;
    }
    for (const id of [...this.shown.keys()]) if (!messages.some((m) => m.id === id)) this.shown.delete(id);
    for (const draft of this.drafts) nodes.push(this.draftNode(draft));
    if (!nodes.length) nodes.push(el("p", { class: "empty", text: this.view!.channel.purpose || "Nothing has been said here yet." }));
    // Only what changed is touched, so a screen reader hears what is new and selected text stays selected.
    nodes.forEach((node, i) => { if (this.log.children[i] !== node) this.log.insertBefore(node, this.log.children[i] ?? null); });
    while (this.log.children.length > nodes.length) this.log.lastChild!.remove();
    if (atEnd) this.toEnd();
  }
  message(m: Message, follows: boolean) {
    const mine = !!m.by.you;
    const tag = m.by.kind === "guest" ? el("em", { class: "tag", text: "Guest" }) : null;
    const text = el("div", { class: "text" });
    text.append(rich(m.text));
    return el("article", { class: "message " + (mine ? "mine" : m.by.kind) + (follows ? " follows" : ""), "aria-label": m.by.name + (tag ? ", guest" : "") + (m.at ? ", " + clock(m.at) : "") },
      follows ? null : el("p", { class: "by" }, m.by.kind === "bot" ? face(m.by) : null, mine ? "You" : m.by.name, tag, m.waiting ? el("span", { class: "time", text: "Waiting for a turn" }) : m.at ? el("span", { class: "time", text: clock(m.at) }) : null),
      m.quote ? el("blockquote", { text: m.quote }) : null,
      m.text ? text : null,
      m.files?.length ? el("div", { class: "files" }, ...m.files.map((f) => this.chip(f))) : null,
      this.view!.you.access === "write" && !mine ? el("button", { class: "comment", type: "button", "aria-label": "Comment on " + m.by.name + "'s message", onclick: () => this.comment(m.by.name + ": " + (m.text || m.files?.[0]?.name || "")) }, icon("reply"), "Comment") : null);
  }
  draftNode(draft: Draft) {
    const failed = draft.state === "failed";
    return el("article", { class: "message mine draft" },
      draft.quote ? el("blockquote", { text: draft.quote }) : null,
      draft.text ? el("div", { class: "text" }, el("p", { text: draft.text })) : null,
      ...draft.files.map((f) => el("p", { class: "chip" }, icon("file"), f.file.name)),
      el("p", { class: "time", role: "status" }, failed ? draft.why || "Kept. It is sent when the channel is back." : "Sending…",
        failed && draft.why ? el("button", { class: "link", type: "button", onclick: () => void this.deliver(draft) }, "Try again") : null,
        failed ? el("button", { class: "link", type: "button", onclick: () => { this.drafts = this.drafts.filter((d) => d !== draft); this.field.value ||= draft.text; this.grow(); this.drawLog(); } }, "Edit") : null));
  }
  chip(file: FileRef) {
    const button = el("button", { class: "chip", type: "button", "aria-label": "Open " + file.name + ", " + sizeOf(file.size) }, icon("file"), el("span", { text: file.name }), el("small", { text: sizeOf(file.size) }));
    button.addEventListener("click", () => void this.fetch(file, button));
    return button;
  }

  drawSide(focus = false) {
    const view = this.view!;
    app.querySelector(".room")!.setAttribute("data-place", this.place);
    this.side.hidden = this.place === "chat";
    if (this.place === "chat") return;
    this.side.setAttribute("aria-labelledby", "tab-" + this.place);
    const none = (text: string) => el("p", { class: "empty", text });
    const comment = (about: string) => view.you.access === "write" ? el("button", { class: "comment", type: "button", onclick: () => this.comment(about) }, icon("reply"), "Comment") : null;
    if (this.place === "wiki" && this.open) {
      const text = el("div", { class: "text" });
      text.append(rich(this.open.text));
      const about = this.open.title;
      this.side.replaceChildren(el("button", { class: "pill", type: "button", onclick: () => { this.open = null; this.drawSide(true); } }, icon("back"), "Wiki"), el("article", { class: "page" }, el("h2", { text: this.open.title }), text, comment("Wiki, " + about)));
    } else if (this.place === "wiki") this.side.replaceChildren(el("h2", { text: "Wiki" }), ...(view.wiki.length ? view.wiki.map((p) => el("button", { class: "card", type: "button", onclick: () => void this.read(p.id) }, el("b", { text: p.title }), p.summary ? el("span", { text: p.summary }) : null)) : [none("This channel has no wiki pages yet.")]));
    else if (this.place === "notes") this.side.replaceChildren(el("h2", { text: "Notes" }), ...(view.notes.length ? view.notes.map((n) => {
      const text = el("div", { class: "text" });
      text.append(rich(n.text));
      return el("article", { class: "card" }, el("small", { text: n.kind[0]!.toUpperCase() + n.kind.slice(1) + " · " + n.by + (n.at ? " · " + day(n.at) : "") }), text, comment(n.kind + ": " + n.text));
    }) : [none("This channel has no notes yet.")]));
    else this.side.replaceChildren(el("h2", { text: "Files" }), ...(view.files.length ? view.files.map((f) => this.chip(f)) : [none("Files shared in the channel show here.")]));
    if (focus) this.side.scrollTop = 0;
  }
  async read(id: string) {
    try {
      this.open = await client!.call("page", { id });
      this.drawSide(true);
      this.side.focus();
    } catch (error) { this.trouble(error); }
  }
  trouble(error: unknown) {
    if (error instanceof Refusal && error.code in ENDED) return ended(error.code);
    const text = error instanceof Refusal && error.message ? error.message : "That didn't work. The channel's computer may be offline.";
    const note = el("p", { class: "toast", role: "alert", text });
    app.append(note);
    setTimeout(() => note.remove(), 5000);
  }
  /** Downloads a file. A picture is shown here; anything else is only ever saved, never run in this page. */
  async fetch(file: FileRef, button: HTMLButtonElement) {
    button.disabled = true;
    const label = button.querySelector("small")!;
    try {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const part: { data: string; next: number | null; size: number } = await client!.call("file", { id: file.id, offset });
        parts.push(Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0)));
        offset = part.next !== null && part.next > offset && part.next < part.size ? part.next : null;
        if (offset) label.textContent = Math.round((offset / part.size) * 100) + "%";
      }
      const picture = PICTURES.includes(file.mime ?? "");
      const url = URL.createObjectURL(new Blob(parts, { type: picture ? file.mime : "application/octet-stream" }));
      const save = el("a", { class: "pill", href: url, download: file.name }, icon("down"), "Save");
      const gone = () => setTimeout(() => URL.revokeObjectURL(url), 60_000);
      if (!picture) {
        save.click();
        gone();
      } else {
        const close = el("button", { class: "round", type: "button", "aria-label": "Close" }, icon("close"));
        const dialog = el("dialog", { class: "picture", "aria-label": file.name }, el("div", { class: "top" }, el("b", { text: file.name }), save, close), el("img", { src: url, alt: file.name }));
        close.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => { dialog.remove(); gone(); button.focus(); });
        app.append(dialog);
        dialog.showModal();
      }
    } catch (error) { this.trouble(error); }
    label.textContent = sizeOf(file.size);
    button.disabled = false;
  }

  /* ---- writing ---- */

  grow() {
    this.field.style.height = "auto";
    this.field.style.height = Math.min(this.field.scrollHeight, 180) + "px";
  }
  comment(about: string) {
    this.quote = about.replace(/\s+/g, " ").slice(0, 300);
    if (this.place !== "chat" && !matchMedia("(min-width: 900px)").matches) this.go("chat");
    this.drawExtras();
    this.field.focus();
  }
  pick(files: File[]) {
    for (const file of files) {
      if (this.picked.length >= 5) { this.trouble(new Refusal("bad", "Attach up to 5 files.")); break; }
      if (!file.size || file.size > FILE_MAX) { this.trouble(new Refusal("bad", file.size ? file.name + " is over 10 MB." : file.name + " is empty.")); continue; }
      this.picked.push({ file, sent: 0 });
    }
    this.drawExtras();
  }
  drawExtras() {
    const chip = (label: string, name: string, remove: () => void) => el("span", { class: "chip" }, el("span", { text: label }), el("button", { class: "x", type: "button", "aria-label": "Remove " + name, onclick: () => { remove(); this.drawExtras(); this.field.focus(); } }, icon("close")));
    this.extras.replaceChildren(...(this.quote ? [chip("About: " + this.quote, "the comment's subject", () => (this.quote = ""))] : []), ...this.picked.map((p) => chip(p.file.name, p.file.name, () => (this.picked = this.picked.filter((o) => o !== p)))));
  }
  /** The bots a guest can name, while "@…" is being typed. */
  mention() {
    const typed = /(?:^|\s)@([\p{L}\p{N} ]{0,24})$/u.exec(this.field.value.slice(0, this.field.selectionStart));
    const found = typed ? this.view!.bots.filter((b) => b.name.toLowerCase().startsWith(typed[1]!.toLowerCase())) : [];
    this.names.hidden = !found.length;
    this.names.replaceChildren(...found.map((bot, i) => el("li", { role: "option", id: "name-" + i, "aria-selected": i === 0 ? "true" : "false", onpointerdown: (event: Event) => { event.preventDefault(); this.named(bot.name); } }, face(bot), bot.name)));
    if (found.length) this.field.setAttribute("aria-activedescendant", "name-0");
    else this.field.removeAttribute("aria-activedescendant");
  }
  named(name: string) {
    const at = this.field.selectionStart;
    const before = this.field.value.slice(0, at).replace(/@[^@]*$/, "@" + name + " ");
    this.field.value = before + this.field.value.slice(at);
    this.field.setSelectionRange(before.length, before.length);
    this.names.hidden = true;
    this.field.focus();
  }
  key(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (!this.names.hidden) {
      const items = [...this.names.children] as HTMLElement[];
      const at = items.findIndex((i) => i.getAttribute("aria-selected") === "true");
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items.forEach((item, i) => item.setAttribute("aria-selected", i === next ? "true" : "false"));
        this.field.setAttribute("aria-activedescendant", "name-" + next);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); return this.named(items[at]!.lastChild!.textContent!); }
      if (event.key === "Escape") { this.names.hidden = true; return; }
    }
    // On a touch keyboard, Return is a new line and the button sends.
    if (event.key === "Enter" && !event.shiftKey && !matchMedia("(pointer: coarse)").matches) { event.preventDefault(); this.submit(); }
  }
  submit() {
    const text = this.field.value.trim();
    if (!text && !this.picked.length) return this.field.focus();
    const draft: Draft = { key: crypto.randomUUID?.() ?? String(Math.random()), text, files: this.picked, state: "sending", ...(this.quote && { quote: this.quote }) };
    this.drafts.push(draft);
    this.picked = [];
    this.quote = "";
    this.field.value = "";
    this.grow();
    this.drawExtras();
    void this.deliver(draft);
    this.toEnd();
  }
  async deliver(draft: Draft) {
    draft.state = "sending";
    delete draft.why;
    this.drawLog();
    try {
      for (const one of draft.files) await this.put(one);
      await client!.call("send", { key: draft.key, text: draft.text, files: draft.files.map((f) => f.id), quote: draft.quote });
      this.drafts = this.drafts.filter((d) => d !== draft);
    } catch (error) {
      if (error instanceof Refusal && error.code in ENDED) return ended(error.code);
      draft.state = "failed";
      if (error instanceof Refusal) {
        draft.why = error.message || "It wasn't sent.";
        // The computer may have let the pieces go: they are sent again from the start.
        for (const one of draft.files) Object.assign(one, { id: undefined, sent: 0, done: false });
      }
    }
    if (this.running) this.drawLog();
  }
  async put(one: Picked) {
    while (!one.done) {
      const bytes = new Uint8Array(await one.file.slice(one.sent, one.sent + PIECE).arrayBuffer());
      let text = "";
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const last = one.sent + bytes.length >= one.file.size;
      const { id, size } = await client!.call<{ id: string; size: number }>("upload", { id: one.id, name: one.file.name, type: one.file.type, at: one.sent, data: btoa(text), last });
      Object.assign(one, { id, sent: size, done: last });
    }
  }
}

addEventListener("hashchange", () => location.reload());
paint();
void begin();

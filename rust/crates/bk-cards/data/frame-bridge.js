(() => {
  const root = document.documentElement;
  const data = __DATA__;
  const pending = new Map();
  const themed = new Set();
  const changed = new Set();
  let seq = 0;
  let mode = "light";
  // Only a page that takes the app's look (link/frame-look.mjs) is given the app's scheme: a page's own stays its own.
  const look = __LOOK__;
  const post = (type, more) => parent.postMessage({ botkins: 1, type, ...more }, "*");
  const ask = (type, more) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      post(type, { id, ...more });
    });
  addEventListener("message", (event) => {
    const m = event.data;
    if (event.source !== parent || !m || m.botkins !== 1) return;
    if (m.type === "inset" && Number.isFinite(m.top)) {
      root.style.setProperty("--inset-top", Math.max(0, Math.min(400, Math.round(m.top))) + "px");
      root.dataset.fullscreenSpace = "true";
    } else if (m.type === "theme") {
      mode = m.mode === "dark" ? "dark" : "light";
      root.dataset.theme = mode;
      if (look === "app") root.style.colorScheme = mode;
      if (look !== "own") for (const [name, value] of Object.entries(m.colors || {})) if (/^--[a-z-]+$/.test(name)) root.style.setProperty(name, String(value));
      for (const fn of themed) fn(mode);
    } else if (m.type === "state") {
      // Someone else changed this panel's saved state.
      const state = m.state && typeof m.state === "object" ? m.state : {};
      for (const fn of changed) fn(state);
    } else if (m.type === "authors") {
      credit(Array.isArray(m.names) ? m.names.map(String) : [], /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : "currentColor");
    } else if (m.type === "authorsLeft") {
      pointed = null;
    } else if (m.type === "result") {
      const waiting = pending.get(m.id);
      pending.delete(m.id);
      if (waiting) m.error ? waiting.reject(new Error(String(m.error))) : waiting.resolve(m.value);
    }
  });
  const api = {
    getData: () => Promise.resolve(data),
    onData: (fn) => (fn(data), () => {}),
    sendAnswer: (text) => ask("answer", { text: String(text) }),
    openLink: (url) => ask("open", { url: String(url) }),
    theme: () => mode,
    onTheme: (fn) => (themed.add(fn), () => themed.delete(fn)),
    close: () => {},
  };
  api.sendMessage = api.sendAnswer;
  // What people change in a panel's page is kept with the panel, for everyone who can open its
  // space (desktop/spaces.mjs). The app that shows the page answers "state" with the saved
  // object and "setState" with whether the change was saved; it passes a change on only soon
  // after the person touched the page, so a page can't write in a person's name by itself. An
  // app from before this never answers: after a few seconds there is no state, and nothing was saved.
  const within = (promise, otherwise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(otherwise), 5000))]).catch(() => otherwise);
  api.state = Object.freeze({
    get: () => within(ask("state", {}), {}).then((state) => (state && typeof state === "object" ? state : {})),
    set: (patch, label) => within(ask("setState", { patch, ...(label != null && { label: String(label) }) }), false).then((saved) => saved === true),
    onChange: (fn) => (changed.add(fn), () => changed.delete(fn)),
  });
  // Opt-in per-panel SQLite bridge (Continuity 13): query is read-only SELECT/WITH, exec is
  // allowlisted table DML/DDL gated by user interaction and host pacing.
  const db = Object.freeze({
    query: (sql, params) => ask("dbQuery", { sql: String(sql ?? ""), ...(params !== undefined && { params }) }),
    exec: (sql, params) => ask("dbExec", { sql: String(sql ?? ""), ...(params !== undefined && { params }) }),
  });
  api.db = db;
  api.query = db.query;
  api.exec = db.exec;
  // Saved pages can also use either earlier spelling of the bridge.
  Object.defineProperty(window, "botkins", { value: Object.freeze(api) });
  Object.defineProperty(window, "commander", { value: window.botkins });
  Object.defineProperty(window, "bighelp", { value: window.botkins });
  // Work several bots made (a channel's): parts with data-author="Name" can be pointed at, focused and
  // pressed. The app starts this with an "authors" message where it can name them; elsewhere the
  // page is left as it is. Only an outline changes here, and what is pressed keeps working.
  let credited = false;
  let pointed = null;
  const part = (event) => (event.target && event.target.closest ? event.target.closest("[data-author]") : null);
  const say = (phase, el) => post("author", { phase, author: el ? el.dataset.author.slice(0, 120) : null });
  function credit(names, color) {
    if (!credited) {
      credited = true;
      const point = (event) => {
        const el = part(event);
        if (el === pointed) return;
        pointed = el;
        say(el ? "over" : "out", el);
      };
      addEventListener("pointerover", point);
      addEventListener("focusin", point);
      const leave = () => { if (pointed) { pointed = null; say("out"); } };
      root.addEventListener("pointerleave", leave);
      addEventListener("blur", leave);
      addEventListener("click", (event) => {
        const el = part(event);
        if (el && !event.target.closest("a, button, input, select, textarea, label, summary")) say("pin", el);
      });
      addEventListener("keydown", (event) => {
        if (event.key === "Escape") say("clear");
        else if ((event.key === "Enter" || event.key === " ") && event.target.dataset && event.target.dataset.author && !event.target.closest("a, button, input, select, textarea, summary")) {
          event.preventDefault();
          say("pin", event.target);
        }
      });
    }
    const wanted = names.map((name) => name.toLowerCase());
    for (const el of document.querySelectorAll("[data-author]")) {
      if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = 0;
      const mine = wanted.includes(el.dataset.author.trim().toLowerCase());
      el.style.outline = mine ? "2px solid " + color : "";
      el.style.outlineOffset = mine ? "5px" : "";
    }
  }
  // The page's own height: what it needs when it is taller than the frame, and what it has when it
  // is shorter, so the frame shrinks as well as grows.
  const size = () => post("size", { height: Math.ceil(root.scrollHeight > root.clientHeight + 1 ? root.scrollHeight : Math.max(root.offsetHeight, 1)) });
  addEventListener("DOMContentLoaded", () => {
    new ResizeObserver(size).observe(root);
    if (document.body) new ResizeObserver(size).observe(document.body);
    size();
  });
  addEventListener("load", size);
  // A link to a web page asks the app instead of leaving the frame.
  addEventListener(
    "click",
    (event) => {
      const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
      if (!link) return;
      event.preventDefault();
      if (/^https?:/i.test(link.href)) api.openLink(link.href).catch(() => {});
    },
    true,
  );
  post("ready");
})();
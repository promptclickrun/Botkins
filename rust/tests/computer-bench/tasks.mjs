// The bench's tasks, and what a model that plans well does for each: with the tools of 0.18.3
// (`today`) and with named controls and drags in a sequence (`after`). A plan is a generator: it
// yields a tool call and is given back the text the tool answered.
//
// The plans are generous to `today`: a model that knows which checks a button can't pass puts it
// last in its sequence, and nothing is retried.

/** What a control's kind is called, as the window of the platform says it. */
export const ROLES = {
  linux: { entry: "text", button: "button", check: "check box" },
  darwin: { entry: "AXTextField", button: "AXButton", check: "AXCheckBox" },
};

export class Stop extends Error {}

const call = (name, args) => ({ name, arguments: args });

/** An answer of a tool as an object. One too long to arrive whole still gives its tree. */
function read(text) {
  try {
    return JSON.parse(text);
  } catch {
    const field = (name) => new RegExp('"' + name + '":("(?:[^"\\\\]|\\\\.)*"|\\d+)').exec(text)?.[1];
    if (field("tree_markdown") && field("snapshot_id")) {
      return Object.fromEntries(["tree_markdown", "snapshot_id", "window_id"].map((name) => [name, field(name) && JSON.parse(field(name))]));
    }
    throw new Stop(text.slice(0, 400));
  }
}

/**
 * The window titled `title` of what `computer_apps` answered. GitHub's Macs name no window there, so
 * there the app is taken by the PID the bench started it with, and its window by the first read.
 */
function windowOf(apps, title, pid) {
  for (const app of apps.apps ?? []) {
    const window = (app.windows ?? []).find((window) => window?.title === title);
    if (window) return { pid: app.pid, window_id: String(window.window_id ?? window.id) };
  }
  if (process.platform === "darwin" && pid) return { pid };
  throw new Stop("No window titled " + title + " in " + JSON.stringify(apps).slice(0, 400));
}

/** The control of an observed window with this label: `{ token, role, label }`. */
function control(seen, label) {
  for (const line of String(seen.tree_markdown).split("\n")) {
    const found = /^\s*(?:- )?\[(\d+)\] (.*?) (?:"((?:[^"\\]|\\.)*)"|\(([^)]*)\))/.exec(line);
    if (found && (found[3] ?? found[4]) === label) return { token: seen.snapshot_id + ":" + found[1], role: found[2], label };
  }
  throw new Stop("No control " + label + " in the window: " + String(seen.tree_markdown).slice(0, 600));
}

/** Where the canvas is in the window's picture. */
function canvas(seen) {
  const found = /"Canvas"[^\n]*@\((\d+),(\d+)\) (\d+)x(\d+)/.exec(seen.tree_markdown);
  if (!found) throw new Stop("The window's answer doesn't say where the canvas is: " + String(seen.tree_markdown).slice(0, 600));
  const [x, y, w, h] = found.slice(1).map(Number);
  return { x, y, w, h };
}

/** Four strokes of a square in the middle of the canvas. */
function square(box) {
  const half = Math.floor((Math.min(box.w, box.h) - 40) / 2);
  const corners = [[-half, -half], [half, -half], [half, half], [-half, half]].map(([dx, dy]) => [box.x + dx, box.y + dy]);
  return corners.map(([x, y], at) => ({ x, y, to_x: corners[(at + 1) % 4][0], to_y: corners[(at + 1) % 4][1] }));
}

/**
 * A sequence, and then by single actions what it didn't get to: a model goes on from the step
 * where it stopped. A named step can't be taken up that way, so the task ends there.
 */
function* sequence(pid, window_id, steps) {
  const said = read(yield call("computer_sequence", { pid, window_id, steps }));
  if (said.ok) return;
  const rest = steps.slice(said.stoppedAt);
  if (rest.some((step) => step.action === "drag" || !step.element_token)) throw new Stop("The sequence stopped: " + JSON.stringify(said).slice(0, 500));
  for (const { expect, ...step } of rest) read(yield call("computer_act", { pid, ...step }));
}

const observe = function* (window, more = {}) {
  const seen = read(yield call("computer_observe", { pid: window.pid, ...(window.window_id && { window_id: window.window_id }), ...more }));
  window.window_id ??= String(seen.window_id);
  return seen;
};
const windowsNamed = function* () {
  return read(yield call("computer_apps", { query: "Bench" }));
};

const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 8;

export const TASKS = [
  {
    name: "form",
    apps: ["form"],
    ask: 'In the window "Bench Form", enter the name Ada Lovelace and the email ada@example.test, tick Newsletter and press Save.',
    right: ({ form }) => form.name === "Ada Lovelace" && form.email === "ada@example.test" && form.newsletter === true && form.saved === true,
    *today(ui, pids) {
      const form = windowOf(yield* windowsNamed(), "Bench Form", pids.form);
      const seen = yield* observe(form);
      const at = (label) => control(seen, label).token;
      yield* sequence(form.pid, form.window_id, [
        { action: "set_value", element_token: at("Name"), text: "Ada Lovelace" },
        { action: "set_value", element_token: at("Email"), text: "ada@example.test" },
        { action: "click", element_token: at("Newsletter") },
      ]);
      read(yield call("computer_act", { pid: form.pid, action: "click", element_token: at("Save") }));
      yield* observe(form);
      return "Done.";
    },
    *after(ui, pids) {
      const form = windowOf(yield* windowsNamed(), "Bench Form", pids.form);
      const seen = yield* observe(form);
      const at = (label) => control(seen, label).token;
      yield* sequence(form.pid, form.window_id, [
        { action: "set_value", element_token: at("Name"), text: "Ada Lovelace" },
        { action: "set_value", element_token: at("Email"), text: "ada@example.test" },
        { action: "click", element_token: at("Newsletter"), expect: "delivered" },
        { action: "click", element_token: at("Save"), expect: "delivered" },
      ]);
      yield* observe(form);
      return "Done.";
    },
  },
  {
    name: "dialog",
    apps: ["form"],
    ask: 'In "Bench Form", press Review. In the dialog that opens, enter the reference R-77 and press Confirm order.',
    right: ({ form }) => form.reference === "R-77" && form.confirmed === true,
    *today(ui, pids) {
      const form = windowOf(yield* windowsNamed(), "Bench Form", pids.form);
      const seen = yield* observe(form);
      read(yield call("computer_act", { pid: form.pid, action: "click", element_token: control(seen, "Review").token }));
      // A sheet is part of the window; a dialog of its own has to be found.
      let inside = yield* observe(form);
      let dialog = form;
      if (!String(inside.tree_markdown).includes("Confirm order")) {
        dialog = windowOf(yield* windowsNamed(), "Review order");
        inside = yield* observe(dialog);
      }
      yield* sequence(dialog.pid, dialog.window_id, [
        { action: "set_value", element_token: control(inside, "Reference").token, text: "R-77" },
        { action: "click", element_token: control(inside, "Confirm order").token },
      ]);
      yield* observe(form);
      return "Done.";
    },
    *after(ui, pids) {
      const form = windowOf(yield* windowsNamed(), "Bench Form", pids.form);
      const seen = yield* observe(form);
      yield* sequence(form.pid, form.window_id, [
        { action: "click", element_token: control(seen, "Review").token, expect: "delivered" },
        { action: "set_value", role: ui.entry, label: "Reference", text: "R-77" },
        { action: "click", role: ui.button, label: "Confirm order", expect: "delivered" },
      ]);
      yield* observe(form);
      return "Done.";
    },
  },
  {
    name: "two-apps",
    apps: ["form", "notes"],
    ask: 'Read the order number in "Bench Notes" and enter it as the Name in "Bench Form". Then in "Bench Notes" write the note "entered", press Add note and tick Order entered.',
    right: ({ form, notes }) => form.name === "4417" && notes.notes.includes("entered") && notes.done === true,
    *today(ui, pids) {
      const apps = yield* windowsNamed();
      const [form, notes] = [windowOf(apps, "Bench Form", pids.form), windowOf(apps, "Bench Notes", pids.notes)];
      const list = yield* observe(notes);
      const number = /Order number: (\d+)/.exec(list.tree_markdown)?.[1];
      const sheet = yield* observe(form);
      read(yield call("computer_act", { pid: form.pid, action: "set_value", element_token: control(sheet, "Name").token, text: number }));
      yield* sequence(notes.pid, notes.window_id, [
        { action: "set_value", element_token: control(list, "Note").token, text: "entered" },
        { action: "click", element_token: control(list, "Add note").token },
      ]);
      read(yield call("computer_act", { pid: notes.pid, action: "click", element_token: control(list, "Order entered").token }));
      yield* observe(notes);
      return "Done.";
    },
    *after(ui, pids) {
      const apps = yield* windowsNamed();
      const [form, notes] = [windowOf(apps, "Bench Form", pids.form), windowOf(apps, "Bench Notes", pids.notes)];
      const list = yield* observe(notes);
      const number = /Order number: (\d+)/.exec(list.tree_markdown)?.[1];
      const sheet = yield* observe(form);
      read(yield call("computer_act", { pid: form.pid, action: "set_value", element_token: control(sheet, "Name").token, text: number }));
      yield* sequence(notes.pid, notes.window_id, [
        { action: "set_value", element_token: control(list, "Note").token, text: "entered" },
        { action: "click", element_token: control(list, "Add note").token, expect: "delivered" },
        { action: "click", element_token: control(list, "Order entered").token, expect: "delivered" },
      ]);
      yield* observe(notes);
      return "Done.";
    },
  },
  {
    name: "drawing",
    apps: ["form"],
    // Coordinates come from the window's picture. GitHub's Macs may not take one without a prompt
    // that nobody may answer.
    platforms: ["linux"],
    ask: 'Draw a square on the Canvas of "Bench Form": four straight strokes from corner to corner.',
    right: ({ form }) => {
      const strokes = form.strokes;
      if (strokes.length !== 4) return false;
      return strokes.every((stroke, at) => {
        const [from, to] = [stroke[0], stroke.at(-1)];
        const [dx, dy] = [Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1])];
        return near(to, strokes[(at + 1) % 4][0]) && (at % 2 ? dy > 100 && dx < 8 : dx > 100 && dy < 8);
      });
    },
    *today() {
      const form = windowOf(yield* windowsNamed(), "Bench Form");
      const seen = yield* observe(form, { include_screenshot: true });
      for (const stroke of square(canvas(seen))) read(yield call("computer_act", { pid: form.pid, window_id: form.window_id, action: "drag", ...stroke }));
      yield* observe(form, { include_screenshot: true });
      return "Done.";
    },
    *after() {
      const form = windowOf(yield* windowsNamed(), "Bench Form");
      const seen = yield* observe(form, { include_screenshot: true });
      yield* sequence(form.pid, form.window_id, square(canvas(seen)).map((stroke) => ({ action: "drag", ...stroke })));
      yield* observe(form, { include_screenshot: true });
      return "Done.";
    },
  },
];

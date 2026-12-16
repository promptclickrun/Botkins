import EmbedPDF, { type Viewer } from "@embedpdf/viewer/portable";
import workerSource from "@embedpdf/engine/worker-source";
import type { EditorMessage } from "../src/shared/pdfEditor";

type Input = { type: "open"; size: number; mobile: boolean; dark: boolean } | { type: "chunk"; data: string } | { type: "end" | "export" | "saved" };
declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(data: string): void };
    pdfEditor: (message: Input) => void;
  }
}

function send(message: EditorMessage) {
  if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(message));
  else window.parent.postMessage(message, "*");
}

const button = (id: string) => document.querySelector<HTMLButtonElement>("#" + id)!;
const container = document.querySelector("main")!;
const controls = document.querySelector("nav")!;
const tools = document.getElementById("tools")!;
const status = document.getElementById("status")!;
const dialog = document.querySelector("dialog")!;
const discard = document.querySelector<HTMLDialogElement>("#discard")!;
const pad = document.querySelector("canvas")!;
const name = document.querySelector<HTMLInputElement>("#name")!;
const pen = pad.getContext("2d")!;
const place = button("place");
let drawing: number | undefined;
let busy = false;
let revision = 0;
let inputRevision = 0;
let exported = -1;
let lastCopy: Uint8Array | undefined;
let dirty = false;
let viewer: Viewer | undefined;

function tell(message: string) {
  status.hidden = !message;
  status.textContent = message;
}

function fail(message: string) {
  tell(message);
  send({ type: "error", message });
}

function changed() {
  lastCopy = undefined;
  revision++;
  if (!dirty) send({ type: "dirty", dirty: true });
  dirty = true;
}

function clearPad() {
  pen.clearRect(0, 0, pad.width, pad.height);
  place.disabled = true;
  drawing = undefined;
}

function chooseType(typed: boolean) {
  clearPad();
  button("type").setAttribute("aria-pressed", String(typed));
  button("draw").setAttribute("aria-pressed", String(!typed));
  name.hidden = !typed;
  name.value = "";
  if (typed) name.focus();
}

function point(event: PointerEvent) {
  const rect = pad.getBoundingClientRect();
  return [(event.clientX - rect.left) * pad.width / rect.width, (event.clientY - rect.top) * pad.height / rect.height] as const;
}

pen.strokeStyle = pen.fillStyle = "#184da7";
pen.lineCap = pen.lineJoin = "round";
pen.lineWidth = 6;
pad.onpointerdown = event => {
  if (!name.hidden || drawing !== undefined || event.button !== 0) return;
  drawing = event.pointerId;
  pad.setPointerCapture(drawing);
  pen.beginPath();
  pen.moveTo(...point(event));
};
pad.onpointermove = event => {
  if (drawing !== event.pointerId) return;
  pen.lineTo(...point(event));
  pen.stroke();
  place.disabled = false;
};
pad.onlostpointercapture = () => { drawing = undefined; };
name.oninput = () => {
  clearPad();
  if (!name.value.trim()) return;
  pen.font = "italic 124px Georgia, serif";
  pen.fillText(name.value.trim(), 36, 250, pad.width - 72);
  place.disabled = false;
};
button("draw").onclick = () => chooseType(false);
button("type").onclick = () => chooseType(true);
button("clear").onclick = () => chooseType(!name.hidden);
button("cancel").onclick = () => dialog.close();
dialog.onclose = () => {
  chooseType(false);
  viewer?.get("signature").setTarget(null);
};

/** Crop the transparent margin, so the selection handles actually touch the ink. */
function signature() {
  const { width, height } = pad;
  const { data } = pen.getImageData(0, 0, width, height);
  let left = width, top = height, right = 0, bottom = 0;
  for (let i = 0; i < width * height; i++) {
    if (!data[i * 4 + 3]) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
  }
  if (right < left) throw new Error("Draw or type your signature first.");
  const image = document.createElement("canvas");
  image.width = right - left + 1;
  image.height = bottom - top + 1;
  image.getContext("2d")!.drawImage(pad, -left, -top);
  return image;
}

function stampImage(kind: "date" | "check") {
  const image = document.createElement("canvas");
  const context = image.getContext("2d")!;
  const date = new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const font = "48px sans-serif";
  context.font = font;
  image.width = kind === "check" ? 64 : Math.ceil(context.measureText(date).width) + 8;
  image.height = 64;
  if (kind === "check") {
    context.lineWidth = 8;
    context.lineCap = context.lineJoin = "round";
    context.moveTo(6, 32); context.lineTo(24, 52); context.lineTo(58, 10); context.stroke();
  } else {
    context.font = font;
    context.fillText(date, 4, 49);
  }
  return image;
}

function configure(api: Viewer, readOnly: boolean) {
  const stage = api.get("stage");
  const page = document.querySelector<HTMLInputElement>("#page")!;
  api.watch(() => [stage.getCurrentPageIndex(), stage.getPageCount()] as const, ([index, count]) => {
    document.getElementById("pages")!.textContent = `/ ${count}`;
    page.style.width = `${String(count).length + 1}ch`;
    page.value = String(index + 1);
    button("prev").disabled = index === 0;
    button("next").disabled = index === count - 1;
  }, { immediate: true });
  page.onfocus = () => page.select();
  page.onchange = () => {
    const n = Number(page.value);
    if (Number.isInteger(n) && n > 0 && n <= stage.getPageCount()) stage.goToPage(n - 1);
    else page.value = String(stage.getCurrentPageIndex() + 1);
  };
  page.onkeydown = event => { if (event.key === "Enter") page.blur(); };
  button("prev").onclick = () => stage.goToPage(stage.getCurrentPageIndex() - 1);
  button("next").onclick = () => stage.goToPage(stage.getCurrentPageIndex() + 1);
  button("in").onclick = () => stage.zoomBy(1.25);
  button("out").onclick = () => stage.zoomBy(0.8);
  button("fit").onclick = () => stage.zoomTo({ mode: "fit-page" });
  button("search").onclick = () => run("panel:search");
  controls.hidden = false;
  container.inert = false;
  if (readOnly) return;

  const annotation = api.get("annotation");
  const signing = api.get("signature");
  const interaction = api.get("interaction");
  const reset = () => {
    for (const tool of tools.querySelectorAll("button[aria-pressed]")) tool.setAttribute("aria-pressed", "false");
    tell("");
  };
  function select(id: string) {
    reset();
    button(id).setAttribute("aria-pressed", "true");
    tell("Select a spot on the page. You can move or resize the result.");
  }
  function run(command: string) {
    void api.commands.execute(command).then(result => {
      if (result.status === "rejected") tell("That action isn't available for this PDF.");
    }, () => tell("That action couldn't be completed. Try again."));
  }
  async function arm(id: "sign" | "date" | "check") {
    if (id === "sign") place.disabled = true;
    try {
      const image = id === "sign" ? signature() : stampImage(id);
      const source = await new Promise<Blob>((resolve, reject) => image.toBlob(blob => blob ? resolve(blob) : reject(new Error("Image unavailable."))));
      const field = id === "sign" && signing.getTarget();
      if (id === "sign" && !dialog.open) return;
      if (field) await signing.fillField(field, { source });
      else {
        const targetWidth = id === "sign" ? Math.min(135, 48 * image.width / image.height) : image.width / 4;
        await annotation.stamps.arm({ source, targetWidth });
        select(id);
      }
      if (dialog.open) dialog.close();
    } catch {
      if (dialog.open) {
        place.disabled = false;
        document.getElementById("help")!.textContent = "Couldn't place the signature. Try again.";
      }
      else tell("Couldn't add the mark. Try again.");
    }
  }
  function sign() {
    if (dialog.open) return;
    document.getElementById("help")!.textContent = "Only the PDF copy keeps your signature.";
    dialog.showModal();
  }
  place.onclick = () => void arm("sign");
  for (const id of ["text", "check", "date", "sign"] as const) {
    const tool = button(id);
    tool.setAttribute("aria-pressed", "false");
    tool.onclick = async () => {
      const cancel = tool.getAttribute("aria-pressed") === "true";
      try { await annotation.text.end(); }
      catch { tell("Couldn't finish the text. Review it before continuing."); return; }
      annotation.selection.clear();
      interaction.activateDefaultTool();
      reset();
      if (cancel) return;
      if (id === "sign") sign();
      else if (id === "text") run("tool:free-text");
      else void arm(id);
    };
  }
  signing.onTargetChanged(() => { if (signing.getTarget()) sign(); });
  interaction.onToolChanged(() => {
    if (annotation.stamps.isArmed()) return;
    reset();
    if (interaction.getActiveTool().id === "free-text") select("text");
  });
  button("undo").onclick = () => run("history:undo");
  api.watch(() => api.commands.canExecute("history:undo"), enabled => { button("undo").disabled = !enabled; }, { immediate: true });
  annotation.onWriteFailed(() => tell("Couldn't apply the change. Review the page before saving."));
  annotation.onCreated(changed);
  annotation.onUpdated(changed);
  annotation.onDeleted(changed);
  api.documents.onPagesChanged(changed);
  api.get("form").onValueChanged(changed);
  // An active form field may not commit until blur. Guard a back gesture while typing, too.
  container.addEventListener("input", event => {
    const field = event.composedPath()[0];
    if (field instanceof HTMLElement && (field.isContentEditable || api.get("form").getFocusedField())) {
      inputRevision++;
      changed();
    }
  });
  api.documents.onUnsavedChangesChanged(event => { if (event.hasUnsavedChanges) changed(); });
  tools.hidden = false;
}

// Module workers cannot start from the opaque origin of a sandboxed frame. The
// portable PDFium worker is self-contained and runs as a classic worker instead.
function pdfWorker() {
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  try { return new Worker(url); }
  finally { URL.revokeObjectURL(url); }
}

function open(bytes: Uint8Array, mobile: boolean, dark: boolean) {
  const blocked = { user: "block", hover: "block", lifecycle: "block" } as const;
  const element = EmbedPDF.init({
    target: container, src: bytes, warnBeforeLeaving: false, touch: mobile, readOnly: true,
    engine: { worker: pdfWorker, encoderWorker: false, signedDocumentPolicy: "protect" },
    commands: [{ id: "annotation:delete", run: async context => {
      if (discard.open) return;
      discard.returnValue = "cancel";
      discard.showModal();
      await new Promise<void>(resolve => discard.addEventListener("close", () => resolve(), { once: true }));
      if (discard.returnValue === "delete") await context.get("annotation").selection.delete({ signal: context.signal });
    } }],
    theme: { preference: dark ? "dark" : "light", accent: dark ? "#eeeeee" : "#171717" },
    features: { documents: false, attachments: false, comments: false, pages: false, "annotations.links": false, "outline.editing": false },
    layout: layout => layout.removeBar(["main", "pager"]).removePanel("signatures").removePanel("stamps"),
    plugins: {
      actions: { openSequence: "off", javascript: { enabled: false }, triggers: { document: false, page: false, annotation: false },
        policy: { uri: blocked, "submit-form": blocked, javascript: blocked, print: blocked } },
      stamp: { standard: false }, signature: { mode: "visual" },
      annotation: {
        afterCreate: { tool: "default", select: true, editText: true },
        tools: [{ id: "free-text", defaults: { fontColor: "#101010", strokeWidth: 0 } }],
      },
      stage: { zoom: { mode: "fit-width" }, scrollBehavior: "instant", padding: { left: 12, right: 12, top: 14, bottom: 14 } },
    },
    onReady(api) {
      api.documents.onOpenFailed(() => fail("Couldn't open the PDF. Open the original in another app."));
      api.documents.onLocked(() => fail("This PDF needs a password. Open the original in another app."));
      api.documents.onOpened(async () => {
        try {
          const signing = api.get("signature"), form = api.get("form");
          await Promise.all([signing.refresh(), form.refresh()]);
          const readOnly = signing.listSignatures().length > 0 || form.getFormKind() === "xfa" || !api.documents.canDownload();
          element.readOnly = readOnly;
          tell(readOnly ? "Read only. Open the original in another app to work with this PDF." : "");
          configure(api, readOnly);
          viewer = api;
          send({ type: "loaded", readOnly });
        } catch {
          fail("Couldn't check this PDF's form or signatures. Open the original in another app.");
        }
      });
    },
  });
}

async function exportCopy(api: Viewer) {
  if (dialog.open || discard.open) return fail("Finish the current action before exporting.");
  if (api.get("annotation").stamps.isArmed()) return fail("Place the mark on the page or cancel it before exporting.");
  busy = true;
  try {
    // A download commits existing edits, which also advances revision. Input typed during the
    // download may still be in a focused field, invisible to the SDK's unsaved-changes flag.
    const target = inputRevision;
    const snapshot = await api.documents.download();
    if (snapshot.byteLength > 128 * 1024 * 1024) return fail("The edited PDF exceeds the 128 MB export limit.");
    const current = target === inputRevision && !api.documents.get()?.hasUnsavedChanges;
    const bytes = current && exported === revision && lastCopy ? lastCopy : snapshot;
    exported = current ? revision : -1;
    lastCopy = current ? bytes : undefined;
    send({ type: "start", size: bytes.length });
    const chunk = 96 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      const part = bytes.subarray(offset, offset + chunk);
      let data = "";
      for (let i = 0; i < part.length; i += 8192) data += String.fromCharCode(...part.subarray(i, i + 8192));
      send({ type: "chunk", data: btoa(data) });
    }
    send({ type: "end" });
  } catch {
    fail("Couldn't export this PDF. Review the edits and try again.");
  } finally {
    busy = false;
  }
}

let input: { bytes: Uint8Array; offset: number; mobile: boolean; dark: boolean } | undefined;
let opened = false;
window.pdfEditor = message => {
  try {
    if (message.type === "open" && !opened && !input && Number.isSafeInteger(message.size) && message.size > 0 && message.size <= 128 * 1024 * 1024) {
      document.documentElement.classList.toggle("dark", message.dark);
      input = { bytes: new Uint8Array(message.size), offset: 0, mobile: message.mobile, dark: message.dark };
    } else if (message.type === "chunk" && input && typeof message.data === "string") {
      const decoded = atob(message.data);
      if (input.offset + decoded.length > input.bytes.length) throw new Error("Invalid PDF size.");
      for (let i = 0; i < decoded.length; i++) input.bytes[input.offset++] = decoded.charCodeAt(i);
    } else if (message.type === "end" && input && input.offset === input.bytes.length) {
      const { bytes, mobile, dark } = input;
      input = undefined;
      opened = true;
      open(bytes, mobile, dark);
    } else if (message.type === "export" && viewer && !busy) {
      void exportCopy(viewer);
    } else if (message.type === "saved") {
      if (exported === revision && !viewer?.documents.get()?.hasUnsavedChanges) {
        dirty = false;
        send({ type: "dirty", dirty: false });
      } else send({ type: "dirty", dirty: true });
    } else throw new Error("Unexpected PDF message.");
  } catch {
    input = undefined;
    fail("Couldn't read the complete PDF. Try opening it again.");
  }
};
if (!window.ReactNativeWebView) window.addEventListener("message", event => {
  if (event.source === window.parent && window.parent !== window) window.pdfEditor(event.data);
});
send({ type: "ready" });

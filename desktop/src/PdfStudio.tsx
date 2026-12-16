// The PDF editor (EmbedPDF, served by botkins-app://pdf-editor/) wherever a PDF opens in the app.
// One host, mounted once (src/app.tsx): it covers the chat's Studio, or is a larger sheet from
// anywhere else. The editor runs in a sandboxed frame; this file reads the file for it, takes its
// exports only when asked, and keeps edits safe from navigation (src/pdfSession.ts holds the rules).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, CircleCheck, FileText, MessageCircle, RotateCw, Share, TriangleAlert, X } from "lucide-react";
import { FrostSheet } from "./FrostSheet";
import { PASTE_MAX_BYTES } from "./pasteAttach";
import {
  acceptPdfChanged, answerPdfConfirm, pdfDraft, pdfKey, closePdf, dismissPdfChanged, editorMessage, fromFrame,
  PdfExport, pdfSlotFor, pdfStore, readPdf, setPdfDirty, type PdfRead, type PdfRequest,
} from "./pdfSession";
import "./pdfstudio.css";

type Action = "save" | "share" | "draft";
type Phase = "reading" | "loading" | "ready" | "error";

/** The editor's name for a copy: main adds "-signed.pdf" itself. */
const signedName = (name: string) => name.replace(/(?:-signed)?\.pdf$/i, "") + "-signed.pdf";

/** The window's PDF editor: nothing until a PDF is opened. `using` names the computer in use, so a read never lands on another one. */
export default function PdfStudioHost({ using }: { using: string }) {
  const snap = useSyncExternalStore(pdfStore.subscribe, pdfStore.get);
  useLayoutEffect(() => {
    if (!snap.dirty) return;
    window.botkins.setPdfDirty(true);
    // A refresh or window close would drop edits that were never saved.
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.botkins.setPdfDirty(false);
    };
  }, [snap.dirty]);
  const { current } = snap;
  if (!current) return null;
  return (
    <>
      <PdfView key={pdfKey(current)} request={current} using={using} dirty={snap.dirty} changed={snap.changed} slots={snap.slots} />
      {snap.confirm && (
        <FrostSheet title="Discard changes?" close={() => answerPdfConfirm(false)}>
          <h3>Discard changes?</h3>
          <p className="pdf-sheet-text">{current.item.name} has edits that aren't saved. Opening {snap.confirm.item.name} drops them.</p>
          <div className="pdf-sheet-buttons">
            <button type="button" className="secondary" autoFocus onClick={() => answerPdfConfirm(false)}>Keep editing</button>
            <button type="button" className="pdf-black" onClick={() => answerPdfConfirm(true)}>Discard changes</button>
          </div>
        </FrostSheet>
      )}
    </>
  );
}

function PdfView({ request, using, dirty, changed, slots }: { request: PdfRequest; using: string; dirty: boolean; changed: PdfRequest | null; slots: number }) {
  const { item, local, chatId } = request;
  const frame = useRef<HTMLIFrameElement>(null);
  const data = useRef<PdfRead | undefined>(undefined);
  const frameReady = useRef(false);
  const sent = useRef(false);
  const pending = useRef<PdfExport | null>(null);
  const afterSave = useRef(false);
  const usingNow = useRef(using);
  usingNow.current = using;
  const mounted = useRef(false);
  const [phase, setPhase] = useState<Phase>("reading");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [saved, setSaved] = useState(false);
  const [asking, setAsking] = useState<"close" | "share" | null>(null);
  const [tries, setTries] = useState(0);
  const [settled, setSettled] = useState(false);
  const slot = request.host === using ? pdfSlotFor(chatId) : undefined;
  const hadSlot = useRef(false);
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number }>();

  const post = (message: unknown) => frame.current?.contentWindow?.postMessage(message, "*");
  const send = () => {
    const bytes = data.current;
    if (!bytes || !frameReady.current || sent.current) return;
    sent.current = true;
    setPhase("loading");
    post({ type: "open", size: bytes.size, dark: document.documentElement.dataset.mode === "dark", mobile: false });
    for (const piece of bytes.pieces) post({ type: "chunk", data: piece });
    post({ type: "end" });
  };

  useEffect(() => {
    let live = true;
    data.current = undefined;
    sent.current = false;
    setPhase("reading");
    setProblem("");
    readPdf(
      (offset, length) => local
        ? window.botkins.previewChatPath(item.path, { offset, length })
        // A file of another computer is never read from this one: the artifact read goes where its id says.
        : window.botkins["artifacts.read"](item.id, { offset, length }),
      { version: item.version, size: item.size, valid: () => live && usingNow.current === request.host },
    ).then((read) => {
      if (!live) return;
      data.current = read;
      send();
    }, (e: unknown) => {
      if (!live) return;
      setProblem(e instanceof Error ? e.message : "Couldn't read this PDF.");
      setPhase("error");
    });
    return () => { live = false; };
  }, [item.id, item.path, item.version, local, request.host, tries]);

  useEffect(() => {
    mounted.current = true;
    const onMessage = (event: MessageEvent) => {
      if (!fromFrame(event, frame.current?.contentWindow)) return;
      const message = editorMessage(event.data);
      const fail = (text: string) => {
        pending.current = null;
        afterSave.current = false;
        setBusy(null);
        setNote(text);
      };
      if (!message) {
        if (pending.current) fail("The PDF export was incomplete. Try again.");
        return;
      }
      switch (message.type) {
        case "ready":
          frameReady.current = true;
          if (sent.current) {
            setProblem("The PDF editor stopped. Reopen the file to continue.");
            setPhase("error");
            return;
          }
          if (data.current) send();
          break;
        case "loaded":
          data.current = undefined;
          setReadOnly(message.readOnly);
          setPhase("ready");
          break;
        case "dirty":
          setPdfDirty(message.dirty);
          if (!message.dirty && afterSave.current) acceptPdfChanged();
          afterSave.current = false;
          if (message.dirty) { setSaved(false); setNote(""); }
          break;
        case "error":
          if (pending.current) fail(message.message);
          else { setProblem(message.message); setPhase("error"); }
          break;
        case "start":
          try { pending.current?.start(message.size); } catch (e) { fail((e as Error).message); }
          break;
        case "chunk":
          try { pending.current?.chunk(message.data); } catch (e) { fail((e as Error).message); }
          break;
        case "end": {
          const exporting = pending.current;
          if (!exporting) break;
          pending.current = null;
          let bytes: Uint8Array;
          try { bytes = exporting.end(); } catch (e) { fail((e as Error).message); break; }
          void deliver(exporting.action, bytes);
          break;
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => { mounted.current = false; window.removeEventListener("message", onMessage); pending.current = null; };
  }, []);

  async function deliver(action: Action, bytes: Uint8Array) {
    try {
      if (action === "draft") {
        if (bytes.length > PASTE_MAX_BYTES) throw new Error("This copy is over 25 MB. Save it first, then attach it with the paperclip.");
        if (request.host !== usingNow.current || !pdfDraft(chatId)) throw new Error("Reopen the original chat to attach this PDF.");
        const file = await window.botkins.savePastedFile({ name: signedName(item.name), type: "application/pdf", bytes });
        if (!mounted.current) return;
        const add = pdfDraft(chatId);
        if (request.host !== usingNow.current || !add) throw new Error("The chat changed. The PDF wasn't attached.");
        add([file]);
        setNote("Added to the draft. Nothing was sent.");
        return;
      }
      const reply = await window.botkins.exportPdf(item.name, bytes, action);
      if (!mounted.current) return;
      if (reply.method !== "saved") afterSave.current = false;
      if (action === "save" && reply.method === "saved") {
        post({ type: "saved" });
        setSaved(true);
        setNote("");
      } else if (reply.method === "reveal") setNote("Copy shown in its folder.");
      else if (reply.method === "mail") setNote("Opened in your mail app.");
    } catch (e) {
      afterSave.current = false;
      if (mounted.current) setNote(e instanceof Error ? e.message : "Couldn't export this PDF.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  const ask = (action: Action) => {
    if (phase !== "ready" || readOnly || pending.current || busy) return;
    pending.current = new PdfExport(action);
    setBusy(action);
    setNote("");
    post({ type: "export" });
  };

  const close = () => { if (!busy) dirty ? setAsking("close") : closePdf(); };
  const elsewhere = using !== "local" || item.id.startsWith("rh~");
  const external = () => {
    if (using !== request.host) return setNote("Switch back to the original computer to open this PDF.");
    const work = elsewhere ? window.botkins.artifactCopy(item.id, "open") : window.botkins.openChatPath(item.path, "open");
    void work.catch((e) => setNote(e instanceof Error ? e.message : String(e)));
  };

  // Over the chat's Studio, kept in line with it; a Studio that goes away takes a clean editor with it.
  useLayoutEffect(() => {
    if (!slot) {
      setRect(undefined);
      return;
    }
    const measure = () => {
      const box = slot.getBoundingClientRect();
      setRect({ left: box.left, top: box.top, width: Math.min(box.width, innerWidth - box.left), height: Math.min(box.height, innerHeight - box.top) });
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(slot);
    if (slot.parentElement) watch.observe(slot.parentElement);
    window.addEventListener("resize", measure);
    return () => { watch.disconnect(); window.removeEventListener("resize", measure); };
  }, [slot, slots]);
  useEffect(() => {
    if (slot) hadSlot.current = true;
    else if (hadSlot.current && !dirty && !busy) closePdf();
  }, [slot, dirty, busy]);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(true), 700);
    return () => window.clearTimeout(timer);
  }, []);

  const studio = !!slot && !!rect;
  const waiting = !!chatId && !slot && !settled;
  const status = busy ? "Preparing a copy…"
    : dirty ? "Unsaved changes"
    : saved ? "Copy saved"
    : phase === "ready" ? (readOnly ? "Read only" : "PDF")
    : phase === "error" ? "Couldn't open"
    : "Opening…";
  const canExport = phase === "ready" && !readOnly && !busy;
  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof Element && event.target.closest("dialog, [role=menu]"))) return;
    event.preventDefault();
    close();
  }, [dirty, busy]);

  const body = (
    <section
      className={"pdf-studio" + (studio ? " in-studio" : " as-sheet")}
      style={studio ? rect : undefined}
      hidden={waiting}
      role={studio ? "region" : "dialog"}
      aria-modal={studio ? undefined : true}
      aria-label={"PDF editor, " + item.name}
      onKeyDown={onKeyDown}
    >
      <header className="pdf-bar">
        <button type="button" className="pdf-icon" aria-label={"Close " + item.name} title="Close" onClick={close} disabled={!!busy}>
          {studio ? <ArrowLeft size={17} aria-hidden="true" /> : <X size={17} aria-hidden="true" />}
        </button>
        <FileText size={18} aria-hidden="true" className="pdf-file-icon" />
        <div className="pdf-name">
          <strong title={item.path}>{item.name}</strong>
          <small role="status" className={saved && !dirty ? "done" : undefined}>
            {saved && !dirty && <CircleCheck size={12} aria-hidden="true" />}{status}
          </small>
        </div>
        <button type="button" className="pdf-plain" title="Share" disabled={!canExport} onClick={() => setAsking("share")}>
          <Share size={16} aria-hidden="true" /><span>Share</span>
        </button>
        <button type="button" className="pdf-black" disabled={!canExport} onClick={() => ask("save")}>Save a copy</button>
      </header>
      {note && <p className="pdf-note" role="status">{note}<button type="button" aria-label="Dismiss" onClick={() => setNote("")}><X size={12} aria-hidden="true" /></button></p>}
      <div className="pdf-stage">
        <iframe
          key={tries}
          ref={frame}
          title={"PDF editor: " + item.name}
          sandbox="allow-scripts"
          src="botkins-app://pdf-editor/"
          className={phase === "ready" || phase === "loading" ? undefined : "waiting"}
        />
        {(phase === "reading" || phase === "loading") && <p className="pdf-loading" role="status">Opening {item.name}…</p>}
        {phase === "error" && (
          <div className="pdf-error" role="alert">
            <TriangleAlert size={18} aria-hidden="true" />
            <p>{problem || "Couldn't open this PDF."}</p>
            <div className="pdf-sheet-buttons">
              <button type="button" className="secondary" onClick={() => { frameReady.current = false; setTries((n) => n + 1); }}>
                <RotateCw size={13} aria-hidden="true" /> Try again
              </button>
              <button type="button" className="secondary" onClick={external}>Open in default app</button>
            </div>
          </div>
        )}
        {readOnly && phase === "ready" && (
          <p className="pdf-readonly">This PDF can't be edited here. <button type="button" className="pdf-link" onClick={external}>Open in default app</button></p>
        )}
      </div>
    </section>
  );

  return (
    <>
      {createPortal(<div className={studio ? "pdf-docked" : "pdf-scrim"} hidden={waiting}>{body}</div>, document.body)}
      {asking === "close" && (
        <FrostSheet title="Discard changes?" close={() => setAsking(null)}>
          <h3>Close without saving?</h3>
          <p className="pdf-sheet-text">{item.name} has edits that aren't saved. Save a copy first to keep them.</p>
          <div className="pdf-sheet-buttons">
            <button type="button" className="secondary" autoFocus onClick={() => setAsking(null)}>Keep editing</button>
            <button type="button" className="pdf-black" onClick={() => { setAsking(null); closePdf(); }}>Discard changes</button>
          </div>
        </FrostSheet>
      )}
      {asking === "share" && (
        <FrostSheet title="Share a copy" close={() => setAsking(null)}>
          <h3>Share a copy</h3>
          <div className="pdf-share-file"><FileText size={20} aria-hidden="true" /><div><strong>{signedName(item.name)}</strong><small>Includes your latest edits</small></div></div>
          <button type="button" className="pdf-choice" autoFocus onClick={() => { setAsking(null); ask("share"); }}>
            <Share size={18} aria-hidden="true" /><span><strong>Share with another app</strong><small>Choose where to send the PDF.</small></span>
          </button>
          {request.host === using && pdfDraft(chatId) && (
            <button type="button" className="pdf-choice" onClick={() => { setAsking(null); ask("draft"); }}>
              <MessageCircle size={18} aria-hidden="true" /><span><strong>Add to draft</strong><small>Attach to this chat's message without sending.</small></span>
            </button>
          )}
        </FrostSheet>
      )}
      {changed && (
        <FrostSheet title="A newer PDF is available" close={dismissPdfChanged}>
          <h3>A newer PDF is available</h3>
          <p className="pdf-sheet-text">{item.name} changed on the computer. Your edits are still here. Save a copy before opening the new version.</p>
          <div className="pdf-sheet-buttons">
            <button type="button" className="secondary" autoFocus onClick={dismissPdfChanged}>Keep editing</button>
            <button type="button" className="pdf-black" disabled={!canExport} onClick={() => { ask("save"); afterSave.current = !!pending.current; }}>Save a copy</button>
          </div>
        </FrostSheet>
      )}
    </>
  );
}

"use dom";

import { Editor } from "@tiptap/core";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { useDOMImperativeHandle, type DOMProps } from "expo/dom";
import { useEffect, useMemo, useRef, type Ref } from "react";
import { needsMarkdownSource } from "../../../../desktop/src/shared/markdownFile";

export type DocumentHandle = { save: () => void; download: () => void; close: () => void };
type Props = {
  ref: Ref<DocumentHandle>;
  source: string;
  onDraft: (markdown: string | null) => Promise<void>;
  section: number;
  editing: boolean;
  saving: boolean;
  fontSize: number;
  dark: boolean;
  label?: string;
  allowEmpty?: boolean;
  onReady: () => Promise<void>;
  onRequest: (action: string, markdown: string, dirty: boolean) => Promise<void>;
  onError: () => Promise<void>;
  dom?: DOMProps;
};

export default function PlanDocument({ ref, source, section, editing, saving, dark, fontSize, label = "Plan", allowEmpty, onDraft, onReady, onRequest, onError }: Props) {
  const { markdown, recovery } = useMemo(() => JSON.parse(decodeURIComponent(source)) as { markdown: string; recovery?: string }, [source]);
  const mount = useRef<HTMLDivElement>(null);
  const raw = useRef<HTMLTextAreaElement>(null);
  const crlf = useMemo(() => markdown.includes("\r\n"), [markdown]);
  const sourceText = (value: string) => crlf ? value.replace(/\r?\n/g, "\r\n") : value;
  const sourceEdit = useMemo(() => allowEmpty && needsMarkdownSource(label, markdown), [allowEmpty, label, markdown]);
  const editor = useRef<Editor | null>(null);
  const initial = useRef("");
  const callbacks = useRef({ onDraft, onReady, onRequest, onError });
  callbacks.current = { onDraft, onReady, onRequest, onError };
  useEffect(() => {
    if (!mount.current) { void callbacks.current.onError(); return; }
    const element = mount.current;
    let instance: Editor;
    try {
      instance = new Editor({
        element, content: markdown, contentType: "markdown", editable: false,
        extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: false } }), Markdown, TaskItem.configure({ nested: true }), TaskList, TableKit],
        editorProps: { attributes: { "aria-label": `${label} document` }, handleClick: (_, __, event) => {
          if (event.target instanceof Element && event.target.closest("a")) { event.preventDefault(); return true; }
          return false;
        } },
      });
      editor.current = instance;
      initial.current = instance.getMarkdown();
      if (recovery !== undefined) instance.commands.setContent(recovery, { contentType: "markdown", emitUpdate: false });
      if (!allowEmpty && !instance.getText().trim()) throw new Error("Empty plan");
      instance.on("update", ({ transaction }) => {
        if (!transaction.docChanged) return;
        const text = instance.getMarkdown();
        void callbacks.current.onDraft(text === initial.current ? null : text);
      });
      if (section >= 0) element.querySelectorAll("h2")[section]?.scrollIntoView({ block: "start" });
      void callbacks.current.onReady();
    } catch {
      editor.current?.destroy();
      editor.current = null;
      void callbacks.current.onError();
      return;
    }
    return () => { editor.current = null; instance.destroy(); };
  }, [markdown, recovery, section, label, allowEmpty]);
  useEffect(() => { editor.current?.setEditable(editing && !saving, false); }, [editing, saving, markdown, recovery, section]);
  useDOMImperativeHandle(ref, () => {
    function send(action: string) {
      if (raw.current) {
        const text = sourceText(raw.current.value);
        void callbacks.current.onRequest(action, text, text !== markdown);
        return;
      }
      const text = editor.current?.getMarkdown();
      const dirty = text !== undefined && text !== initial.current;
      void callbacks.current.onRequest(action, dirty ? text : markdown, dirty);
    }
    return { save: () => send("save"), download: () => send("download"), close: () => send("close") };
  }, [markdown]);
  const tools = [
    ["Bold", <b>B</b>, () => editor.current?.chain().focus().toggleBold().run()],
    ["Italic", <i>I</i>, () => editor.current?.chain().focus().toggleItalic().run()],
    ["Heading", "H₂", () => editor.current?.chain().focus().toggleHeading({ level: 2 }).run()],
    ["Bulleted list", "• ≡", () => editor.current?.chain().focus().toggleBulletList().run()],
    ["Numbered list", "1.", () => editor.current?.chain().focus().toggleOrderedList().run()],
    ["Undo", "↶", () => editor.current?.chain().focus().undo().run()],
    ["Redo", "↷", () => editor.current?.chain().focus().redo().run()],
  ] as const;
  return <main style={{ colorScheme: dark ? "dark" : "light", fontSize }}>
    <style>{`
      html, body { margin:0; padding:0; font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif }
      main { background:Canvas; color:CanvasText; min-height:100dvh; line-height:1.6 }
      .tiptap { max-width:44rem; margin:auto; outline:none; padding:1rem 1.35rem 4rem; overflow-wrap:anywhere }
      .tiptap > :first-child { margin-top:0 } h1,h2,h3 { letter-spacing:-.035em; line-height:1.2; margin:1.35em 0 .5em; scroll-margin-top:1em }
      h1 { font-size:2em } h2 { font-size:1.38em } p { margin:.6em 0 } ul,ol { padding-left:1.35em }
      pre { overflow:auto; padding:.8em; border-radius:12px; white-space:pre-wrap } code,pre,th { background:#8282891c }
      blockquote { margin:1em 0; padding-left:.85em; border-left:3px solid #82828960 } a { color:inherit }
      table { border-collapse:collapse; width:100%; table-layout:fixed } td,th { padding:.4em; border:1px solid #82828970 }
      ul[data-type=taskList] { list-style:none; padding:0 } ul[data-type=taskList] li { display:flex; align-items:baseline; gap:.4em }
      nav { display:flex; position:sticky; top:0; z-index:1; padding:3px; background:Canvas; justify-content:center; border-bottom:1px solid #82828940 }
      button { border:0; background:none; color:CanvasText; font:600 17px/1 system-ui; flex:1; max-width:55px; min-height:44px; touch-action:manipulation }
      button:active { opacity:.55 }
    `}</style>
    {editing && sourceEdit ? <textarea ref={raw} aria-label="Edit Markdown source" defaultValue={recovery ?? markdown} readOnly={saving}
      style={{ boxSizing: "border-box", display: "block", width: "100%", height: "100dvh", padding: "1rem", border: 0, fontSize, fontFamily: "monospace", background: "Canvas", color: "CanvasText" }}
      onChange={e => {
        const text = sourceText(e.target.value);
        void onDraft(text === markdown ? null : text);
      }} />
      : editing && <nav aria-label="Format text">{tools.map(([label, child, run]) => <button key={label} aria-label={label} disabled={saving} onMouseDown={e => e.preventDefault()} onClick={run}>{child}</button>)}</nav>}
    <div ref={mount} hidden={editing && sourceEdit} />
  </main>;
}

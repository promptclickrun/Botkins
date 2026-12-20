// Text from a bot or a person, rendered as GitHub-flavored Markdown: tables, task lists,
// strikethrough, footnotes, callouts and highlighted code with a Copy button.
// Raw HTML in the text is never rendered. Links open in the browser. The page loads nothing
// remote, so an image shows as a link to it.
import { Fragment, createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, Image as ImageIcon, Info, Lightbulb, MessageSquareWarning, OctagonAlert, TriangleAlert } from "lucide-react";
import { promptPreview } from "./shared/authoring";
import "./markdown.css";
import { ChatFileContext, FileLink, pathMarkup, useChatFiles, type ChatFiles } from "./ChatFileLink";
import { ChatMedia, ChatMediaGallery } from "./ChatMedia";
import { mentionMarkup, splitMentions } from "./mentionTags";
import { MentionContext, MentionTag, type MentionDirectory } from "./PersonBadge";

const api = window.botkins;

const CALLOUTS = {
  note: ["Note", Info],
  tip: ["Tip", Lightbulb],
  important: ["Important", MessageSquareWarning],
  warning: ["Warning", TriangleAlert],
  caution: ["Caution", OctagonAlert],
} as const;
type Callout = keyof typeof CALLOUTS;

type Node = { type: string; value?: string; tagName?: string; children?: Node[]; data?: Record<string, unknown>; properties?: Record<string, unknown>; position?: { start: { offset?: number }; end: { offset?: number } } };

/** GitHub alerts: a quote that starts with [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION]. */
function remarkCallouts() {
  const walk = (node: Node) => {
    for (const child of node.children ?? []) walk(child);
    if (node.type !== "blockquote") return;
    const first = node.children?.[0];
    const text = first?.type === "paragraph" ? first.children?.[0] : undefined;
    const match = text?.type === "text" ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(text.value ?? "") : null;
    if (!first || !text || !match) return;
    text.value = (text.value ?? "").slice(match[0].length);
    if (!text.value) first.children!.shift();
    if (!first.children!.length) node.children!.shift();
    node.data = { ...node.data, hProperties: { "data-callout": match[1].toLowerCase() } };
  };
  return (tree: Node) => walk(tree);
}

/** The text inside a rendered element, for Copy. */
const textOf = (node?: Node): string => (node ? (node.value ?? (node.children ?? []).map(textOf).join("")) : "");

function CodeBlock({ node, children }: { node?: Node; children?: ReactNode }) {
  const code = node?.children?.find((c) => c.type === "element" && c.tagName === "code");
  const classes = ([] as unknown[]).concat(code?.properties?.className ?? []).map(String);
  const language = classes.find((c) => c.startsWith("language-"))?.slice(9) ?? "";
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>(undefined);
  const { found } = useContext(ChatFileContext);
  const codeText = textOf(code ?? node).replace(/\n$/, "");
  const start = node?.position?.start.offset ?? -1;
  const end = node?.position?.end.offset ?? -1;
  const blockPaths = new Map(found.flatMap((span, index) => span.start >= start && span.end <= end ? [[span.path, index] as const] : []));
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{language || "text"}</span>
        <button
          type="button"
          aria-label={copied ? "Copied" : "Copy code"}
          onClick={() =>
            void api
              .copyText(textOf(code ?? node).replace(/\n$/, ""))
              .then(() => {
                setCopied(true);
                window.clearTimeout(timer.current);
                timer.current = window.setTimeout(() => setCopied(false), 1600);
              })
              .catch(() => {})
          }
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre>{blockPaths.size ? <code>{codeText.split("\n").map((line, index) => {
        const trimmed = line.trim();
        const quoted = /^(['"`]).+\1$/.test(trimmed);
        const value = quoted ? trimmed.slice(1, -1) : trimmed;
        const position = blockPaths.get(value);
        const at = line.indexOf(value);
        return <Fragment key={index}>{index > 0 && "\n"}{position === undefined ? line : <>
          {line.slice(0, at)}<FileLink index={position}>{value}</FileLink>{line.slice(at + value.length)}
        </>}</Fragment>;
      })}</code> : children}</pre>
    </div>
  );
}

/** The web address in a link or image target, if it is one. */
const web = (href: unknown) => (typeof href === "string" && /^https?:\/\//i.test(href) ? href : undefined);
const open = (href: string) => (e: { preventDefault(): void; stopPropagation(): void }) => {
  e.preventDefault();
  e.stopPropagation();
  void api.openLink(href);
};
/** True inside a link. An image there is part of that link, not a second link of its own. */
const InLink = createContext(false);


/** A link in the text: web addresses open in the browser; a footnote link moves within the text. */
function Anchor({ href, children }: { href?: string; children?: ReactNode }) {
  const url = web(href);
  if (url)
    return (
      <a href={url} title={url} onClick={open(url)}>
        <InLink.Provider value>{children}</InLink.Provider>
      </a>
    );
  // A footnote's link moves to its note (or back) inside the same message.
  if (typeof href === "string" && href.startsWith("#") && href.length > 1)
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          const target = e.currentTarget.closest(".md")?.querySelector("#" + CSS.escape(href.slice(1)));
          target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }}
      >
        {children}
      </a>
    );
  return <span>{children}</span>;
}

/** An image is never loaded. It shows as a link to the picture, or as a label when it sits inside a link. */
function Picture({ src, alt }: { src?: unknown; alt?: string }) {
  const inLink = useContext(InLink);
  const url = web(src);
  if (url && !inLink)
    return (
      <a className="md-image" href={url} title={url} onClick={open(url)}>
        <ImageIcon size={13} aria-hidden="true" />
        {alt || "Image"}
      </a>
    );
  if (!url && !alt) return null;
  return (
    <span className="md-image">
      {url && <ImageIcon size={13} aria-hidden="true" />}
      {alt || "Image"}
    </span>
  );
}

const components: Components = {
  a: Anchor,
  img: ({ src, alt }) => <Picture src={src} alt={alt} />,
  pre: ({ node, children }) => <CodeBlock node={node as Node | undefined}>{children}</CodeBlock>,
  div: ({ node, children, ...props }) => {
    const gallery = node?.properties?.["data-chat-gallery"] ?? node?.properties?.dataChatGallery;
    if (gallery != null) {
      const indices = String(gallery).split(",").map(Number).filter((n) => Number.isFinite(n));
      return <ChatMediaGallery indices={indices} />;
    }
    return <div {...props}>{children}</div>;
  },
  span: ({ node, children, ...props }) => {
    const marker = node?.properties?.["data-chat-file"] ?? node?.properties?.dataChatFile;
    if (marker != null) return <FileLink index={Number(marker)}>{children}</FileLink>;
    const media = node?.properties?.["data-chat-media"] ?? node?.properties?.dataChatMedia;
    if (media != null) return <ChatMedia index={Number(media)} />;
    const mention = node?.properties?.["data-mention"] ?? node?.properties?.dataMention;
    if (mention != null) return <MentionTag id={String(mention)}>{children}</MentionTag>;
    return <span {...props}>{children}</span>;
  },
  table: ({ node: _node, ...props }) => (
    <div className="md-table">
      <table {...props} />
    </div>
  ),
  blockquote: ({ node: _node, children, ...props }) => {
    const kind = (props as Record<string, unknown>)["data-callout"] as Callout | undefined;
    if (!kind || !CALLOUTS[kind]) return <blockquote>{children}</blockquote>;
    const [label, Icon] = CALLOUTS[kind];
    return (
      <div className={"md-callout md-callout-" + kind} role="note">
        <p className="md-callout-title">
          <Icon size={14} aria-hidden="true" />
          {label}
        </p>
        {children}
      </div>
    );
  },
};
// One tilde is everyday writing ("~5 minutes"); only "~~text~~" strikes text out.
const remarkPlugins: Options["remarkPlugins"] = [[remarkGfm, { singleTilde: false }], remarkCallouts];
// Code is colored only when its block names a language.
const rehypePlugins: Options["rehypePlugins"] = [[rehypeHighlight, { detect: false }]];

/** The Markdown rules the app reads text with, for other renderings of the same text (the wiki's export). */
export const markdownRules = { remarkPlugins, rehypePlugins, callouts: CALLOUTS };

/** Draws a link that is neither a web address nor a place in the same text, such as a wiki page's path. */
export type LinkRenderer = (href: string, children: ReactNode) => ReactNode;

/**
 * The Markdown of `text` as the page's elements, with no box around them: the rows of a box that
 * other blocks share (a reply that is still arriving, see src/StreamingText.tsx) sit side by side.
 * Unchanged text is not parsed again when what is around it updates.
 */
export const RichBody = memo(function RichBody({ text, link, files, mentions }: { text: string; link?: LinkRenderer; files?: ChatFiles; mentions?: MentionDirectory }) {
  const found = useChatFiles(text, files);
  // "@Name" becomes a tag after the file links are found: those go by where each word stands in the text.
  const tags = !!mentions?.names.length && text.includes("@");
  const plugins = useMemo<Options["remarkPlugins"]>(() => found.length || tags
    ? [...remarkPlugins!, ...(found.length ? [pathMarkup(text, found)] : []), ...(tags ? [mentionMarkup(mentions!.names)] : [])]
    : remarkPlugins, [text, found, tags, mentions]);
  const own = useMemo<Components | undefined>(() => link ? {
    ...components,
    a: (props) => {
      const href = props.href;
      if (!href || web(href) || href.startsWith("#")) return <Anchor {...props} />;
      return <InLink.Provider value>{link(href, props.children)}</InLink.Provider>;
    },
  } : undefined, [link]);
  const body = (
    <ChatFileContext.Provider value={{ files, found }}>
      <Markdown components={own ?? components} remarkPlugins={plugins} rehypePlugins={rehypePlugins}>{text}</Markdown>
    </ChatFileContext.Provider>
  );
  return tags ? <MentionContext.Provider value={mentions!}>{body}</MentionContext.Provider> : body;
});

/**
 * Markdown text. Unchanged text is not parsed again when the chat around it updates.
 * `link` draws links to other places in the app (the Wiki uses it for its pages); without it, as in
 * chats, such a link is plain text.
 */
export const RichText = memo(function RichText({ text, link, files, mentions }: { text: string; link?: LinkRenderer; files?: ChatFiles; mentions?: MentionDirectory }) {
  return <div className="md"><RichBody text={text} link={link} files={files} mentions={mentions} /></div>;
});

type UserTextProps = { text: string; files?: ChatFiles; mentions?: MentionDirectory; plain?: boolean };

// The plain preference keeps the literal source, including URL destinations.
// Resolve only paths already checked by ChatFileContext, just like RichBody.
function PlainUserText({ text, files, mentions }: UserTextProps) {
  const found = useChatFiles(text, files);
  const children: ReactNode[] = [];
  function add(part: string) {
    for (const word of part.split(/(https?:\/\/[^\s<>]+[^\s<>.,;:!?'")\]])/g)) {
      if (web(word)) children.push(<Anchor key={children.length} href={word}>{word}</Anchor>);
      else for (const piece of splitMentions(word, mentions?.names ?? [])) {
        children.push(typeof piece === "string" ? piece : <MentionTag key={children.length} id={piece.key}>{piece.text}</MentionTag>);
      }
    }
  }
  let offset = 0;
  found.forEach(({ start, end }, index) => {
    if (start < offset) return;
    add(text.slice(offset, start));
    children.push(<FileLink key={children.length} index={index}>{text.slice(start, end)}</FileLink>);
    offset = end;
  });
  add(text.slice(offset));
  return (
    <ChatFileContext.Provider value={{ files, found }}>
      <MentionContext.Provider value={mentions ?? null}>
        <div className="md" style={{ whiteSpace: "pre-wrap" }}>{children}</div>
      </MentionContext.Provider>
    </ChatFileContext.Provider>
  );
}

/** Keep a long prompt compact until its reader expands it. The owning
 * article always has the original text for Edit and Copy. */
export function UserText({ text, files, mentions, plain }: UserTextProps) {
  const [expanded, setExpanded] = useState(false);
  const preview = promptPreview(text);
  const Body = plain ? PlainUserText : RichText;
  const shown = !expanded && preview !== null ? preview : text;
  return <>
    <Body text={shown} files={files} mentions={mentions} />
    {preview !== null && <button type="button" className="expand-prompt" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show less" : "Show more"}
    </button>}
  </>;
}

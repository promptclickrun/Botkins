// A message's text as elements. Everything is written as text, never as HTML, and a link is http or https only: what
// people and bots wrote is not trusted here, and this page has the guest's session.

const make = (tag: string, className = "", text?: string) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** An address as the browser reads it, or null: never another scheme, nor one with a name before the host. */
export function safeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|\[([^\]\n]{1,300})\]\(([^)\s]{1,2000})\)|(https?:\/\/[^\s<>"')\]]+)/g;
function inline(into: HTMLElement, text: string) {
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    into.append(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) into.append(make("code", "", m[1].slice(1, -1)));
    else if (m[2]) into.append(make("strong", "", m[2].slice(2, -2)));
    else if (m[3]) into.append(make("em", "", m[3].slice(1, -1)));
    else {
      const url = safeUrl(m[5] ?? m[6]!);
      if (!url) {
        into.append(m[0]);
        continue;
      }
      const link = make("a", "", m[4] ?? m[6]) as HTMLAnchorElement;
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      link.title = url;
      into.append(link);
    }
  }
  into.append(text.slice(at));
}

export function rich(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = text.split("\n");
  let list: HTMLElement | null = null;
  let para: HTMLElement | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```/.test(line);
    if (fence) {
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i]!);
      const pre = make("pre");
      pre.tabIndex = 0; // it scrolls sideways, also from a keyboard
      pre.append(make("code", "", code.join("\n")));
      out.append(pre);
      list = para = null;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^\s*(?:([-*+])|(\d{1,4})[.)])\s+(.*)$/.exec(line);
    if (heading) {
      const node = make(heading[1]!.length < 3 ? "h3" : "h4");
      inline(node, heading[2]!);
      out.append(node);
      list = para = null;
    } else if (item) {
      const tag = item[1] ? "UL" : "OL";
      if (list?.tagName !== tag) {
        list = make(tag);
        if (item[2] && item[2] !== "1") (list as HTMLOListElement).start = Number(item[2]);
        out.append(list);
      }
      const node = make("li");
      inline(node, item[3]!);
      list.append(node);
      para = null;
    } else if (!line.trim()) list = para = null;
    else {
      if (para) para.append(make("br"));
      else out.append((para = make("p")));
      inline(para, line);
      list = null;
    }
  }
  return out;
}

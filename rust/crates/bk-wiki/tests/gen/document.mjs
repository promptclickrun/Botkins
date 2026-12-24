// The wiki's HTML export, laid out by the window's own code (desktop/src/wikiExportDoc.tsx, as compiled
// into the main process): each case is one export and the whole document it gave.
// Run from rust/crates/bk-wiki with: TZ=America/New_York LC_ALL=en_US.UTF-8 node tests/gen/document.mjs
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportDocument } from "../../../../../desktop/desktop/generated/wiki-export-doc.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const seed = (name) => readFileSync(join(here, "../src/wiki/seed", name), "utf8");

const page = (path, title, content, section = path.includes("/") ? path.split("/")[0] : "") => ({ path, title, section, content });

/** Pages made from a list of texts, named n1.md, n2.md, … */
const numbered = (folder, texts) => texts.map((content, i) => page(`${folder}/n${i + 1}.md`, `${folder} ${i + 1}`, content));

const wiki = [
  page("WIKI.md", "Wiki guide", seed("WIKI.md")),
  page("goals.md", "Goals", seed("goals.md")),
  page("meetings.md", "Meetings", seed("meetings.md")),
  page("people.md", "People", seed("people.md")),
  page("playbooks.md", "Playbooks", seed("playbooks.md")),
  page("projects.md", "Projects", seed("projects.md")),
];

const linked = [
  page("goals/acme-corp.md", "Acme Corporation", `# Acme Corporation

Makes anvils. **Renewal** is in [March](https://example.com "The plan").

## Goals

| Goal | Owner | Target |
|------|:-----:|-------:|
| Cut churn | [Jo](../people/jo.md) | 2% |
| Grow \\| keep | [Sam](/people/sam.md#notes) | \`a \\| b\` |

- [ ] Ship the portal ([Portal](../projects/portal.md))
- [x] Name an owner
`),
  page("people/jo.md", "Jo", `# Jo

Buyer at [Acme](../goals/acme-corp.md). Works with [Sam](sam.md), [Sam again](people/sam) and
[Sam, loudly](./SAM.MD). See [the top](/goals/acme-corp.md?x=1#goals), [gone](missing.md),
[out](../../etc/passwd), [dot](./../goals/acme-corp.md), [rooted](/GOALS/Acme-Corp), [host](//example.com/a),
[anchor](#jo), [empty](), [only hash](#), [spaced](<../topics/two words.md>), [encoded](../topics/two%20words.md),
[accent](../topics/caf%C3%A9.md), [decomposed](../topics/café.md), [reserved](../topics/a%2Fb.md), [bad](../topics/%zz.md),
[folder](../topics/), [image file](../topics/logo.png), [me](jo.md), [dir](.).
`),
  page("people/sam.md", "Sam \"the\" <owner>", `Sam's page has no heading of its own.

[web](HTTP://EXAMPLE.COM/A) [mail](MAILTO:a@b.co) [secure](https://example.com/a?b=c&d=e#f) [ftp](ftp://example.com)
[tel](tel:123) [js](javascript:alert(1)) [data](data:text/html,x) [irc](irc://x) [xmpp](xmpp:a@b) [custom](a:b)
[query](?a:b) [frag](#a:b) [slash](a/b:c) [unicode](https://example.com/café?q=ü ) [percent](https://example.com/100%) [kept](https://example.com/%20%zz)
[brackets](https://example.com/a(b)c) [angle](<https://example.com/a b>) [quote](https://example.com/"x") [amp](https://example.com/?a=1&amp;b=2)
`),
  page("projects/portal.md", "Portal", `
# Portal

Serves [[Cut churn]] for [[topics/acme|the topic]]. Owner: [[Sam Lee]].

\`\`\`
[[Not a link]] [x](topics/acme.md)
\`\`\`
`),
  page("topics/two words.md", "Two words", "# Two words\n\n[back](../people/jo.md)\n"),
  page("topics/café.md", "Café ☕", "#  Café\n\nA [link to the portal](../projects/portal.md \"t\") and [nested [brackets]](../projects/portal.md).\n"),
  page("index of things.md", "Index", "## Not a top heading\n\n[portal](projects/portal) [two](<topics/two words>)\n", ""),
  page("Odd__Name!!.md", "---", "#no space\n\ntext\n", ""),
];

const blocks = numbered("blocks", [
  `Setext one
===

Setext *two*
---

# Closed heading ###
## With \`code\` and [link](https://a.co)
### 
####### seven
#
---
***
_ _ _
`,
  `- one
- two
  - nested a
    1. deep
    2. deeper

       with a paragraph
  - nested b
- three

* loose one

* loose two

+ plus
1) paren
2) paren two

7. starts at seven
8. eight

0. zero
1. one

- a
lazy line
- b

  c
- d
-
- > quoted in item
- \`\`\`
  code in item
  \`\`\`
- # heading in item
`,
  `1. [ ] ordered task
2. [x] done
3. [X] also done
4. not a task
5. [ ]
6. [x]no space
7. [y] not a task

- [ ] *emphasis* first
- [x] [link](https://a.co) first

  second paragraph

- [ ] > not a quote
- [x] - not a list
- [ ]	tabbed
`,
  `> [!NOTE]
> A note.

> [!TIP]
> A tip with **bold**.
>
> - and a list

> [!important]
> Lower case.

> [!WARNING]   
> Trailing spaces.

> [!CAUTION]
> \`\`\`sh
> rm -rf /
> \`\`\`
`,
  `> [!NOTE] on the same line stays

> [!NOTE] **bold** after the marker

> [!BOGUS]
> Unknown kind.

> [!NOTE]

> [!TIP]\\
> after a hard break

> [!NOTE]
>
> a new paragraph

> > [!WARNING]
> > nested callout

> text first
> [!NOTE]

- > [!IMPORTANT]
  > in a list

> [!note]
# not in the quote

> *[!NOTE]*
> emphasised marker

> \\[!NOTE]
> escaped

> [!NOTE](https://a.co)

> # [!NOTE]
`,
  `> quote
lazy continuation
> - list in quote
>   continued
>
> \`\`\`
> code
> \`\`\`

> one

> two
>> three
> > > four
`,
  `Line with two spaces  
next, backslash\\
next, soft   
   indented continuation\\
   and after a break.
\tTabbed continuation.

trailing backslash at the end\\

    indented code
    second line

    after blank

\ttab code

---
title: not front matter
---
`,
  `Windows\r
line endings\r
\r
- a\r
- b\r
\r
| h |\r
|---|\r
| c |\r
`,
  "",
  "   \n\n\t\n",
  "\n\n   # Indented heading starts the page\n\nbody\n",
  "#\tTab heading\n",
  "text before\n\n# Later heading\n",
  "#\n\ntitle only hash\n",
  "## #1 priority\n\n# #tag\n\n## ##x##\n\n### # spaced\n",
  "- tight\n\n\n1. after two empty lines\n2. tight too\n\n- [ ] then tasks\n",
  "- a\n  - b\n\n- c\n\n> - quoted\n>\n> - loose\n\n- <b>\n- tight\n",
  "- x\n\n\t<\n\ny\n",
  "> [!NOTE]\r\n> Windows callout\r\n",
]);

const tables = numbered("tables", [
  `| a | b |
|---|---|
| 1 |
| 1 | 2 | 3 |
|   |   |
| \\\\ | \\| |
| <br> | **bold** and *em* and ~~del~~ |
text row without pipe

| not | a table |

a | b
:-: | --:
c | d
- list ends it
`,
  `| only header |
|-------------|

|x|
|-|
|y|
> quote ends it

| a | b |
|---|
| not a table |

Paragraph first
| h1 | h2 |
| -- | -- |
| v1 | v2 |
\`\`\`
fence ends it
\`\`\`
`,
  `| Link | Image | Code |
|:-----|:------|:-----|
| [a \\| b](https://a.co/x\\|y) | ![i \\| j](x.png) | \`x \\|\\| y\` |
| https://a.co | www.a.co | a@b.co |
| footnote[^t] | :smile: | 🎉 |

[^t]: In a table.
`,
]);

// Rows written without their outer pipes, starting with what the parser stumbles on.
const bare = numbered("bare", [
  "item | price\n--- | ---\nint | 4\neggs | 2\nplain | 1\n**bold** | _x_\n`c` | ~~d~~\n",
  "Some words\n**Name** | Value\n:-- | --:\n#1 | $5\n{id} | ~3\n\nafter\n",
  "> id | x\n> -- | --\n> in | quote\n\n- item | a\n  ---- | -\n  each | b\n",
  "| Module | Size |\n| --- | --- |\nindex.js | 1\nexports | 2 |\n* a list ends it\n",
  "```\nitem | price\n--- | ---\n```\n\n    index | code\n    --- | ---\n\nif a | b | c\n--- | ---\n",
]);

const inlines = numbered("inlines", [
  `*em* **strong** ***both*** __also__ _too_ ~~struck~~ ~not struck~ ~~~three~~~
a*b*c a_b_c **a **b** c** *a **b** c* "*quoted*" (**paren**) 5 * 3 * 2 ~5 minutes~ 
~~multi
line~~
`,
  `\\* \\_ \\\` \\[ \\] \\< \\> \\& \\# \\! \\" \\' \\\\ \\a
&amp; &lt; &gt; &quot; &apos; &copy; &nbsp; &ouml; &#35; &#x22; &#0; &#1234567; &bogus; &amp &ThisIsNotDefined; &frac34;
AT&T <3 > 2 "quotes" 'single'
`,
  "`code` ``co`de`` ` `` ` `  padded  ` `multi\nline` `<a>&amp;` `unclosed\n\n`a`b`c`\n",
  `<http://a.co/path?q=1&r=2> <https://a.co/a b> <mailto:x@y.co> <x@y.co> <ftp://a.co> <a@b> <not a link> <made-up:thing>
`,
  `www.commonmark.org
Visit www.commonmark.org/help for more information.
Visit www.commonmark.org.
(www.google.com/search?q=Markup+(business))
www.google.com/search?q=Markup+(business)))
www.google.com/search?q=(business))+ok
www.google.com/search?q=commonmark&hl=en
www.google.com/search?q=commonmark&hl;
www.commonmark.org/he<lp
http://commonmark.org
(Visit https://encrypted.google.com/search?q=Markup+(business))
foo@bar.baz
hello@mail+xyz.example isn't valid, but hello+xyz@mail.example is.
a.b-c_d@a.b
a.b-c_d@a.b.
a.b-c_d@a.b-
a.b-c_d@a.b_
mailto:foo@bar.baz
xmpp:foo@bar.baz/txt
*www.a.co* **https://a.co** _http://a.co_ ~~a@b.co~~
[www.inside.com](https://other.com) [text https://a.co text](b.md)
https://en.wikipedia.org/wiki/Foo_(bar), then http://a.co/b. And https://a.co/c?
http://localhost:3000/x https://a_b.co https://a.b_c.d.co "https://quoted.co" 'www.single.co'
WWW.UPPER.COM HTTPS://UPPER.COM xhttp://no.co ahttps://no.co .www.no.co /a@b.co
`,
  `[full][Ref] [collapsed][] [Shortcut] [undefined] [undefined][] [text][undefined] ![img][Ref] ![missing] ![missing][] ![x][nope]
[ref] [REF] [  Ref  ] [with title][t1] [t2] [t3] [angle][a1] [page][p1] [dup]
[*emphasised* text][ref] [a [b] c][ref] ![a *b* [c](d)](g.png)

[ref]: https://a.co/ref
[collapsed]: https://a.co/c "Title"
[shortcut]: <https://a.co/s s> 'T'
[t1]: https://a.co/1 (paren title)
[t2]: https://a.co/2
  "next line"
[t3]:
https://a.co/3
[a1]: <>
[p1]: ../projects/portal.md#top
[dup]: https://first.co
[DUP]: https://second.co
`,
  `[a](b "c") [a](b 'c') [a](b (c)) [a](<b c> "d \\"e\\"") [a]( b ) [a](b
"c") [a] (not) [a](b(c)) [a](b\\)) [a](\\(b) [link *with* \`code\` and **bold**](https://a.co)
[![image in link](https://a.co/i.png)](https://a.co/page) [![local in link](i.png)](x.md) [![](https://a.co/i.png)](https://a.co)
![web](http://a.co/i.png "title") ![](http://a.co/i.png) ![local](img/i.png) ![](img/i.png) ![data](data:image/png;base64,AAAA) ![](#x) ![mail](mailto:a@b.co)
![alt with "quotes" & <angles>](x.png) ![multi
line](x.png) ![\\*escaped\\* &amp;](x.png) ![a\\
b](x.png)
`,
  `<span style="x">inline html</span> and <img src="a.png" onerror="x"> and <br/> and <a href='https://a.co'>a</a>.

<script>alert("x")</script>

<!-- a comment -->

<table>
  <tr><td>*not markdown*</td></tr>
</table>

<div>

*markdown again*

</div>

<?php echo 1 ?>
<!DOCTYPE html>
<![CDATA[x]]>

- <b>in a list</b>
- <div>block in list</div>

> <div>block in quote</div>

# <em>heading</em>

| <b>cell</b> |
|---|
| <!-- hidden --> |
`,
  `Emoji 👨‍👩‍👧‍👦 🎉 ✅ → ← “curly” ‘quotes’ — – … 中文 العربية ​zero-width\u00a0nbsp\u2028ls
👍@example.com www.a👍b.co
[emoji 🎉](https://a.co/🎉) [non-ascii](https://ünicode.example/π)
`,
  "long " + "word ".repeat(600) + "x".repeat(3000) + "\n\n`" + "y".repeat(1500) + "`\n",
]);

const notes = [
  page("notes/one.md", "Footnotes", `Used twice[^a], again[^a], another[^B], one without a text[^missing], and empty[^empty].

Nested[^outer]. Numbers[^2] and words[^long-name]. Accent[^café]. Case[^b].

[^a]: First note with [a link](../notes/two.md) and *emphasis*.
[^B]: Second.

    With a second paragraph.

    - and a list

[^empty]:
[^outer]: Outer with inner[^inner].
[^inner]: Inner.
[^2]: Two.
[^long-name]: \`\`\`js
    let x = 1;
    \`\`\`
[^café]: Ends in code \`x\`
[^unused]: Never used.
`),
  page("notes/two.md", "More footnotes", `Same labels[^a] as the other page[^b].

[^a]: Another a.
[^b]:
    > a quote as a note
[^a]: A duplicate definition.

A list after[^list].

[^list]:
    1. one
    2. two

A heading note[^h] and table note[^t] and code after[^c].

[^h]: # Heading
[^t]: | a |
    |---|
    | b |
[^c]:

        code block

[^not used]: spaces
text[^ spaced] [^]
`),
  page("notes/three.md", "Referenced before", `[^z]: Defined first, with its own reference[^z].

Then used[^z] and ![alt[^z]](x.png)

- item[^z]
> quote[^y]

[^y]: y ends with a link https://a.co
`),
];

const code = numbered("code", [
  "```js\nconst a = `t ${x}`; // done\n/* block\n comment */ let re = /a\\/b/g, n = 0x1f + 1.5e3;\n```\n",
  "```TypeScript\ninterface A<T> { a?: string | null }\n```\n\n```tsx\nexport const A = () => <div className=\"x\">{1}</div>;\n```\n",
  "```json\n{\"a\": [1, -2.5, true, null], \"b\": \"c\\\"d\"}\n```\n\n```py\ndef f(x=1):\n    \"\"\"doc\n    string\"\"\"\n    return f'{x}' # c\n```\n",
  "```rust\nfn main<'a>() { let s: &'a str = r#\"x\"#; let c = 'c'; /* /* nested */ */ }\n```\n\n```go\nfunc main() { x := `raw\n` }\n```\n",
  "```sh\n#!/bin/sh\nif [ -z \"$A\" ]; then echo 'no' # why\nfi\n```\n\n```html\n<!doctype html><a href=\"x\" data-y='z'>t &amp; u</a><!-- c -->\n```\n",
  "```css\n.a > b:hover { color: #fff; margin: 0 1.5em; /* c */ content: \"x\"; }\n```\n\n```sql\nSELECT * FROM t WHERE a = 'b''c' -- why\n```\n\n```yaml\na: 1\n# c\nb: \"x\"\n```\n",
  "```toml\n[a]\nb = 1 # c\n```\n\n```md\n# h\n**b** `c`\n```\n\n```diff\n--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n```\n",
  "```java\npublic class A { char c = 'x'; String s = \"y\"; }\n```\n\n```kotlin\nval a = 1\n```\n\n```swift\nlet a = \"b\"\n```\n\n```c\n#include <stdio.h>\nint main(void) { return 0; }\n```\n\n```cpp\nauto x = nullptr;\n```\n\n```cs\nvar x = true;\n```\n",
  "```unknownlang\nif true then\n```\n\n```\nno language\n```\n\n```text\nplain\n```\n\n```no-highlight\nx\n```\n\n```nohighlight\ny\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n```js title=\"a b\" {1}\nx\n```\n\n```language-js\nz\n```\n\n```lang-python\nz = 1\n```\n",
  "~~~\ntilde ``` inside\n~~~\n\n````md\n```\nnested\n```\n````\n\n```js\n```\n\n```\n```\n\n```js\n\n\nspaced\n\n\n```\n\n  ```js\n  indented fence\n    more\n  ```\n\n```js\nunclosed\n",
  "```a&b<c\nx < y && \"z\"\n```\n\n```&#106;s\nlet a\n```\n\n``` js  extra\nlet b\n```\n\n```🎉\nx\n```\n\n```js\n// " + "very ".repeat(300) + "long\n```\n",
  "- item\n\n  ```py\n  x = 1\n  ```\n\n> ```rs\n> let y = 2;\n> ```\n\n\t```js\n\tindented code, not a fence\n",
]);

const real = [
  page("docs/energy.md", "Energy", readFileSync(join(here, "../../../../ENERGY.md"), "utf8")),
  page("docs/style.md", "Style", readFileSync(join(here, "../../../../STYLE.md"), "utf8")),
  page("docs/contributing.md", "Contributing", readFileSync(join(here, "../../../../CONTRIBUTING.md"), "utf8")),
];

// Where the two parsers read differently. tests/document.rs says what each one does.
const differs = numbered("differs", [
  "*em* ~~a *b~~ c*",
  "[linked[^z]](https://a.co)\n\n[^z]: z\n",
  "![a ![e](f)](g.png)",
  "\\**bold**",
  "    code\n2) two\n",
  "see [www.a.co,`x`",
  "| a |\n|-|\n| www.a.co,|\n",
  "- [x]    spaced out",
  "<img src=\"a.png\"\n     alt=\"logo\">\n",
]);

const cases = [
  { name: "seed", title: "Wiki", pages: wiki },
  { name: "links", title: "Acme <\"portal\"> & 'co'", pages: linked },
  { name: "blocks", title: "Blocks", pages: blocks },
  { name: "tables", title: "Tables", pages: tables },
  { name: "inlines", title: "Inlines", pages: inlines },
  { name: "bare rows", title: "Bare rows", pages: bare },
  { name: "footnotes", title: "Notes", pages: notes },
  { name: "code", title: "Code", pages: code },
  { name: "documents", title: "Documents", pages: real },
  { name: "differs", title: "Differs", pages: differs },
  // One page, and a date that is a day earlier in the time zone than in UTC.
  { name: "one page", title: "One $& page", pages: [page("a.md", "A", "a")], date: "2026-03-01T02:30:00.000Z" },
];

export function run() {
  mkdirSync(join(here, "golden"), { recursive: true });
  const made = cases.map(({ date = "2026-01-15T12:30:45.123Z", ...one }) => ({
    ...one,
    date: Date.parse(date),
    html: exportDocument({ title: one.title, pages: one.pages, date: new Date(date) }),
  }));
  writeFileSync(join(here, "golden", "document.json"), JSON.stringify(made));
  return made;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const made = run();
  console.log(`${made.length} exports, ${made.reduce((n, one) => n + one.pages.length, 0)} pages`);
}

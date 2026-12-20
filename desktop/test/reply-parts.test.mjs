import assert from "node:assert/strict";
import test from "node:test";
import { replyParts, writingMarkdown } from "../src/shared/replyParts.ts";

test("previews include a named destination, an autolink or a visible URL, never a partial URL", () => {
  assert.equal(replyParts("Read [the menu](https://place.example/menu?ref=chat).").preview, "https://place.example/menu?ref=chat");
  assert.equal(replyParts("Read <https://place.example/menu>").preview, "https://place.example/menu");
  assert.equal(replyParts("Read https://place.example/menu.").preview, "https://place.example/menu");
  assert.equal(replyParts("Read https://place.example/men", true).preview, undefined);
  assert.equal(replyParts("Run `curl https://place.example/men ", true).preview, undefined);
  assert.equal(replyParts("Read [menu](https://place.example/men", true).preview, undefined);
  assert.equal(replyParts("Read [menu](https://place.example/menu)", true).preview, "https://place.example/menu");
  assert.equal(replyParts("See [wiki](https://example.org/wiki/Name_(topic))").preview, "https://example.org/wiki/Name_(topic)");
});

test("avoid code, non-web targets, private credentials and hidden definitions", () => {
  for (const text of ["    https://example.org", "`https://example.org`", "~~~js\nhttps://example.org\n~~~", "[1]: https://example.org", "[x](data:text/plain,test)", "[x](https://user:pwd@example.org)", "![x](file:///tmp/x)"]) {
    assert.equal(replyParts(text).preview, undefined, text);
  }
});

test("a place, gallery and list stay in order and stream without requiring a closing JSON block", () => {
  const images = ["dining", "meal", "bar"].map(name => `![${name}](https://example.com/${name}.jpg)`).join("\n");
  const first = "I like **One**.\n\n### [One](https://one.example)\n" + images + "\n★ 4.1 · $$$\nTry **this**.";
  const text = first + "\n\n## More\n\n#### [Two](https://two.example)\nNice room.";
  const { parts, preview } = replyParts(text);
  assert.equal(preview, undefined);
  assert.deepEqual(parts.map(p => p.kind), ["markdown", "place", "markdown", "place"]);
  assert.equal(parts[1].photos.length, 3);
  assert.equal(parts[1].facts, "★ 4.1 · $$$");
  assert.equal(parts[1].text, "Try **this**.");
  assert.equal(parts[3].compact, true);
  assert.deepEqual(replyParts(first, true).parts[1], parts[1]);
  assert.equal(replyParts(images).parts[0].kind, "gallery");
  assert.deepEqual(replyParts("![new](https://example.com/half", true).parts, []);
  assert.equal(replyParts("~~~md\n" + text + "\n~~~").parts[0].kind, "markdown");
  assert.equal(replyParts("~~~md\n" + text + "\n~~~").parts.length, 1);
});

test("the growing line presents emphasis and labels without showing partial destinations", () => {
  assert.equal(writingMarkdown("My **first "), "My **first** ");
  assert.equal(writingMarkdown("My **first choice** is [this one](https://half"), "My **first choice** is this one");
  assert.equal(writingMarkdown("![Lunch](https://half"), "");
  assert.equal(writingMarkdown("~~~\nMy **first "), "~~~\nMy **first ");
  assert.equal(writingMarkdown("Try [this](https://one.example)"), "Try [this](https://one.example)");
});

test("a local link doesn't crowd out a recommendation and a separate guide stays visible beside places", () => {
  const guide = "See [my site](http://localhost:3000) or [the guide](https://guide.example/).";
  assert.equal(replyParts(guide).preview, "https://guide.example/");
  assert.equal(replyParts(guide + "\n\n### [One](https://one.example/)").preview, "https://guide.example/");
  assert.equal(replyParts("See [One](https://one.example)\n\n### [One](https://one.example/)").preview, undefined);
});

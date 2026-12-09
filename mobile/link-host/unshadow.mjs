// A view's page without the markup that makes a shadow root while it is parsed: a `shadowroot…`
// attribute (shadowrootmode, shadowrootdelegatesfocus, …) on a <template> tag. The nested-frame
// guard watches the document and the shadow roots code makes, not the ones the parser makes, so a
// frame put inside one would be out of its sight. The phone (src/ui/frame.ts) and the computer
// (desktop/view-guard.mjs, a mirrored copy) both serve pages through this.
//
// Only those attributes are renamed (to data-no-shadowroot…), the way the browser reads a tag:
// scripts, text and other attributes are left alone, so `el.shadowRoot` in a script still works.
// A <template …> is looked for everywhere, also inside <script> and <style>: inside <svg> or <math>
// that text can be read as markup, so nothing is assumed about where a tag can't be.

const SPACE = /[\t\n\f\r ]/;

/** @param {unknown} html @returns {string} */
export function unshadow(html) {
  const text = String(html ?? "");
  const lower = text.toLowerCase();
  // Where a shadowroot… attribute name starts. Each <template is read on its own (a quote in one
  // that never closes, say in a script's string, can't hide a later one).
  const starts = new Set();
  for (let at = lower.indexOf("<template"); at !== -1; at = lower.indexOf("<template", at + 1)) {
    let i = at + "<template".length;
    // <templates…> is another tag.
    if (i < text.length && !SPACE.test(text[i]) && text[i] !== "/" && text[i] !== ">") continue;
    // The tag's attributes, as the HTML tokenizer reads them, up to the `>` that ends it.
    while (i < text.length && text[i] !== ">") {
      if (SPACE.test(text[i]) || text[i] === "/") {
        i++;
        continue;
      }
      const nameStart = i;
      // A name may start with "=", and ends at a space, "/", ">" or a later "=".
      i++;
      while (i < text.length && !SPACE.test(text[i]) && text[i] !== "/" && text[i] !== ">" && text[i] !== "=") i++;
      if (lower.startsWith("shadowroot", nameStart)) starts.add(nameStart);
      let j = i;
      while (j < text.length && SPACE.test(text[j])) j++;
      if (text[j] !== "=") continue;
      j++;
      while (j < text.length && SPACE.test(text[j])) j++;
      const quote = text[j];
      if (quote === '"' || quote === "'") {
        const end = text.indexOf(quote, j + 1);
        i = end === -1 ? text.length : end + 1;
      } else {
        while (j < text.length && !SPACE.test(text[j]) && text[j] !== ">") j++;
        i = j;
      }
    }
  }
  let out = "";
  let from = 0;
  for (const at of [...starts].sort((a, b) => a - b)) {
    out += text.slice(from, at) + "data-no-";
    from = at;
  }
  return out + text.slice(from);
}

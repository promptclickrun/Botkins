// Local, static report. No requests, telemetry or external libraries.
(() => {
  "use strict";
  const $ = (selector) => document.querySelector(selector);
  const node = (tag, text, kind) => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (kind) el.className = kind;
    return el;
  };
  const data = JSON.parse($("#study").textContent);
  const narrow = matchMedia("(max-width: 980px)");
  const memory = new Map();
  const views = Object.keys(data);
  let active, current;
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const nav = $("nav");
  for (const key of views) {
    const link = node("a", key);
    link.href = "#" + slug(key);
    nav.append(link);
  }
  function select(id, options, chosen, fn) {
    const el = $(id);
    el.parentElement.hidden = options.length < 2;
    el.parentElement.classList.toggle("long", options.some((x) => x.length > 17));
    if (!options.length) return;
    el.replaceChildren(...options.map((x) => new Option(x, x)));
    el.value = chosen;
    el.onchange = () => fn(el.value);
  }
  function activate() {
    active = views.find((k) => "#" + slug(k) === location.hash) ?? views[0];
    for (const link of nav.children) {
      if (link.textContent === active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const state = memory.get(active) ?? {};
    memory.set(active, state);
    const picks = data[active].sections;
    const names = Object.keys(picks ?? {});
    state.name ??= names[0];
    select("#section", names, state.name, (v) => {
      state.name = v;
      state.index = undefined;
      activate();
    });
    const pages = picks ? picks[state.name] : data[active].views;
    const keys = Object.keys(pages);
    if (!keys.includes(state.view)) state.view = keys[0];
    select("#view", keys, state.view, (v) => {
      state.view = v;
      activate();
    });
    current = pages[state.view];
    const { title, context, columns, details, marks } = current;
    document.title = title + " · Task outcomes · Botkins";
    $("h2").textContent = title;
    $("#context").textContent = context;
    const choices = columns.slice(2);
    if (!choices.includes(state.index)) state.index = choices[current.selected ?? 0];
    // Keep the row identity and first measure visible on narrow screens.
    select("#column", choices, state.index, (x) => {
      state.index = x;
      draw();
    });
    $("#legend").hidden = !marks;
    $("#key").textContent = current.squares ?? "";
    $("#details").replaceChildren(
      ...details.map(({ name, paragraphs }) => {
        const section = node("details");
        const caption = node("summary", name);
        caption.prepend($("#right").content.cloneNode(true));
        section.append(caption, ...paragraphs.map((p) => node("p", p)));
        return section;
      }),
    );
    draw();
  }
  function verbal(values) {
    return values.map(({ result }, i) => "Input " + (i + 1) + " " + result.replaceAll("-", " ")).join(", ");
  }
  function cell(value, heading) {
    const el = node(heading ? "th" : "td");
    if (heading) el.scope = heading;
    if (Array.isArray(value)) {
      const row = node("span", undefined, "dots");
      row.title = verbal(value);
      row.setAttribute("role", "img");
      row.setAttribute("aria-label", row.title);
      for (const { pass } of value) row.append(node("span", undefined, pass ? "yes" : "no"));
      el.append(row);
    } else el.textContent = value;
    return el;
  }
  function draw() {
    const { columns, table, marks, title, highlight } = current;
    const state = memory.get(active);
    const all = columns.map((_, i) => i);
    const indices = narrow.matches ? all.filter((i) => i <= 1 || columns[i] === state.index) : all;
    const th = node("tr");
    th.append(...indices.map((i) => cell(columns[i], "col")));
    const header = node("thead");
    header.append(th);
    const body = node("tbody");
    for (const row of table) {
      const tr = node("tr");
      if (row[0] === highlight) tr.className = "highlight";
      for (const i of indices) {
        const item = cell(row[i], i === 0 ? "row" : null);
        if (i === 1 && marks) {
          const [n, d] = row[i].split("/").map(Number);
          const bar = node("progress");
          bar.setAttribute("aria-hidden", "true");
          bar.max = d;
          bar.value = n;
          item.prepend(bar);
        }
        tr.append(item);
      }
      body.append(tr);
    }
    const el = $("table");
    el.className = (marks ? "matrix " : "") + (highlight ? "external" : "general");
    el.setAttribute("aria-label", [title, state.name, state.view].filter(Boolean).join(" · "));
    el.replaceChildren(header, body);
  }
  function quoted(value) {
    const raw = Array.isArray(value) ? verbal(value) : String(value).replace(/^(\d+)\/(\d+)$/, "$1 of $2");
    const text = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  $("#export").onclick = () => {
    const values = [current.columns, ...current.table];
    const csv = values.map((row) => row.map(quoted).join(",")).join("\r\n") + "\r\n";
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    const link = node("a");
    const state = memory.get(active);
    link.href = url;
    link.download = [active, state.name, state.view].filter(Boolean).map(slug).join("-") + ".csv";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  narrow.addEventListener("change", draw);
  window.addEventListener("hashchange", activate);
  activate();
})();

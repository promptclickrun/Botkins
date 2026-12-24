// Function calls a card asks the renderer to run, and the link checks of one surface.
import { host, rec, repo } from "./lib.mjs";
import * as url from "../../../../../mobile/link-host/a2ui-url.mjs";

const rewrites = { dropQuery: (raw) => raw.split("?")[0], http: (raw) => raw.replace(/^https:/, "http:"), internal: () => "botkins://space/notes", refuse: () => undefined };
const makePolicy = (desc) => desc && url.createA2uiUrlPolicy({ ...desc, rewrite: desc.rewrite && Object.fromEntries(Object.entries(desc.rewrite).map(([k, v]) => [k, rewrites[v]])) });

const fnDef = (extra = {}) => ({ type: "object", properties: { "@call": { const: "f" } }, required: ["@call"], returnType: "string", ...extra });
const inline = {
  catalogId: "https://x.example/c.json",
  components: { Link: { properties: { href: { type: "string", "x-a2ui-url-context": "navigation" }, pic: { type: "string", "x-a2ui-url-context": "media" }, label: { type: "string" }, pics: { type: "array", items: { type: "string", "x-a2ui-url-context": "media" } }, frame: { type: "string", "x-a2ui-url-context": "embed" } } } },
  functions: { f: fnDef(), g: fnDef({ returnType: "number", allowedCallers: "agentOnly" }), h: fnDef({ returnType: "void" }), n: fnDef({ returnType: "number" }), a: fnDef({ returnType: "array" }), b: fnDef({ returnType: "boolean" }), v: fnDef({ returnType: "validationResult" }), any: fnDef({ returnType: "any" }) },
};
const MODEL = { name: "Ada", n: 3, link: "https://example.com/x", space: " notes ", panel: " files ", txt: "copy me", ok: true, items: [{ href: "https://example.com/a" }] };

/** One scenario: data that says how the host answers, so Rust builds the same handlers. */
async function exec(message, sc) {
  const log = [];
  const say = (kind, value) => log.push([kind, JSON.parse(JSON.stringify(value ?? null))]);
  const handlers = {};
  if (sc.confirm) handlers.confirmSideEffect = async (e) => { say("confirm", e); if (sc.confirm === "throw") throw new Error("boom"); return sc.confirm === "yes"; };
  if (sc.openUrl) handlers.openUrl = async (u) => { say("openUrl", u); if (sc.openUrl === "throw") throw new Error("boom"); };
  if (sc.openSpace) handlers.openSpace = async (t) => { say("openSpace", t); if (sc.openSpace === "throw") throw new Error("denied"); };
  if (sc.copy) handlers.copyToClipboard = async (t) => { say("copy", t); if (sc.copy === "throw") throw new Error("boom"); return sc.copy === "true"; };
  if (sc.custom) handlers.custom = async (e) => { say("custom", e); if (sc.custom === "throw") throw new Error("boom"); return sc.custom === "undefined" ? undefined : sc.custom.value; };
  const response = await host.executeRendererFunctionCall(message, {
    dataModel: sc.dataModel ?? MODEL, surfaceCatalogId: sc.surfaceCatalogId, inlineCatalogs: sc.inlineCatalogs ?? [inline], themeMode: sc.themeMode,
    userActivated: sc.userActivated, urlPolicy: makePolicy(sc.policy), onUrlBlocked: (issue) => say("blocked", issue), surfaceId: sc.surfaceId, handlers,
  });
  return { response, log };
}

const call = (name, args, extra = {}) => ({ functionCallId: "c1", callFunction: { "@call": name, ...(args === undefined ? {} : { args }), ...extra } });

export async function run() {
  const msgs = [
    undefined, null, 5, "x", {}, { callRendererFunction: null }, { functionCallId: "" }, { functionCallId: "  ", callFunction: { "@call": "required" } }, { functionCallId: "c", callFunction: 5 }, { functionCallId: "c", callFunction: { "@call": 5 } }, { functionCallId: "c", callFunction: [] },
    { functionCallId: " c2 ", callFunction: { "@call": "required", args: { value: "x" } } }, { callRendererFunction: call("required", { value: "x" }) }, { callRendererFunction: { ...call("required", { value: "" }), surfaceId: "s9" } },
    call("nope"), call("required", { value: "x" }, { catalogId: "https://other/x.json" }), call("required", { value: "x" }, { catalogId: host.A2UI_BASIC_CATALOG_ID }), call("required", { value: "x" }, { catalogId: host.A2UI_BOTKINS_CATALOG_ID }), call("required", { value: "x" }, { catalogId: "" }),
    call("required", { value: { "@path": "/name" } }), call("required", { value: { "@path": "/missing" } }), call("required", "x"), call("required", [1]), call("required"),
    call("formatString", { value: "Hi ${/name}, n=${/n}" }), call("formatNumber", { value: { "@path": "/n" }, decimals: 2 }), call("formatCurrency", { value: 12.5, currency: "USD" }), call("formatDate", { value: "2026-01-15T12:30:45Z", format: "yyyy-MM-dd" }),
    call("pluralize", { value: 1, one: "a", other: "b" }), call("and", { values: [true, { "@path": "/ok" }] }), call("or", { values: [false, false] }), call("not", { value: { "@path": "/ok" } }), call("length", { value: "abc", min: 5 }), call("numeric", { value: "x" }), call("email", { value: "a@b.co" }), call("regex", { value: "abc", pattern: "^a" }),
    call("@index"), call("now"), call("formatString", { value: 5 }), call("openUrl", { url: "https://example.com/x" }), call("openUrl", { url: { "@path": "/link" } }), call("openUrl", { url: "http://example.com/x" }), call("openUrl", { url: "javascript:alert(1)" }), call("openUrl", { url: "botkins://space/notes" }), call("openUrl", {}), call("openUrl", { url: 5 }), call("openUrl", { url: "https://u:p@example.com/x" }),
    call("openUrl", { url: "https://evil.com/x" }), call("openUrl", { url: "https://example.com/x?a=1" }), call("openUrl", { url: "https://docs.example.com/x" }), call("openUrl", { url: "https://localhost/x" }), call("openUrl", { url: "https://127.0.0.1/x" }),
    call("openSpace", { space: "notes" }), call("openSpace", { space: { "@path": "/space" }, panel: { "@path": "/panel" } }), call("openSpace", { space: "  " }), call("openSpace", { space: 5 }), call("openSpace", {}), call("openSpace", { space: "notes", panel: 5 }), call("openSpace", { space: "notes", panel: "  " }),
    call("copyToClipboard", { text: "hello" }), call("copyToClipboard", { text: { "@path": "/txt" } }), call("copyToClipboard", { text: 5 }), call("copyToClipboard", {}), call("copyToClipboard"),
    call("f"), call("f", { a: 1 }), call("g"), call("h"), call("n"), call("a"), call("b"), call("v"), call("any"), call("f", {}, { catalogId: "https://x.example/c.json" }), call("f", {}, { catalogId: "https://nowhere" }),
    call("constructor"), call("toString"), call("__proto__"), call("hasOwnProperty"),
    { functionCallId: "c1", callFunction: { "@call": "openUrl", args: { url: "https://example.com/x" } }, surfaceId: "sx" },
    { functionCallId: "c1".repeat(100), callFunction: { "@call": "required", args: { value: 1 } } },
  ];
  const confirms = [undefined, "yes", "no", "throw"];
  const flags = [false, true];
  const scenarios = [];
  for (const confirm of confirms) for (const userActivated of flags) scenarios.push({ confirm, userActivated, openUrl: "ok", openSpace: "ok", copy: "true", custom: { value: "v" } });
  scenarios.push(
    {}, { userActivated: true }, { userActivated: true, openUrl: "throw", openSpace: "throw", copy: "false", custom: "throw" }, { confirm: "yes", openUrl: "throw" }, { confirm: "yes", openSpace: "throw" }, { userActivated: true, openSpace: "throw" },
    { confirm: "yes", copy: "false" }, { confirm: "yes", copy: "throw" }, { confirm: "yes", custom: "undefined" }, { confirm: "yes", custom: { value: 5 } }, { confirm: "yes", custom: { value: "s" } }, { confirm: "yes", custom: { value: null } }, { confirm: "yes", custom: { value: [1] } },
    { confirm: "yes", openUrl: "ok", policy: { navigation: ["example.com"] }, surfaceId: "surf" }, { confirm: "yes", openUrl: "ok", policy: { navigation: ["*.example.com"], rewrite: { navigation: "internal" } } }, { userActivated: true, openUrl: "ok", policy: { navigation: ["example.com"], rewrite: { navigation: "refuse" } } },
    { userActivated: true, openUrl: "ok", policy: { navigation: ["example.com"], rewrite: { navigation: "http" } } }, { userActivated: true, openUrl: "ok", policy: {} },
    { themeMode: "dark", userActivated: true }, { surfaceCatalogId: host.A2UI_BOTKINS_CATALOG_ID, userActivated: true }, { surfaceCatalogId: "https://x.example/c.json", userActivated: true, custom: { value: "s" } }, { surfaceCatalogId: "https://x.example/c.json", userActivated: true }, { inlineCatalogs: [], userActivated: true }, { dataModel: {}, userActivated: true }, { dataModel: null, userActivated: true },
  );
  // Every message under the settings that matter most, and the full cross product only for the effects.
  const basics = [{ userActivated: true, confirm: "yes", openUrl: "ok", openSpace: "ok", copy: "true", custom: { value: "v" } }, {}];
  for (const message of msgs) for (const sc of basics) await rec("exec", "call", [message, sc], exec);
  const effects = msgs.filter((m) => /openUrl|openSpace|copyToClipboard|"f"|"g"|"h"/.test(JSON.stringify(m ?? 0)) || ["f", "g", "h", "n", "a", "b", "v", "any"].includes(m?.callFunction?.["@call"]));
  for (const message of effects) for (const sc of scenarios) await rec("exec", "call", [message, sc], exec);

  // ── links of one surface ──
  const policies = [undefined, { media: ["example.com"] }, { media: ["*.example.com"], navigation: ["example.com"], embed: ["example.com"] }, { media: ["example.com"], rewrite: { media: "dropQuery" } }, { navigation: ["example.com"], rewrite: { navigation: "internal" } }];
  const model = { img: "https://example.com/p.png", bad: "https://evil.com/p.png", data: "data:image/png;base64,AAAA", items: [{ pic: "https://example.com/i0.png" }, { pic: "https://evil.com/i1.png" }], t: "https://example.com/t" };
  const item = { scopePath: "/items/1", itemIndex: 1 };
  const ops = [
    [{ op: "media", comp: { id: "i", component: "Image", url: { "@path": "/img" } }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: { "@path": "/bad" } }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: { "@path": "/data" } }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Video", url: { "@path": "/data" } }, field: "url", model }],
    [{ op: "media", comp: { id: "v", component: "Video", posterUrl: { "@path": "/data" } }, field: "posterUrl", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/a" }, field: "url", model, ctx: item }, { op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/a" }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image" }, field: "url", model }, { op: "media", comp: { id: "i", component: "Image", url: null }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: { "@path": "/missing" } }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: 5 }, field: "url", model }],
    [{ op: "media", comp: { component: "Image", url: "https://evil.com/a" }, field: "url", model }],
    [{ op: "media", comp: { id: "i", component: "Image", url: { "@path": "pic" } }, field: "url", model, ctx: item }],
    [{ op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/a" }, field: "url", model }, { op: "flush" }, { op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/b" }, field: "url", model }, { op: "flush", previous: "last" }, { op: "flush", previous: "last" }, { op: "flush" }],
    [{ op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/a" }, field: "url", model }, { op: "media", comp: { id: "i", component: "Image", url: "https://evil.com/a" }, field: "url", model }, { op: "flush" }],
    [{ op: "navigation", raw: "https://example.com/x" }, { op: "navigation", raw: "https://evil.com/x" }, { op: "navigation", raw: "botkins://space/notes" }, { op: "navigation", raw: "botkins://space/notes", deep: true }, { op: "navigation", raw: 5 }, { op: "navigation", raw: "javascript:x" }],
    [{ op: "properties", comp: { id: "l", component: "Link", href: "https://example.com/a", pic: "https://evil.com/p.png", label: "L", pics: ["https://example.com/1.png", "https://evil.com/2.png", 5], frame: "https://example.com/f" }, catalog: inline, model }],
    [{ op: "properties", comp: { id: "l", component: "Link", href: { "@path": "/t" }, pic: { "@path": "/bad" }, label: { "@path": "/img" } }, catalog: inline, model }],
    [{ op: "properties", comp: { id: "l", component: "Link", pic: { "@call": "formatString", args: { value: "${/img}" } } }, catalog: inline, model, ctx: item }],
    [{ op: "properties", comp: { id: "l", component: "Link", pic: { "@path": "pic" }, href: "javascript:x" }, catalog: inline, model, ctx: item }, { op: "flush" }],
    [{ op: "properties", comp: { id: "l", component: "Other", href: "x" }, catalog: inline, model }, { op: "properties", comp: { id: "l", component: "Link", href: "https://u:p@example.com/x", action: { event: { name: "a" } } }, catalog: inline, model }],
    [{ op: "properties", comp: { id: "l", component: "Link", href: "https://evil.com/x" }, catalog: inline, model }, { op: "flush" }, { op: "properties", comp: { id: "l", component: "Link", href: "https://evil.com/y" }, catalog: inline, model }, { op: "flush", previous: "last" }],
  ];
  for (const policy of policies) for (const list of ops) for (const surfaceId of ["s1"]) await rec("exec", "urls", [list, policy ?? { $none: 1 }, surfaceId], async (l, p, s) => {
    const log = [];
    const urls = host.createA2uiSurfaceUrls({ surfaceId: s, urlPolicy: makePolicy(p?.$none ? undefined : p), onUrlBlocked: (issue) => log.push(JSON.parse(JSON.stringify(issue))) });
    const out = [];
    let last;
    for (const o of l) {
      const ctx = o.ctx ?? {};
      if (o.op === "media") out.push(urls.media(o.comp, o.field, o.model, ctx) ?? null);
      else if (o.op === "properties") out.push(urls.properties(o.comp, o.catalog, o.model, ctx));
      else if (o.op === "navigation") out.push(urls.navigation(o.raw, o.deep));
      else { last = urls.flush(o.previous === "last" ? last : undefined); out.push([...last].map(([k, w]) => [k, w])); }
    }
    return { out, log };
  });
}

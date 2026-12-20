import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as desktop from "../desktop/link/a2ui.mjs";
import * as mobile from "../../mobile/link-host/a2ui.mjs";
import { isSafePublicHttpsUrl, validateRecipePostResolution } from "../desktop/link/a2ui-recipe.mjs";

// F-CORE-47: selected baseline, entries, resolution and redaction cases from
// a2ui-project/a2ui@1ff5fdaf conformance/core/url_security_policy.yaml.
for (const [client, api] of Object.entries({ desktop, mobile })) {
  const mark = "x-a2ui-url-context";
  const catalogWith = (properties, $defs = {}) => api.validateCatalogDefinition({
    catalogId: "custom", components: { Product: { type: "object", properties } }, $defs,
  });

  test(`${client}: URL processing leaves unrelated bindings and calls unevaluated`, () => {
    const ref = { $ref: "#/$defs/Item" };
    const catalog = catalogWith({
      label: { type: "string" }, urlLabel: { [mark]: "none" },
      plain: { $ref: "#/$defs/Plain" }, gallery: { oneOf: [{ type: "array", items: ref }, { type: "object" }] },
    }, {
      Plain: { properties: { child: { $ref: "#/$defs/Plain" }, link: { [mark]: "none" } } },
      Item: { properties: { child: ref, photo: { [mark]: "media" } } },
    });
    const comp = { id: "root", component: "Product", label: { "@path": "/secret" },
      urlLabel: { "@call": "formatString", args: { value: "${/secret}" } }, plain: { "@path": "/secret" }, gallery: { "@path": "/photos" } };
    const data = { photos: [{ child: { photo: "javascript:bad" } }], get secret() { assert.fail("unrelated binding evaluated"); } };
    const issues = [];
    const scope = api.createA2uiSurfaceUrls({ surfaceId: "test", onUrlBlocked: issue => issues.push(issue) });
    const result = scope.properties(comp, catalog, data, {});
    for (const key of ["label", "urlLabel", "plain"]) assert.equal(result[key], comp[key]);
    assert.equal(result.gallery[0].child.photo, undefined);
    scope.flush();
    assert.equal(issues.length, 1);
  });

  test(`${client}: a URL mark needs a possible string or string item through schema composition`, () => {
    const scalar = { anyOf: [{ type: "boolean" }, { type: "number" }] };
    const ref = { $ref: "#/$defs/Scalar" };
    for (const shape of [scalar, ref, { oneOf: [ref, { type: "null" }] }, { allOf: [{}, scalar] },
      { type: "array", items: scalar }, { type: "array", items: { oneOf: [ref, { type: "object" }] } },
      { anyOf: [{ type: "array", items: ref }, { type: "null" }] }]) {
      assert.throws(() => catalogWith({ url: { [mark]: "media", ...shape } }, { Scalar: scalar }), /x-a2ui-url-context/);
    }
    const mixed = { oneOf: [ref, { type: ["string", "null"] }] };
    assert.doesNotThrow(() => catalogWith({ url: { [mark]: "media", ...mixed },
      urls: { [mark]: "embed", type: "array", items: mixed } }, { Scalar: scalar }));
  });

  test(`${client}: annotation-shaped literal data is not a schema`, () => {
    const literal = { [mark]: "media", child: { [mark]: "not-a-context" } };
    const schema = { default: literal, const: literal, enum: [literal], examples: [literal] };
    assert.doesNotThrow(() => catalogWith({ value: schema }));
    // Names in a property map are never keywords. Unsupported schema locations still fail closed.
    assert.throws(() => catalogWith({ default: { [mark]: "bad" } }), /x-a2ui-url-context/);
    assert.throws(() => catalogWith({ value: { patternProperties: { default: { [mark]: "embed" } } } }), /x-a2ui-url-context/);
  });

  test(`${client}: recursive URL schemas reach the same decision in either traversal order`, () => {
    const a = { $ref: "#/$defs/A" }, b = { $ref: "#/$defs/B" };
    const defs = { A: b, B: { ...a, type: "boolean" } };
    const url = { ...a, [mark]: "media" };
    const valid = { anyOf: [b, { type: "string" }], [mark]: "media" };
    for (const props of [{ valid, url }, { url, valid }, { url: { anyOf: [b, a], [mark]: "media" } }]) {
      assert.throws(() => catalogWith(props, defs), /x-a2ui-url-context/);
    }
    assert.doesNotThrow(() => catalogWith({ valid, url }, { A: b, B: { ...a, type: "string" } }));
  });

  test(`${client}: catalog-marked URLs resolve once, after binding and formatting, without mutating data`, () => {
    const keyword = "x-a2ui-url-context";
    const schema = { type: "string", [keyword]: "media" };
    const ref = { $ref: "#/$defs/Photo" };
    const catalog = api.validateCatalogDefinition({ catalogId: "custom", $defs: { Photo: schema }, components: { Product: {
      type: "object", properties: {
        title: { [keyword]: "none" }, label: ref, gallery: { type: "array", items: { properties: { url: ref } } },
        embed: { allOf: [{ [keyword]: "embed" }, ref] }, slides: { type: "array", [keyword]: "media", items: { [keyword]: "navigation" } },
      },
    } } });
    const comp = { id: "root", component: "Product", title: "unrelated", label: { "@call": "formatString", args: { value: "https://${/host}/SECRET" } },
      gallery: { "@path": "/items" }, embed: "https://apps.test/", slides: ["https://shop.test/", "https://evil.test/?SECRET"] };
    const data = { items: [{ url: "https://cdn.test/p" }], host: "evil.test" };
    const issues = [], calls = [];
    const urls = api.createA2uiSurfaceUrls({ surfaceId: "main", urlPolicy: { sanitize: (url, context) => {
      calls.push(context); return url.startsWith("https://evil.test/") ? null : `${url}?checked`;
    } }, onUrlBlocked: issue => issues.push(issue) });
    const result = urls.properties(comp, catalog, data, {});
    assert.equal(result.label, undefined);
    assert.equal(result.title, "unrelated");
    assert.deepEqual(result.slides, ["https://shop.test/?checked"]);
    assert.deepEqual(result.gallery, [{ url: "https://cdn.test/p?checked" }]);
    assert.equal(data.items[0].url, "https://cdn.test/p");
    assert.deepEqual(calls, ["media", "media", "embed", "navigation", "navigation"]);
    urls.flush();
    assert.equal(issues.length, 2);
    assert.doesNotMatch(JSON.stringify(issues), /SECRET/);
    for (const invalid of [{ [keyword]: "Media" }, { [keyword]: true }, { type: "object", [keyword]: "embed" },
      { if: { properties: { url: schema } } }, { type: "array", items: { type: "number" }, [keyword]: "media" }]) {
      assert.throws(() => api.validateCatalogDefinition({ catalogId: "custom", components: { Bad: { properties: { url: invalid } } } }), /x-a2ui-url-context/);
    }
  });

  test(`${client}: all basic catalog media marks apply after list-scoped binding`, () => {
    const catalog = JSON.parse(readFileSync(new URL("./fixtures/a2ui-v1_0/catalogs/basic/catalog.json", import.meta.url)));
    const marked = Object.entries(catalog.components).flatMap(([component, def]) => Object.entries(def.properties ?? {})
      .filter(([, prop]) => prop["x-a2ui-url-context"] === "media").map(([field]) => [component, field]));
    assert.deepEqual(marked, [["Image", "url"], ["Video", "url"], ["Video", "posterUrl"], ["AudioPlayer", "url"]]);
    const reports = [];
    const scope = api.createA2uiSurfaceUrls({ surfaceId: "list", onUrlBlocked: issue => reports.push(issue) });
    for (const [component, field] of marked) {
      const comp = { id: component, component, [field]: { "@path": "src" } };
      const data = { rows: [{ src: "https://a.test" }, { src: "javascript:SECRET" }] };
      assert.equal(scope.media(comp, field, data, { scopePath: "/rows/0" }), "https://a.test");
      assert.equal(scope.media(comp, field, data, { scopePath: "/rows/1" }), undefined);
    }
    scope.flush();
    assert.equal(reports.length, 4);
    assert.ok(reports.every(r => r.surfaceId === "list" && r.severity === "warning" && r.message.endsWith("javascript:")));
  });

  test(`${client}: reject ambiguous URLs before host parsing or policy`, () => {
    const calls = [];
    const policy = { sanitize(url) { calls.push(url); return url; } };
    for (const raw of ["", " https://good.test", "https://good.test/ ", "https://good.test/a\tb", "https://good.test/\u0085",
      "https://foo\u200d.test", "https://foo.test/\ufeff", "https://foo.test/a\\b", "https:evil.test", "https:///evil.test",
      "//foo.test", "https://@good.test", "https://user:secret@good.test", "https://a%2fb", "https://bad%09.test",
      "https://a..b", "https://.", "https://.foo", "https://a.b..", "https://faß.de", "https://fa%C3%9F.de", "https://127.1",
      "https://01.2.3.4", "https://0x7f000001", "https://x.0x", "https://123", "https://[::1%25a]", "https://%5B::1%5D/",
      "https://good.test:", "https://good.test:0443", "https://x:65536", "http://good.test", "blob:123", "file:///x", "javascript:alert(1)"]) {
      for (const context of ["media", "navigation", "embed"]) assert.equal(api.applyA2uiUrlPolicy(raw, context, { policy }), undefined, raw);
    }
    assert.deepEqual(calls, []);
    for (const raw of ["HTTPS://ExAmple.org.:443/x?a=%20#b", "https://127.0.0.1/", "https://xn--fa-hia.de/", "https://[::1]:0/"]) {
      assert.equal(api.applyA2uiUrlPolicy(raw, "embed"), raw);
    }
    assert.equal(api.applyA2uiUrlPolicy("https://example.com", "typo"), undefined);
  });

  test(`${client}: Botkins media exceptions and space links never cross contexts`, () => {
    const space = "botkins://space/Launch%20Ops?panel=here";
    assert.equal(api.isSafeA2uiUrl(space, { allowDeepLink: true }), true);
    for (const raw of ["botkins://space/a%2fb", "botkins://a@space/b", "botkins://space:99/b", "botkins://space/a/../b", "botkins://join/x", "botkins://space/x?panel=y&panel=z", "mailto:a@b", "tel:1"]) {
      assert.equal(api.isSafeA2uiUrl(raw, { allowDeepLink: true }), false, raw);
    }
    const png = "data:image/png;base64,AAAA";
    assert.ok(api.isSafeA2uiUrl(png, { allowDataImage: true }));
    for (const raw of [space, png, "data:image/svg+xml;base64,AAAA", "data:video/mp4;base64,AAAA", "/other/x", "/media/%2e%2e/x", "http://localhost:01/files/clip"]) {
      assert.equal(api.isSafeA2uiMediaUrl(raw), false, raw);
    }
    for (const raw of ["/media/clip", "botkins-media://clip", "http://127.0.0.1:5000/artifacts/ok"]) {
      assert.equal(api.isSafeA2uiMediaUrl(raw), true);
      assert.equal(api.isSafeA2uiUrl(raw, { allowDeepLink: true }), false);
      assert.equal(api.applyA2uiUrlPolicy(raw, "embed"), undefined);
    }
  });

  test(`${client}: context allowlists canonicalize host and effective port and fail closed`, () => {
    const policy = api.createA2uiUrlPolicy({ media: ["*.Example.com:443", "[::1]:8443"], navigation: ["shop.example", "127.0.0.1"] });
    for (const raw of ["https://a.b%2eEXAMPLE.com./x", "https://x.example.com:443", "https://[0:0::1]:8443"]) {
      assert.equal(api.applyA2uiUrlPolicy(raw, "media", { policy }), raw);
      assert.equal(api.applyA2uiUrlPolicy(raw, "navigation", { policy }), undefined);
    }
    for (const raw of ["https://example.com", "https://evil-example.com", "https://a.example.com.evil", "https://x.example.com:444", "https://[::1]", "/media/clip"]) {
      assert.equal(api.applyA2uiUrlPolicy(raw, "media", { policy }), undefined);
    }
    assert.ok(api.applyA2uiUrlPolicy("https://shop.example:8080", "navigation", { policy }));
    assert.equal(api.applyA2uiUrlPolicy("https://[::ffff:127.0.0.1]", "navigation", { policy }), undefined);
    assert.equal(api.applyA2uiUrlPolicy("https://shop.example", "embed", { policy }), undefined);
    for (const entry of ["", "*", "*.com", "*.10.0.0.1", "*.*.example.com", "a:b", "a:01", "a:", "a:65536", "127.1", "https://x", "a/b", "a@b", "a.", "a%62", "faß.de", "::1", "[::bad::]"]) {
      assert.throws(() => api.createA2uiUrlPolicy({ media: [entry] }), undefined, entry);
    }
  });

  test(`${client}: rewrite once, recheck the baseline and redact only the original`, () => {
    const calls = [];
    const policy = api.createA2uiUrlPolicy({ media: ["images.example"], rewrite: { media: url => { calls.push(url); return "https://proxy.example/ok"; } } });
    const raw = "https://images.example/path?SECRET";
    assert.equal(api.applyA2uiUrlPolicy(raw, "media", { policy }), "https://proxy.example/ok");
    assert.equal(api.applyA2uiUrlPolicy("https://other.example", "media", { policy }), undefined);
    assert.deepEqual(calls, [raw]);
    for (const sanitize of [() => null, () => 1, () => { throw Error(raw); }, () => "javascript:SECRET", () => "http://example.com"]) {
      assert.equal(api.applyA2uiUrlPolicy(raw, "media", { policy: { sanitize } }), undefined);
    }
    for (const [input, expected] of [
      ["https://user:SECRET@cdn.example/x", "https:"], ["https://bad:0443/SECRET", "https:"], ["https://cdn.example/\tSECRET", "https:"],
      ["HTTPS://CDN%2eExample.:443/p?SECRET#x", "https://cdn.example"], ["http://[0:0::1]:8080/SECRET", "http://[::1]:8080"],
      ["https://[::ffff:127.0.0.1]/SECRET", "https://[::ffff:7f00:1]"], ["http://127.1/SECRET", "http:"],
      ["DATA:IMAGE/PNG;charset=SECRET,x", "data:image/png"], ["data:image/svg+xml#SECRET,x", "data:"], ["data:image/png,x\nSECRET", "data:"],
      ["javascript:SECRET", "javascript:"], ["tel:SECRET", "tel:"], ["sk-SECRET:x", "other:"], ["//SECRET", "relative"], [" https://SECRET", "relative"],
    ]) assert.equal(api.redactA2uiUrl(input), expected);
  });

  test(`${client}: openUrl checks activation first; URL_BLOCKED stays local and RPC carries EXECUTION_ERROR`, async () => {
    const reports = [], opened = [], checked = [];
    const options = { dataModel: { next: "https://evil.test/path?SECRET" }, urlPolicy: { sanitize(url, context) { checked.push(context); return null; } },
      onUrlBlocked: problem => reports.push(problem), handlers: { openUrl: url => opened.push(url) } };
    const run = async (url, opts = {}) => {
      const envelope = await api.executeRendererFunctionCall({ functionCallId: "call1", callFunction: { "@call": "openUrl", args: { url } } }, { ...options, ...opts });
      api.validateRendererToAgentMessage(envelope);
      return envelope.rendererFunctionResponse;
    };
    const next = { "@path": "/next" };
    assert.equal((await run(next)).error.code, "USER_ACTIVATION_REQUIRED");
    assert.deepEqual([checked, reports, opened], [[], [], []]);
    const reply = await run(next, { userActivated: true });
    assert.equal(reply.error.code, "EXECUTION_ERROR");
    assert.equal(reply.functionCallId, "call1");
    assert.deepEqual(checked, ["navigation"]);
    assert.equal(reports[0].code, "URL_BLOCKED");
    assert.equal(reports[0].severity, "error");
    assert.match(reports[0].message, /https:\/\/evil\.test/);
    assert.doesNotMatch(JSON.stringify([reply, reports]), /SECRET|path/);
    assert.equal((await run(42, { userActivated: true })).error.code, "INVALID_ARGS");
    assert.deepEqual(opened, []);
    const ok = await run(next, { userActivated: true, urlPolicy: { sanitize: () => "https://safe.example/" } });
    assert.equal(ok.value, null);
    assert.deepEqual(opened, ["https://safe.example/"]);
    const fail = await run(next, { userActivated: true, urlPolicy: undefined, handlers: { openUrl: url => { throw Error(url); } } });
    assert.equal(fail.error.code, "EXECUTION_ERROR");
    assert.doesNotMatch(JSON.stringify(fail), /SECRET/);
    const confirmations = [];
    const handlers = { ...options.handlers, confirmSideEffect: ({ args }) => { confirmations.push(args.url); return true; } };
    assert.equal((await run("javascript:SECRET", { handlers })).error.code, "EXECUTION_ERROR");
    assert.deepEqual(confirmations, []);
    await run(next, { handlers, urlPolicy: { sanitize: () => "https://safe.example/rewritten" } });
    assert.deepEqual(confirmations, ["https://safe.example/rewritten"]);
    assert.equal(opened.at(-1), confirmations[0]);
  });
}

test("recipe links keep their stricter public HTTPS boundary", () => {
  for (const raw of [" https://example.com", "https://example.com:0443", "https://localhost/", "https://10.0.0.1/", "botkins://space/Today"]) assert.equal(isSafePublicHttpsUrl(raw), false);
  const policy = desktop.recipeUrlPolicy({ sanitize: () => "https://127.0.0.1/" });
  assert.equal(desktop.applyA2uiUrlPolicy("https://example.com", "navigation", { policy }), undefined);
  const secret = "https://u:SECRET@example.com/private?token=SECRET";
  const errors = validateRecipePostResolution([{ id: "root", component: "Button", action: { functionCall: { "@call": "openUrl", args: { url: { "@path": "/link" } } } } }], { link: secret });
  assert.match(JSON.stringify(errors), /public HTTPS/);
  assert.doesNotMatch(JSON.stringify(errors), /SECRET|token=/);
  const nested = validateRecipePostResolution([{ id: "root", component: "Checklist", items: { "@path": "/items" } }], { items: [{ href: secret }] });
  assert.match(JSON.stringify(nested), /Nested list item URL/);
  assert.doesNotMatch(JSON.stringify(nested), /SECRET|token=/);
});

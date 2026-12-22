// Avatar, prompt and link inputs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { host, rec, repo, FIXED_NOW, literals, R } from "./lib.mjs";
import * as avatar from "../../../../../mobile/link-host/avatar-activity.mjs";
import * as prompt from "../../../../../mobile/link-host/a2ui-prompt.mjs";
import * as url from "../../../../../mobile/link-host/a2ui-url.mjs";

// The JavaScript answers a function for the one expression name an object has from its prototype
// ("constructor"); Rust answers that name, so the recorder writes the name for a function.
const plain = (x) => (typeof x === "function" ? "constructor" : x);
const odd = [undefined, null, 0, 1, -1, NaN, true, false, [], {}, ["happy"], { state: "happy" }, "", " ", "\n\t", "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];
const files = (...names) => names.map((name) => readFileSync(join(repo, name), "utf8")).join("\n");

export async function run() {
  // ── avatar ──
  const names = [...avatar.AVATAR_EXPRESSIONS, "Happy", " HAPPY ", "needs input", "needs_input", "needs-input", "NEEDS__INPUT", "thumbs up", "thumbs-up", "thumbsup", "thumbs_up", "wave ", "WAVING", "zzz", "Zzz\u00a0", "hold on", "go-go", "a b c", "ｈａｐｐｙ", "İdle", "idle\u2028", "idle\u200b", "tHiNk", "work\u00a0ing", "needs\u00a0input", "ready", "online", "OFFLINE", "constructor", "__proto__", "toString", R("", "x", 300)];
  const triples = [];
  for (const expression of [undefined, "happy", "bogus"]) {
    for (const state of [undefined, "sad", "bogus"]) {
      for (const status of [undefined, "working", "error", "offline", "online", "idle", " Working ", "ERROR", "sleepy", "bogus", "needs input", "constructor", 5, null]) {
        triples.push({ expression, state, status });
      }
    }
  }
  triples.push(undefined, {}, [], { expression: "constructor" }, { status: "toString" });
  for (const t of triples) await rec("avatar", "resolveA2uiAvatarState", [t], (x) => plain(avatar.resolveA2uiAvatarState(x)));
  const emoji = ["👋", "👋👋", "🫡", "🙋", "❤️", "❤", "🧡", "🥰", "😍", "😂", "🤣", "🎉", "🥳", "🏆", "✅", "🚀", "😊", "☀️", "🌟", "👍", "🔥", "😎", "😢", "💔", "👎", "☹️", "🤔", "💭", "😴", "💤", "⚠️", "⚠", "❌", "🚨", "💥", "👍🏽", "🐱", "abc", "  ❤️  ", "hello 👋 there", "\u{1F44B}\uFE0F", "🧑‍🚀", ...odd];
  const greetings = ["hi", "Hi!", "hey there", "Hello, team", "howdy", "yo", "sup", "heya", "hiya", "greetings", "good morning", "Good  Afternoon!", "good evening everyone", "morning", "what's up", "whats up", "what's up there?", "hi, how's it going", "hello how are you", "hi there how is it going?", "hello botkins 😊", "hi 👋", "👋", "👋👋", "👋 👋", "🙂", "hi there friend of mine", "hello?!", "hi there everyone and all of the other people here", R("", "x", 49), R("hi", " ", 60), "  hi  ", "HELLO", "Hello World", "hi 12", "hi a", "hello, how are things", "hi,", "good night", "ｈi", "hi\u2028", "hi\u00a0there", "hi\u00a0", "yo\u3000", ...odd];
  const intents = ["retrying the request", "Reconnecting", "trying again", "back off", "backoff", "restarting server", "waiting on teammate", "pending review", "delegating to a subagent", "queued", "monitoring", "watching logs", "asking Bob to review", "asking bob for input", "connecting to host", "searching the web", "browsing docs", "looking up a thing", "look for it", "reading the page", "reading file", "read email", "read the inbox", "fetching data", "navigating", "inspecting state", "lookup", "query the db", "grep", "glob", "coding", "code", "editing files", "patching", "running tests", "run  command", "running ", "shell", "bash", "build it", "debugging", "commit changes", "refactor", "install deps", "compiling", "linting", "git status", "git", "writing the file", "write code", "creating the script", "planning", "outline the doc", "organize", "organise", "to-do", "todo", "schedule", "breaking this down", "breaking the work\nbreak down", "break it all down", "workflow", "routine", "roadmap", "designing", "architecture", "thinking", "considering options", "reasoning", "pondering", "analyzing", "analysing", "review", "something else", "Working", "", "   ", "RETRY", "Plan\u00a0ahead", "mañana plan", "web", "webcam", "cod", "decode", "contest", "pending\u00a0", "ÀREAD file", ...odd];
  const tools = [["web_search", ""], ["bash", "ls"], ["ask_teammate", ""], ["subagent_x", ""], ["read_agent", "x"], ["task_create", "t"], ["retry_thing", ""], ["gmail_list", ""], ["Grep", "x"], ["edit", ""], ["node_exec", ""], ["unknown", ""], ["", ""], [null, null], [undefined, "Update_Plan"], [undefined, undefined], ["todo", ""], ["sql", ""], ["calendar_create", ""], ["calendar_list", ""], ["view", "file"], ["git", ""], ["gh", "pr"], ["Browser_Click", ""], ["wiki_read", ""], ["how_to_botkins", ""], ["session_search", ""], [5, {}], ["run_command", ""], ["terminal", ""], ["script_command_x", ""], ["routine_list", ""], ["workflow_run", ""], ["today_routine", ""], ["task_interject", ""], ["reconnecting", "now"], ["  ", "  "]];
  for (const [a, b] of tools) await rec("avatar", "intentFromToolStep", [a, b], avatar.intentFromToolStep);
  const texts = [...new Set([...names, ...emoji, ...greetings, ...intents].filter((x) => typeof x === "string" || x?.$rep)), ...odd];
  for (const raw of texts) {
    await rec("avatar", "avatarText", [raw], (r) => [plain(avatar.normalizeAvatarState(r)), avatar.emoteFromEmoji(r), avatar.isGreetingText(r), avatar.busyStateFromIntent(r)]);
  }
  const reqs = [[], [{ kind: "ask" }], [{ kind: "Question" }], [{ kind: "INPUT" }], [{ kind: "secure" }], [{ kind: "approval" }], [{ kind: "approval" }, { kind: "ask" }], [null], [undefined, {}], [{ kind: 5 }], [{}], null, undefined, "ask", {}, [[]], ["ask"], [{ kind: " ask" }]];
  for (const r of reqs) await rec("avatar", "requestAvatarState", [r], avatar.requestAvatarState);
  const emotes = [null, undefined, {}, { state: 5 }, { state: "bogus" }, { state: "happy" }, { state: "happy", at: FIXED_NOW }, { state: "happy", at: FIXED_NOW - 4500 }, { state: "happy", at: FIXED_NOW - 4501 }, { state: "thinking", at: FIXED_NOW - 8000 }, { state: "thinking", at: FIXED_NOW - 8001 }, { state: "wave", at: FIXED_NOW - 100, ttlMs: 50 }, { state: "wave", at: FIXED_NOW - 100, ttlMs: 500 }, { state: "wave", at: FIXED_NOW - 100, ttlMs: 0 }, { state: "wave", at: FIXED_NOW - 100, ttlMs: -5 }, { state: "wave", at: FIXED_NOW - 100, ttlMs: "9" }, { state: "wave", at: "x" }, { state: "wave", at: FIXED_NOW + 99999 }, { state: "tHiNk" }, { state: "hello", at: FIXED_NOW - 4000 }, { state: "love", at: 0, ttlMs: 1e12 }, { state: "constructor" }];
  for (const e of emotes) {
    await rec("avatar", "activeEmoteState", [e, FIXED_NOW], (a, b) => plain(avatar.activeEmoteState(a, b)));
    await rec("avatar", "activeEmoteState", [e, FIXED_NOW + 5000], (a, b) => plain(avatar.activeEmoteState(a, b)));
  }

  // ── prompts ──
  const fence = (body) => `\n\`\`\`json\n${body}\n\`\`\``;
  const act = (head, payload) => `${head}${fence(JSON.stringify(payload))}`;
  const prompts = [
    act('[A2UI action "approve" from surface "s1"]', { version: "1.0", action: { name: "approve" } }),
    act('[A2UI action "approve" from surface "s1": Approve it]', { version: "1.0", action: { name: "approve" } }),
    act('[A2UI action "approve" from surface "s1": ]', { version: "1.0", action: { name: "approve" } }),
    act('[A2UI action "approve" from surface "s1":   Go  ]', { version: "1.0", action: { name: "approve" } }),
    act('[A2UI action from surface "s1"]', { version: "1.0", action: { name: "save_draft" } }),
    act('[A2UI action from surface "s1"]', { version: "1.0", action: {} }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: { userMessage: "  Chose A  ", name: "x" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: { userMessage: "   ", name: "do.thingNow-please_ok" } }),
    act('[A2UI action "ship.itNow" from surface "s1"]', { version: "1.0", action: {} }),
    act('[A2UI action "ship.itNow" from surface "s1"]', { version: "1.0", action: { name: 5 } }),
    act('[A2UI action "ship.itNow" from surface "s1"]', { version: "1.0", action: { name: "" } }),
    act('[A2UI action "a\nb" from surface "s1"]', { version: "1.0", action: {} }),
    act('[A2UI action "a" from surface "s\n1"]', { version: "1.0", action: {} }),
    act('  [A2UI action "x" from surface "s1"]', { version: "1.0", action: { name: "go" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "2.0", action: { name: "go" } }),
    act('[A2UI action "x" from surface "s1"]', { action: { name: "go" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: "go" }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: null }),
    act('[A2UI action "x" from surface "s1"]', null),
    act('[A2UI action "x" from surface "s1"]', [1, 2]),
    act('[A2UI callAgentFunction "f" from surface "s1"]', { version: "1.0", callAgentFunction: { call: "f" } }),
    act("[A2UI callAgentFunction]", { version: "1.0", callAgentFunction: {} }),
    act("[A2UI callAgentFunction]", { version: "1.0", callAgentFunction: "no" }),
    act("[A2UI callAgentFunction]", { version: "1.0", action: { name: "x" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", callAgentFunction: {} }),
    `[A2UI action "x" from surface "s1"]\n\`\`\`json\n{bad json}\n\`\`\``,
    `[A2UI action "x" from surface "s1"]${fence('{"version":"1.0","action":{"name":"go"}}')}\n`,
    `[A2UI action "x" from surface "s1"]${fence('{"version":"1.0","action":{"name":"go"}}')}  `,
    `[A2UI action "x" from surface "s1"]\n\`\`\`json\n{"version":"1.0","action":{"name":"go"}}`,
    `[A2UI action "x" from surface "s1"]\n{"version":"1.0","action":{"name":"go"}}`,
    `[A2UI action "x" from surface "s1"] ${fence('{"version":"1.0","action":{"name":"go"}}')}`,
    "[A2UI action",
    "hello",
    "",
    "  ",
    `[A2UI action "x" from surface "s1"]${fence('{"version":"1.0","action":{"name":"go"}}')}\n\u00a0`,
    `\u00a0[A2UI action "x" from surface "s1"]${fence('{"version":"1.0","action":{"name":"go"}}')}`,
    act('[A2UI action "go" from surface "s1"]', { version: "1.0", action: { name: "go", userMessage: "😀 yes" } }),
    act('[A2UI action "emoji" from surface "s1": 😀 yes]', { version: "1.0", action: { name: "go" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: { name: "camelCaseName.with-dots_and under" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: { name: "..--__" } }),
    act('[A2UI action "x" from surface "s1"]', { version: "1.0", action: { name: "aB" } }),
    ...odd,
  ];
  for (const p of prompts) await rec("prompt", "prompt", [p], (t) => [prompt.a2uiPromptKind(t), prompt.a2uiActionPromptLabel(t)]);

  // ── links ──
  const sources = files("desktop/test/a2ui-url-policy.test.mjs", "desktop/test/a2ui.test.mjs", "desktop/test/a2ui-recipes.test.mjs");
  const found = literals(sources, /^(?:https?:|data:|botkins|javascript:|file:|ftp:|blob:|vbscript:|\/\/|\/|\.\.?\/|[a-z0-9.-]+\.[a-z]{2,}(?:\/|$))/i);
  const links = [
    "https://example.com", "https://example.com/", "https://example.com:443/a?b=c#d", "https://EXAMPLE.com:8443/a", "http://example.com", "http://example.com:80/", "http://example.com:8080",
    "https://user:pass@example.com/", "https://user@example.com/", "https://example.com@evil.com/", "https://example.com:abc/", "https://example.com:99999/", "https://example.com:0/", "https://example.com:/",
    "https://[::1]/", "https://[2001:db8::1]/", "https://[2600:1f18::1]/", "https://[::ffff:127.0.0.1]/", "https://[fe80::1]/", "https://[2001:DB8:0:0:0:0:0:1]/",
    "https://127.0.0.1/", "https://10.0.0.1/", "https://192.168.1.1/", "https://172.16.0.1/", "https://172.31.255.255/", "https://172.32.0.1/", "https://169.254.169.254/", "https://100.64.0.1/", "https://100.127.0.1/", "https://100.128.0.1/", "https://198.18.0.1/", "https://198.19.0.1/", "https://198.20.0.1/", "https://0.0.0.0/", "https://224.0.0.1/", "https://8.8.8.8/", "https://1.1.1.1/", "https://255.255.255.255/",
    "https://0x7f.0.0.1/", "https://0177.0.0.1/", "https://2130706433/", "https://127.1/", "https://1.2.3/", "https://01.02.03.04/", "https://256.1.1.1/", "https://1.2.3.4.5/",
    "https://localhost/", "https://foo.localhost/", "https://printer.local/", "https://host.internal/", "https://x.lan/", "https://x.home/", "https://x.home.arpa/", "https://x.corp/", "https://x.intranet/", "https://x.localdomain/", "https://intranet/", "https://nodots/", "https://a.b/", "https://exämple.com/", "https://xn--e1afmkfd.xn--p1ai/", "https://пример.рф/", "https://ex ample.com/", "https://example.com./", "https://-bad.com/", "https://bad-.com/", "https://a..b/", "https://.com/", R("https://", "a", 64), R("https://", "a", 63) + ".com/", R("https://", "a.", 130),
    "https:///path", "https://", "https:", "https:/example.com", "https:example.com", "HTTPS://example.com", "hTTps://Example.COM/Path", " https://example.com", "https://example.com ", "https://example.com\n", "https://exam\nple.com", "https://example.com/\t", "https://example.com/a b", "https://example.com/%20", "https://example.com/\u0000", "https://example.com/\u202e", "https://example.com/\u200b", "https://example.com/\u007f", "https://example.com/é", "https://example.com/😀", "https://example.com/?q=\\", "https://example.com\\@evil.com/", R("https://example.com/", "a", 4096), R("https://example.com/", "a", 4070), R("https://example.com/", "a", 2030), R("https://example.com/", "a", 2020),
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "vbscript:x", "file:///etc/passwd", "ftp://example.com/", "blob:https://example.com/x", "mailto:a@b.co", "tel:+1555", "sms:+1555", "about:blank", "chrome://settings", "intent://x#Intent;end", "//example.com/", "/relative/path", "./rel", "../rel", "example.com", "www.example.com", "",
    "data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/4AAQ", "data:image/gif;base64,R0lGOD", "data:image/webp;base64,UklGR", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/svg+xml,<svg/>", "data:image/png,abc", "data:image/png;base64,", "data:text/html;base64,PGh0bWw+", "DATA:IMAGE/PNG;BASE64,AAAA", R("data:image/png;base64,", "A", 5000), "data:image/png;base64,AA AA", "data:image/avif;base64,AAAA", "data:image/bmp;base64,AAAA",
    "botkins://space/notes", "botkins://space/notes?panel=files", "botkins://space/notes?panel=", "botkins://space/notes?panel=a%20b", "botkins://space/notes?panel=a&x=y", "botkins://space/", "botkins://space", "botkins://space/a/b", "botkins://space/a%2Fb", "botkins://space/%E0%A4%A", "botkins://space/notes#frag", "botkins://space/notes?panel=files#frag", "BOTKINS://SPACE/Notes", "botkins://space/ notes", "botkins://space/notes?panel=files&panel=tasks", R("botkins://space/", "a", 200), R("botkins://space/notes?panel=", "b", 200), "botkins://space/ünï", "botkins://other/notes", "botkins://", "botkins:space/notes",
    "botkins-media://abc", "botkins-media://abc/def.png", "botkins-media://", "botkins-media://abc?x=1", "BOTKINS-MEDIA://ABC", "botkins-media://../etc", "botkins-media://a/../b", "botkins-media://a/%2e%2e/b", "botkins-media://a b",
    "/media/abc.png", "/media/abc.png?x=1#y", "/media/../etc", "/media/a/./b", "/media/%2e%2e/x", "/media/a%2fb", "/api/media/abc", "/botkins-media/abc", "/other/abc", "http://localhost:8080/media/abc.png", "http://127.0.0.1:3000/media/x", "https://example.com/media/x", "http://localhost/other", "http://[::1]:3000/media/x",
    ...found,
  ];
  const linkSet = [...new Set(links)];
  const contexts = ["media", "navigation", "embed", "bogus", "", undefined];
  const optionSets = [{}, { allowDataImage: true }, { allowDeepLink: true }, { allowDataImage: true, allowDeepLink: true }];
  const nul = (x) => (x === undefined ? null : x);
  for (const raw of [...linkSet, ...odd]) {
    await rec("url", "link", [raw], (r) => [
      host.redactA2uiUrl(r), host.parseSpaceDeepLink(r), host.isSafeA2uiMediaUrl(r), url.isSafePublicHttpsUrl(r),
      host.isSafeA2uiUrl(r), host.isSafeA2uiUrl(r, { allowDataImage: true }), host.isSafeA2uiUrl(r, { allowDeepLink: true }),
      nul(host.applyA2uiUrlPolicy(r, "media", {})), nul(host.applyA2uiUrlPolicy(r, "media", { allowDataImage: true })),
      nul(host.applyA2uiUrlPolicy(r, "navigation", {})), nul(host.applyA2uiUrlPolicy(r, "navigation", { allowDeepLink: true })), nul(host.applyA2uiUrlPolicy(r, "embed", {})),
      host.checkA2uiOpenUrl(r, { surfaceId: "s1" }), host.checkA2uiOpenUrl(r, { surfaceId: "s1", allowDeepLink: false }),
    ]);
  }
  for (const context of contexts) await rec("url", "applyA2uiUrlPolicy", ["https://example.com/x", context, {}], (r, c, o) => host.applyA2uiUrlPolicy(r, c, o));
  for (const context of ["media", "navigation", "embed"]) {
    for (const severity of ["warning", "error"]) await rec("url", "a2uiUrlIssue", ["https://u:p@example.com/a?b=1", context, severity, "surf"], url.a2uiUrlIssue);
  }
  await rec("url", "a2uiUrlIssue", [5, "media", "warning", undefined], url.a2uiUrlIssue);

  // Host policies are described as data; the generator builds the JavaScript policy and Rust builds its own.
  const policies = [
    { media: ["example.com"] },
    { media: ["*.example.com"], navigation: ["example.com:8443"] },
    { navigation: ["example.com", "*.docs.example.com:443"], embed: ["*.example.com"] },
    { media: ["EXAMPLE.com"] },
    { media: ["example.com:80"] },
    { media: [] },
    {},
    { media: ["example.com"], rewrite: { media: "dropQuery" } },
    { media: ["example.com"], navigation: ["example.com"], rewrite: { media: "http", navigation: "internal" } },
    { navigation: ["example.com"], rewrite: { navigation: "same" } },
    { navigation: ["example.com"], rewrite: { navigation: "refuse" } },
    { navigation: ["example.com"], rewrite: { navigation: "throw" } },
    { media: ["example.com"], rewrite: { media: "garbage" } },
  ];
  const rewrites = { dropQuery: (raw) => raw.split("?")[0], http: (raw) => raw.replace(/^https:/, "http:"), internal: () => "botkins://space/notes", same: (raw) => raw, refuse: () => undefined, throw: () => { throw new Error("boom https://secret.example.com/x"); }, garbage: () => 42 };
  const makePolicy = (desc) => url.createA2uiUrlPolicy({ ...desc, rewrite: desc.rewrite && Object.fromEntries(Object.entries(desc.rewrite).map(([k, v]) => [k, rewrites[v]])) });
  const policyLinks = ["https://example.com/a?b=1", "https://cdn.example.com/a?b=1", "https://example.com:8443/", "https://example.com:443/", "https://example.com:80/", "http://example.com/x", "http://example.com:80/x", "https://docs.example.com/a", "https://x.docs.example.com/a", "https://evil.com/a", "https://example.com.evil.com/", "https://evilexample.com/", "botkins://space/notes", "botkins-media://abc", "data:image/png;base64,AAAA", "/media/abc.png", "https://EXAMPLE.com/Path"];
  for (const desc of [...policies, null]) {
    for (const raw of policyLinks) {
      await rec("url", "policy", [desc, raw], (d, r) => {
        const out = [];
        const opts = { allowDataImage: true, allowDeepLink: true };
        for (const context of ["media", "navigation", "embed"]) {
          if (d) out.push(nul(host.applyA2uiUrlPolicy(r, context, { ...opts, policy: makePolicy(d) })));
          out.push(nul(host.applyA2uiUrlPolicy(r, context, { ...opts, policy: url.recipeUrlPolicy(d ? makePolicy(d) : undefined) })));
        }
        if (d) out.push(host.checkA2uiOpenUrl(r, { urlPolicy: makePolicy(d), surfaceId: "s" }));
        return out;
      });
    }
  }
  for (const bad of ["", " ", "a b", "*example.com", "*.", "exam ple.com", "example.com:abc", "example.com/path", "https://example.com", "example.com:", ":80", "[::1]", "[::1]:80", "*.*.example.com", "ex*ample.com", "ünï.com", "Example.COM:0443", "a:1:2"]) {
    await rec("url", "hostPolicyEntry", [bad], (entry) => {
      const policy = url.createA2uiUrlPolicy({ media: [entry] });
      return ["https://example.com/", "https://sub.example.com/", "https://example.com:443/", "https://example.com:80/", "https://a.b/", "https://x/", "https://1.2.3.4/", "https://[::1]/", "https://ex.com:0443/"].map((raw) => policy.sanitize(raw, "media") ?? null);
    });
  }
}

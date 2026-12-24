// `images`: what each provider still needs, choosing one, keys from standard input, the test picture and a retry.
const D = "\u001b[2J\u0007\u202e";
const refuse = { $error: { message: "The service says no.", code: "REFUSED" } };
const providers = [
  { id: "openai", name: "OpenAI", ready: true, model: "gpt-image", hasKey: true },
  { id: "compatible", name: "Compatible", ready: false, needs: "an address", server: "", serverDefault: "http://127.0.0.1:1", hasKey: false },
  { id: "a1111", name: "A1111", ready: false, server: "http://x.test" },
  { id: "comfyui", ready: false, needs: "x", server: "" },
  { id: "a-very-long-provider", ready: true },
];
const status = { provider: "openai", ready: true, aspect: "1:1", providers };
const none = { ready: false, needs: "a provider", aspect: "3:2", providers: [] };
const cases = [];
const add = (name, argv, replies, more) => cases.push({ name: "images " + name, argv: ["images", ...argv], replies, ...more });
const get = (value) => ({ "images.get": value });

add("show", ["show"], get(status));
add("show refresh", ["show", "--refresh"], get(status));
add("show json", ["show", "--json"], get(status));
add("show nothing", ["show"], get(none));
add("show unknown provider", ["show"], get({ ...status, provider: "odd" + D, ready: false }));
add("show dirty", ["show"], get({ provider: "openai", ready: false, needs: "n" + D, aspect: "1:1", providers: [{ id: "openai", name: "O" + D, ready: false, needs: "n" + D, model: "m" + D, server: "s" + D }] }));
add("show refused", ["show"], get(refuse));
add("show words", ["show", "x"], {});

const set = (value = status) => ({ "images.set": value });
add("set provider", ["set", "--provider", " OpenAI "], set());
add("set none", ["set", "--provider", "none"], set(none));
add("set bad provider", ["set", "--provider", "dalle"], set());
add("set aspect", ["set", "--aspect", "16:9", "--json"], set());
add("set bad aspect", ["set", "--aspect", "5:4"], set());
add("set model", ["set", "--model", "openai=gpt-image-2", "--model", "FAL = x=y ", "--model", "gemini="], set());
add("set model chatgpt", ["set", "--model", "chatgpt=x"], set());
add("set model no equals", ["set", "--model", "openai"], set());
add("set server cannot ask", ["set", "--server", "compatible=http://x.test"], set());
add("set server yes", ["set", "--server", "compatible=http://x.test", "--server", "a1111=", "--yes"], set());
add("set server keyless", ["set", "--server", "a1111=http://x.test"], set());
add("set server bad", ["set", "--server", "openai=http://x.test"], set());
add("set route", ["set", "--azure-route", "mai"], set());
add("set bad route", ["set", "--azure-route", "x"], set());
add("set nothing", ["set"], set());
add("set words", ["set", "x", "--provider", "openai"], set());
add("set refused", ["set", "--provider", "openai"], set(refuse));

const key = (has, extra = {}) => ({ "images.get": { providers: [{ id: "openai", hasKey: has }] }, "images.key": (args) => ({ hasKey: args[1] !== null }), ...extra });
add("key save", ["key", "openai"], key(false), { stdin: "sk-test\n" });
add("key save upper", ["key", " OpenAI "], key(false), { stdin: "sk-test" });
add("key save json", ["key", "openai", "--json"], key(false), { stdin: "sk-test" });
add("key empty", ["key", "openai"], key(false), { stdin: "  \n" });
add("key replace cannot ask", ["key", "openai"], key(true), { stdin: "sk-test" });
add("key replace", ["key", "openai", "--yes"], key(true), { stdin: "sk-test" });
add("key remove none", ["key", "openai", "--remove"], key(false));
add("key remove none json", ["key", "openai", "--remove", "--json"], key(false));
add("key remove cannot ask", ["key", "openai", "--remove"], key(true));
add("key remove", ["key", "openai", "--remove", "--yes"], key(true));
add("key no providers", ["key", "fal"], { "images.get": {}, "images.key": { hasKey: true } }, { stdin: "k" });
add("key other provider", ["key", "a1111"], {});
add("key usage", ["key"], {});
add("key two", ["key", "openai", "x"], {});
add("key refused", ["key", "openai"], key(false, { "images.key": refuse }), { stdin: "sk" });
add("key get refused", ["key", "openai"], { "images.get": refuse }, { stdin: "sk" });

const test = (value) => ({ "images.test": value });
add("test ok", ["test"], test({ ok: true, provider: "openai", model: "m", ms: 1250, image: { width: 1024, height: 768 } }));
add("test ok bare", ["test"], test({ ok: true, provider: "fal", ms: 1000 }));
add("test ok rounds", ["test"], test({ ok: true, provider: "fal", ms: 1049, image: {} }));
add("test failed", ["test"], test({ ok: false, failure: { message: "Bad key.", detail: "401" } }));
add("test failed bare", ["test"], test({ ok: false, failure: { message: "Bad key." } }));
add("test failed json", ["test", "--json"], test({ ok: false, failure: { message: "Bad key." } }));
add("test dirty", ["test"], test({ ok: false, failure: { message: "m" + D, detail: "d" + D } }));
add("test refused", ["test"], test(refuse));
add("test words", ["test", "x"], {});
add("retry", ["retry", "c1", "r1", "i1"], { "images.retry": {} });
add("retry json", ["retry", "c1", "r1", "i1", "--json"], { "images.retry": { ok: true } });
add("retry few", ["retry", "c1", "r1"], {});
add("retry refused", ["retry", "c1", "r1", "i1"], { "images.retry": refuse });
export default cases;

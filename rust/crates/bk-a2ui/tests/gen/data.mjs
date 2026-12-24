// Data model paths, dynamic values, formats, labels, tables, and the catalog helpers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { host, rec, repo, share, R, F } from "./lib.mjs";

const fixtures = join(repo, "desktop/test/fixtures/a2ui-v1_0");
const nul = (x) => (x === undefined ? null : x);

export const MODEL = {
  user: { name: "Ada", age: 36, tags: ["a", "b"], active: true, nick: null, score: 0 },
  items: [{ label: "One", n: 1, title: "T1" }, { label: "Two", n: 2 }, { n: 3, name: "third" }],
  n: 5, s: "hello", e: "", f: false, z: 0, nan: null,
  nested: { a: { b: { c: 1 } } }, "a/b": "slash", "m~n": "tilde", "0": "zero", list: ["x", "y", "z"], price: 1234.5, big: 12345678901234567890,
  ts: "2026-01-15T12:30:45Z", constructor: { x: 1 }, mixed: [1, "a", null, true, { label: "L" }, [1, 2]], obj: { label: "Lbl", value: 3 }, objn: { title: "Ttl" }, objv: { value: 7 }, objo: { other: 1 }, objd: { name: { x: 1 } },
  amount: 99.999, neg: -42.5, tiny: 0.000001, whole: 3, list3: ["only"], empty: [], emptyObj: {}, valid: { valid: false }, validTrue: { valid: true },
  status: { a: "done", b: "pending", c: true }, answers: { q1: "A", q2: ["B", "C"] }, flag: true, str5: "12345", date: "2026-03-04", time: "13:05:09",
  "key with space": 1, "ünï": 2, "😀": 3, deep: { l1: { l2: { l3: { l4: { l5: "deep" } } } } },
};

const pointers = ["", "/", "/user", "/user/name", "user/name", "/user/age", "/user/tags", "/user/tags/0", "/user/tags/1", "/user/tags/2", "/user/tags/-1", "/user/tags/01", "/user/tags/1.0", "/user/tags/ 1", "/user/tags/1e0", "/user/tags/0x1", "/user/tags/length", "/items/0/label", "/items/2/name", "/items/3", "/items/-1/label", "/n", "n", "/s", "/e", "/f", "/z", "/nested/a/b/c", "/nested/a/b", "/nested/x", "/a~1b", "/a/b", "/m~0n", "/m~n", "/0", "/list/0", "/key with space", "/ünï", "/😀", "/constructor", "/constructor/x", "/__proto__", "/__proto__/x", "/prototype", "/user/__proto__/x", "/user/constructor", "/toString", "/hasOwnProperty", "/user/hasOwnProperty", "/user/nick", "/user/nick/x", "/s/length", "/s/0", "//", "///s", "/user//name", "/user/", "/deep/l1/l2/l3/l4/l5", "~", "/~", "/~2", "/~0", "/~1", "/a~", "/%20", "/user%2Fname", R("", "x", 300), R("/", "a/", 100), 5, null, undefined, {}, [], true];
const scopes = ["", "/items/0", "/items/1/", "/items/9", "/user", "/nested/a", "items/0", "/"];
const seg = (n) => `/${"s".repeat(n)}`;

export async function run() {
  // ── JSON values, pointers ──
  const deepObjLocal = 0; const deepObj = (n, leaf = 1) => { let v = leaf; for (let i = 0; i < n; i++) v = { a: v }; return v; };
  const deepArr = (n) => { let v = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i]));
  const sanitizeInputs = [null, true, 0, -0, 1.5, 1e21, "s", "", [], {}, [1, [2, { a: 3 }]], { a: 1, b: [1, 2], c: { d: null } }, { __proto__: 1 }, JSON.parse('{"__proto__":{"x":1}}'), JSON.parse('{"a":{"constructor":1}}'), JSON.parse('{"prototype":1}'), JSON.parse('{"a":[{"__proto__":1}]}'), deepObj(5), deepObj(20), deepObj(21), deepObj(40), deepArr(20), deepArr(21), R("", "x", 10000), R("", "x", 100000), { s: R("", "x", 70000) }, Array.from({ length: 1000 }, (_, i) => i), Array.from({ length: 1001 }, (_, i) => i), wide, { "": 1 }, { "1": 1, b: 2, "0": 3, a: 4 }, { "-1": 1, "01": 2, "4294967295": 3, "4294967294": 4 }, [undefined, null], { u: undefined }, "😀", "\u2028"];
  for (const v of sanitizeInputs) await rec("data", "sanitizeJsonValue", [v], (x) => host.sanitizeJsonValue(x));
  for (const p of ["", "/", "/a", "/a/b", "a/b", "/a~1b", "/a~0b", "/~01", "/~10", "//", "/a/", "/ü/😀", "x/y/z", "~", "/~", "/~2", "/a~1~1b"]) {
    await rec("data", "splitPointer", [p], host.splitPointer);
    await rec("data", "decodePointerToken", [p], host.decodePointerToken);
  }
  for (const p of pointers) {
    await rec("data", "getDataAtPointer", [share("model", MODEL), p, ""], host.getDataAtPointer);
    for (const scope of pointers.indexOf(p) < 40 ? ["/items/0", "items/1/", "/user"] : []) await rec("data", "getDataAtPointer", [share("model", MODEL), p, scope], host.getDataAtPointer);
  }
  for (const [model, p] of [[null, "/a"], [5, "/a"], ["s", "/0"], [[1, 2], "/0"], [[1, 2], "/1"], [[1, 2], "/2"], [{ a: [1] }, "/a/0"], [{}, "/toString"]]) await rec("data", "getDataAtPointer", [model, p, ""], host.getDataAtPointer);
  const setCases = [
    [{}, "/a", 1], [{}, "/a/b/c", 1], [{}, "/a/0", 1], [{}, "/a/0/b", 1], [{ a: [1, 2, 3] }, "/a/1", null], [{ a: [1, 2, 3] }, "/a/5", 9], [{ a: [1, 2, 3] }, "/a/-1", 9], [{ a: [1, 2, 3] }, "/a/x", 9], [{ a: [1, 2, 3] }, "/a/1000", 9], [{ a: [1, 2, 3] }, "/a/1001", 9], [{ a: [1] }, "/a/0/b", 2],
    [{ a: 1 }, "/a", null], [{ a: 1 }, "/b", null], [{ a: 1 }, "/a/b", 2], [{ a: "s" }, "/a/b", 2], [{ a: null }, "/a/b", 2], [{}, "/__proto__/x", 1], [{}, "/a/__proto__", 1], [{}, "/constructor", 1], [{}, "/a/prototype/x", 1], [{ a: 1 }, "", { b: 2 }], [{ a: 1 }, "/", { b: 2 }], [{ a: 1 }, "", null], [{ a: 1 }, "", 5], [{ a: 1 }, "", [1]], [{ a: 1 }, "", "x"], [{ a: 1 }, undefined, { z: 1 }], [{ a: 1 }, null, null],
    [null, "/a", 1], [5, "/a", 1], [[1], "/a", 1], ["s", "/a", 1], [{ a: { b: 1 } }, "/a/b", { c: 1 }], [{}, "/a~1b", 1], [{}, "/a~0b", 1], [{}, "/a b", 1], [{}, "/😀", 1], [{ items: [] }, "/items/0/label", "x"], [{ items: [] }, "/items/2", "x"], [{}, "/a", R("", "x", 70000)], [{ big: R("", "x", 60000) }, "/b", R("", "y", 10000)], [{}, "/a", [1, 2, 3]], [{}, "/a", { __proto__: 1 }], [{ a: [1, 2] }, "/a/-", 3], [{}, "/0", 1], [{}, "/a/0/0", 1], [{ a: {} }, "/a/0", 1], [{ a: [] }, "/a/0", 1], [{ a: [[]] }, "/a/0/0", 1], [{ a: 1 }, "/a/0", 1],
  ];
  for (const [m, p, v] of setCases) await rec("data", "setDataAtPointer", [m, p, v], host.setDataAtPointer);

  // ── dynamic values ──
  const ctxs = [{}, { scopePath: "/items/1", itemIndex: 1 }, { scopePath: "/items/0/", itemIndex: 0, themeMode: "dark" }, { themeMode: "dark" }, { themeMode: "light" }, { themeMode: "sepia" }, { itemIndex: 4 }, { itemIndex: "2" }];
  const call = (name, args) => ({ "@call": name, args });
  const path = (p) => ({ "@path": p });
  const lit = [undefined, null, 0, 1, -3, 2.5, NaN, "", "x", " x ", "5", "1e3", "0x10", "  7  ", "Infinity", "-0", true, false, [], ["a", 1, "b"], ["x"], {}, { a: 1 }, { valid: true }, { valid: false }, { valid: "yes" }, { "@path": "/s" }, { "@path": "/user/name" }, { "@path": "/n" }, { "@path": "/missing" }, { "@path": 5 }, { "@path": "/items/0/label" }, { "@path": "label" }, { "@path": "n" }, { "@path": "/user/tags" }, { "@path": "/mixed" }, { "@path": "/e" }, { "@path": "/f" }, { "@path": "/z" }, { "@path": "/str5" }, { "@path": "/valid" }, { "@path": "/obj" }, { "@path": "/emptyObj" }, { "@path": "/empty" }, { "@path": "/list" }, { "@call": "unknownFn", args: {} }, { "@call": 5 }, { "@call": "not", args: { value: true } }, { "@path": "/a", "@call": "not" }, { "@call": "not", "@path": "/s" }];
  const calls = [
    call("@index", {}), call("@index", { offset: 2 }), call("@index", { offset: -1 }), call("@index", { offset: "3" }), call("@index", { offset: "x" }), call("@index", { offset: null }), call("@index", { offset: path("/n") }), call("@index", { offset: {} }), call("@index", { offset: [] }), call("@index", { offset: true }), call("@index", { offset: 1.5 }), call("@index", { offset: "" }), call("@index"), { "@call": "@index" },
    call("required", { value: "x" }), call("required", { value: "" }), call("required", { value: "  " }), call("required", { value: [] }), call("required", { value: [0] }), call("required", { value: 0 }), call("required", { value: false }), call("required", { value: null }), call("required", {}), call("required", { value: path("/s") }), call("required", { value: path("/e") }), call("required", { value: path("/missing") }), call("required", { value: {} }), call("required", { value: path("/empty") }),
    call("regex", { value: "abc", pattern: "^a" }), call("regex", { value: "abc", pattern: "^b" }), call("regex", { value: "abc", pattern: "" }), call("regex", { value: "abc", pattern: "(" }), call("regex", { value: "abc", pattern: R("", "a", 257) }), call("regex", { value: "abc", pattern: R("", "a", 256) }), call("regex", { value: "abc" }), call("regex", { pattern: "^$" }), call("regex", { value: null, pattern: "^$" }), call("regex", { value: 5, pattern: "^\\d$" }), call("regex", { value: "é", pattern: "^\\w$" }), call("regex", { value: "é", pattern: "^\\p{L}$" }), call("regex", { value: "😀", pattern: "^.$" }), call("regex", { value: "a1", pattern: "^[a-z]\\d$" }), call("regex", { value: "ab", pattern: "(?<x>a)\\k<x>" }), call("regex", { value: "aa", pattern: "(a)\\1" }), call("regex", { value: "ab", pattern: "a(?=b)" }), call("regex", { value: "ba", pattern: "(?<=b)a" }), call("regex", { value: "a", pattern: "a{2,1}" }), call("regex", { value: "a-b", pattern: "[\\w-]+" }), call("regex", { value: "a", pattern: "\\-" }), call("regex", { value: "ab", pattern: "a\\/b?" }), call("regex", { value: "x", pattern: path("/s") }), call("regex", { value: "Hello", pattern: "^hello$" }), call("regex", { value: "a\nb", pattern: "^b$" }), call("regex", { value: "a\nb", pattern: "a.b" }), call("regex", { value: "A", pattern: "\\u{41}" }), call("regex", { value: "\u00a0", pattern: "^\\s$" }), call("regex", { value: "a", pattern: "[[:alpha:]]" }), call("regex", { value: "a", pattern: "a++" }), call("regex", { value: "a", pattern: "(?i)a" }),
    call("length", { value: "abc", min: 3, max: 3 }), call("length", { value: "abc", min: 4 }), call("length", { value: "abc", max: 2 }), call("length", { value: "😀😀", max: 2 }), call("length", { value: "😀😀", min: 3 }), call("length", { value: "é", min: "1" }), call("length", { value: "", min: 0 }), call("length", { value: null, min: 1 }), call("length", { value: "a", min: "x" }), call("length", { value: "a", max: null }), call("length", { min: 1 }), call("length", { value: path("/s"), min: 5, max: 5 }), call("length", { value: [1, 2, 3], max: 5 }), call("length", { value: "a", min: path("/n") }),
    call("numeric", { value: 5, min: 1, max: 10 }), call("numeric", { value: "5", min: 6 }), call("numeric", { value: "abc" }), call("numeric", { value: "" }), call("numeric", { value: null }), call("numeric", {}), call("numeric", { value: 5, max: 4 }), call("numeric", { value: "0x10" }), call("numeric", { value: "1e3", max: 1000 }), call("numeric", { value: true }), call("numeric", { value: [] }), call("numeric", { value: [5] }), call("numeric", { value: "  7 " }), call("numeric", { value: 5, min: "a" }), call("numeric", { value: Infinity }), call("numeric", { value: "-0" }),
    call("email", { value: "a@b.co" }), call("email", { value: " a@b.co " }), call("email", { value: "a@b" }), call("email", { value: "a b@c.de" }), call("email", { value: "@b.co" }), call("email", { value: "a@@b.co" }), call("email", { value: "a@b.c" }), call("email", { value: "a@b.c d" }), call("email", { value: null }), call("email", { value: 5 }), call("email", { value: "ü@ü.de" }), call("email", { value: "a@b.co\n" }), call("email", { value: "a\u00a0@b.co" }),
    call("formatString", { value: "Hi ${/user/name}" }), call("formatString", { value: "Hi ${ /user/name }" }), call("formatString", { value: "\\${/user/name}" }), call("formatString", { value: "${/missing}|${/user/nick}|${/n}|${/f}|${/user/tags}|${/obj}" }), call("formatString", { value: "${now()}" }), call("formatString", { value: "${ now() }" }), call("formatString", { value: "no vars" }), call("formatString", { value: "${}" }), call("formatString", { value: "${/user/name" }), call("formatString", { value: "$${/n}" }), call("formatString", { value: "${/n}${/n}" }), call("formatString", { value: null }), call("formatString", {}), call("formatString", { value: 5 }), call("formatString", { value: "${label}" }), call("formatString", { value: path("/s") }), call("formatString", { value: "${/items/0/label} ${/big} ${/price} ${/tiny}" }), call("formatString", { value: "\\\\${/n}" }), call("formatString", { value: "${/a}}" }), call("formatString", { value: "${/a${/n}}" }), call("formatString", { value: "${${/n}}" }),
    call("pluralize", { value: 0, zero: "none", one: "one", other: "many" }), call("pluralize", { value: 1, zero: "none", one: "one", other: "many" }), call("pluralize", { value: 2, two: "pair", other: "many" }), call("pluralize", { value: 2, other: "many" }), call("pluralize", { value: 5, one: "one", other: "many" }), call("pluralize", { value: 1, other: "many" }), call("pluralize", { value: 0, other: "many" }), call("pluralize", { value: 0, zero: null, other: "many" }), call("pluralize", { value: 1 }), call("pluralize", { value: "1", one: "uno", other: "x" }), call("pluralize", { value: null, zero: "z", other: "o" }), call("pluralize", {}), call("pluralize", { value: 3, other: 7 }), call("pluralize", { value: 3, other: null }), call("pluralize", { value: 1, one: path("/s"), other: "x" }), call("pluralize", { value: 1.0, one: "1", other: "x" }), call("pluralize", { value: path("/n"), other: { "@call": "formatNumber", args: { value: path("/n") } } }),
    call("and", { values: [true, 1, "x"] }), call("and", { values: [true, 0] }), call("and", { values: [] }), call("and", {}), call("and", { values: "x" }), call("and", { values: [{ valid: true }, { valid: false }] }), call("and", { values: [path("/s"), path("/n")] }), call("and", { values: [path("/missing")] }), call("or", { values: [false, 0, ""] }), call("or", { values: [false, "x"] }), call("or", { values: [] }), call("or", {}), call("or", { values: [{ valid: false }, [] ] }), call("or", { values: [{}, NaN] }),
    call("not", { value: true }), call("not", { value: 0 }), call("not", { value: "" }), call("not", { value: "x" }), call("not", {}), call("not", { value: path("/f") }), call("not", { value: { valid: true } }), call("not", { value: { a: 1 } }), call("not", { value: [] }), call("not", { value: NaN }),
    call("getThemeMode", {}), { "@call": "getThemeMode" },
  ];
  const fmtNumber = [];
  for (const value of [0, 1, -1, 1234.5, 1234567.891, 0.5, 1.005, 2.5, 0.000001, 1e21, 1e-7, 123456789012345680000, 99.999, -0.4, -42.5, 1e15, 9007199254740993, "12.5", " 7 ", "abc", "", null, true, [], [3], "1e3", "0x1f", Infinity, NaN, 0.1 + 0.2, 1.45, 8.345, 0.045, 1e9, 4.35, 10.075, 100, 1000, 999999.995, -1234.5678, 5e-324, 123456.789e3]) {
    for (const extra of [{}, { decimals: 0 }, { decimals: 2 }, { decimals: 3, grouping: false }, { grouping: false }, { decimals: 20 }, { decimals: 21 }, { decimals: -1 }, { decimals: 1.5 }, { decimals: "2" }, { grouping: 0 }, { grouping: "" }, { decimals: null }]) {
      if (value !== 1234567.891 && value !== 1234.5 && value !== 0.5 && value !== 1.005 && Object.keys(extra).length > 2) continue;
      if (typeof value !== "number" && Object.keys(extra).length) continue;
      fmtNumber.push(call("formatNumber", { value, ...extra }));
    }
  }
  const fmtCurrency = [];
  for (const value of [0, 1, -1, 1234.5, 1234567.891, 0.5, 99.999, 0.005, 12.345, 1e9, -0.001, "12.5", "x", null, 1e21]) {
    for (const currency of [undefined, "USD", "usd", "EUR", "GBP", "JPY", "KRW", "BHD", "KWD", "CLP", "CAD", "AUD", "MXN", "INR", "CNY", "CHF", "BRL", "SEK", "ZZZ", "US", "usdd", "", null, "12", "€", "BTC", "XAU", "IDR", "VND", "TWD", "HKD", "NZD", "SGD", "RUB", "TRY", "ZAR", "PLN", "ILS", "THB", "PHP"]) {
      if (typeof value !== "number" && currency && !["USD", "eur"].includes(currency)) continue;
      if (currency && !["USD", "usd"].includes(currency) && ![1234.5, -1, 0, 99.999, 1234567.891, 0.5, 0.005].includes(value)) continue;
      fmtCurrency.push(call("formatCurrency", { value, ...(currency === undefined ? {} : { currency }) }));
    }
  }
  for (const [value, extra] of [[1234.5, { decimals: 0 }], [1234.5, { decimals: 4 }], [1234.5, { grouping: false }], [1234.5, { decimals: 0, grouping: false }], [1234.5, { decimals: 21 }], [0.5, { decimals: 0 }], [2.5, { decimals: 0 }]]) {
    for (const currency of ["USD", "JPY", "EUR", "BHD"]) fmtCurrency.push(call("formatCurrency", { value, currency, ...extra }));
  }
  const dateRaws = ["2026-01-15T12:30:45Z", "2026-01-15T12:30:45.123Z", "2026-01-15T12:30:45", "2026-01-15T12:30", "2026-01-15T12:30:45+02:00", "2026-01-15T12:30:45-0500", "2026-01-15", "2026-01", "2026", "2026-07-04T23:59:59Z", "2026-03-08T02:30:00", "2026-03-08T07:30:00Z", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "2026-12-31T23:59:59.999Z", "2026-02-29", "2026-13-01", "2026-01-32", "2025-02-28T24:00:00Z", "2026-01-15 12:30:45", "2026-01-15 12:30", "2026/01/15", "01/15/2026", "1/5/2026", "15 Jan 2026", "Jan 15, 2026", "January 15, 2026 3:04 PM", "Thu, 15 Jan 2026 12:30:45 GMT", "Thu Jan 15 2026 12:30:45 GMT-0500", "12:30", "noon", "", " ", "abc", "now", "1768480245123", "-000001-01-01T00:00:00Z", "0000-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1969-12-31T23:59:59Z", "275760-09-13T00:00:00Z", "2026-01-15T12:30:45z", "2026-01-15t12:30:45Z", "2026-01-15T12:30:45.1Z", "2026-01-15T12:30:45.123456Z", "2026-01-15T12:30:45+05:30", "2026-01-15T12:30:45+0530", "2026-01-15T12:30:45+05", "2026-W03", "20260115", "2026-015", "2026-1-5", "Jan 2026", "2026-01-15T25:00:00Z", "2026-01-15T12:60:00Z", "2026-01-15T12:30:60Z", 0, 1768480245123, 1768480245, -1, 8.64e15 + 1, 1e20, NaN, Infinity, null, true, false, [], {}, [2026], { a: 1 }, { "@call": "now" }, 1e12, -62135596800000];
  const patterns = ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "EEEE, MMMM d, yyyy", "EEE", "E, MMM d", "h:mm a", "hh:mm a", "H:mm", "MM/dd/yy", "M/d/yy", "yy", "MMMM", "MMM", "d", "dd", "a", "mm:ss", "yyyyMMdd", "'literal'", "yyyy 'at' h a", "", "ZZZ", "zzz", "G", "Q", "w", "S", "SSS", "x", "yyyy-MM-ddTHH:mm:ssZ", "dd MMM yyyy", "MMMMM", "EEEEE", "hhh", "HHH", "mmm", "yyy", "yyyyy", "aaa", "d MMM, yyyy", "EEEE d", "MM-dd-yyyy hh:mm a"];
  const dates = [];
  for (const raw of dateRaws) {
    dates.push(call("formatDate", { value: raw, format: "yyyy-MM-dd HH:mm:ss EEE MMM a" }));
  }
  for (const format of patterns) {
    for (const raw of ["2026-07-04T23:59:59Z", 1768480245123]) dates.push(call("formatDate", { value: raw, format }));
  }
  dates.push(call("formatDate", { value: "2026-01-15" }), call("formatDate", { format: "yyyy" }), call("formatDate", { value: "2026-01-15", format: null }), call("formatDate", { value: "2026-01-15", format: 5 }), call("formatDate", { value: path("/ts"), format: "MMM d" }), call("formatDate", { value: path("/date"), format: "yyyy" }), call("formatDate", { value: { "@call": "formatString", args: { value: "${now()}" } }, format: "yyyy-MM-dd HH:mm" }), call("formatDate", { value: path("/s"), format: path("/s") }));
  const all = [...lit, ...calls, ...fmtNumber, ...fmtCurrency, ...dates];
  for (const v of all) {
    await rec("dynamic", "dyn", [v, share("model", MODEL), {}], dynBundle);
  }
  for (const ctx of ctxs.slice(1)) {
    for (const v of [{ "@path": "label" }, { "@path": "/s" }, { "@path": "n" }, call("@index", {}), call("@index", { offset: 1 }), call("getThemeMode", {}), call("formatString", { value: "${label} ${/s}" }), { "@path": "../x" }, { "@path": "title" }, { "@path": "" }, { "@path": "/" }, "plain", call("not", { value: { "@path": "n" } })]) {
      await rec("dynamic", "dyn", [v, share("model", MODEL), ctx], dynBundle);
    }
  }
  // depth: a call nested inside calls (limit 12)
  let nested = "x";
  for (let i = 0; i < 16; i++) { nested = call("formatString", { value: nested }); await rec("dynamic", "dyn", [nested, share("model", MODEL), {}], dynBundle); }
  let nestedNot = true;
  for (let i = 0; i < 16; i++) { nestedNot = call("not", { value: nestedNot }); await rec("dynamic", "dyn", [nestedNot, share("model", MODEL), {}], dynBundle); }
  let nestedAnd = true;
  for (let i = 0; i < 16; i++) { nestedAnd = call("and", { values: [nestedAnd] }); await rec("dynamic", "dyn", [nestedAnd, share("model", MODEL), {}], dynBundle); }
  for (const model of [null, 5, "x", [], [1], {}, undefined]) await rec("dynamic", "dyn", [{ "@path": "/a" }, model, {}], dynBundle);
  for (const ctx of ["x", 5, [], undefined]) await rec("dynamic", "dyn", [{ "@path": "/s" }, share("model", MODEL), ctx], dynBundle);

  // ── templates, nutrition, confirm ──
  const templates = ["Hello {{user.name}}", "Hello {{ user.name }}", "{{/user/name}}", "{{user/name}}", "{{s}}", "{{n}}", "{{f}}", "{{z}}", "{{missing}}", "{{user.nick}}", "{{user.tags}}", "{{items}}", "{{mixed}}", "{{obj}}", "{{objn}}", "{{objv}}", "{{objo}}", "{{objd}}", "{{emptyObj}}", "{{empty}}", "{{ }}", "{{}}", "{{{n}}}", "{{n}", "{n}}", "{{n}}{{s}}", "a {{n}} b {{s}} c", "{{label}}", "{{items.0.label}}", "{{/items/1/n}}", "{{items.0.label}}-{{items.1.label}}", "no braces", "", "{{a.b.c}}", "{{nested.a.b.c}}", "{{user.tags.0}}", "{{list}}", "{{list3}}", "{{valid}}", "{{constructor}}", "{{__proto__}}", "{{ü}}", "{{key with space}}", "{{ 😀 }}", "{{ n }}x{{ n }}", "{{\nn\n}}", "{{n\t}}", "{{a{{n}}b}}", "{{/}}", "{{.}}", "{{..}}", "{{user..name}}", "{{user.name.}}", "{{/user.name}}", "{{ /user/name }}", "{{price}}", "{{big}}", "{{tiny}}", "{{amount}}", "{{neg}}", "{{date}}"];
  const tctxs = [{}, { scopePath: "/items/0", itemIndex: 0 }, { scopePath: "/items/1", itemIndex: 1 }, { scopePath: "/user", itemIndex: 0 }];
  for (const t of templates) for (const ctx of tctxs) await rec("labels", "interpolateA2uiTemplate", [t, share("model", MODEL), ctx], host.interpolateA2uiTemplate);
  for (const t of [{ "@path": "/s" }, { "@path": "/missing" }, { "@call": "formatString", args: { value: "Hi {{user.name}}" } }, { "@path": "/user/name" }, null, undefined, 5, true, [], {}, { a: 1 }, { "@call": "formatString", args: { value: "{{n}}" } }]) await rec("labels", "interpolateA2uiTemplate", [t, share("model", MODEL), {}], host.interpolateA2uiTemplate);
  const nutr = [undefined, null, {}, [], 5, { title: "T" }, { title: { "@path": "/s" }, subtitle: "S", servings: 4, servingSize: "1 cup", calories: { "@path": "/n" }, footnote: " F " }, { title: 0, calories: NaN }, { title: " ", calories: "  120 " }, { title: true, servings: false }, { title: [], calories: {} },
    { nutrients: [{ name: "Fat", amount: "5g", dailyValue: 10 }, { name: "Sat", amount: "1g", dailyValue: "5", indent: 1 }, { name: "Sodium", amount: 200, dailyValue: "5.5", indent: 7 }, { name: "Trans", indent: -3, bold: true }, { name: "X", indent: 1.5 }, { name: "Y", indent: "1", bold: false }, { name: "", amount: "1" }, { name: " " }, { amount: "1" }, "string", null, 5, [], { name: { "@path": "/s" }, amount: { "@path": "/n" }, dailyValue: { "@path": "/z" } }, { name: "D", dailyValue: "10%" }, { name: "D2", dailyValue: "1e3" }, { name: "D3", dailyValue: "12." }, { name: "D4", dailyValue: ".5" }, { name: "D5", dailyValue: Infinity }, { name: "bold", bold: "yes" }] },
    { nutrients: { "@path": "/mixed" } }, { nutrients: { "@path": "/items" } }, { nutrients: { "@path": "/missing" } }, { nutrients: { "@call": "not", args: { value: 1 } } }, { nutrients: "text" }, { nutrients: { a: 1 } },
    { vitamins: [{ name: "Vit D", amount: "2mcg", dailyValue: 10, bold: true }, { name: "Iron", indent: 0 }], nutrients: [{ name: "Carbs", indent: 0 }] },
    { nutrients: Array.from({ length: 45 }, (_, i) => ({ name: `N${i}`, amount: i })), vitamins: Array.from({ length: 41 }, (_, i) => ({ name: `V${i}` })) }];
  for (const comp of nutr) for (const ctx of [{}, { scopePath: "/items/0" }]) await rec("labels", "resolveNutritionFacts", [comp, share("model", MODEL), ctx], host.resolveNutritionFacts);
  const names = ["delete", "Delete item", "remove_all", "destroy", "drop table", "purge", "wipe", "revoke", "unlock", "disarm", "unarm", "merge", "force-push", "force push", "force_push", "forcepush", "terminate", "erase", "cancel-subscription", "cancel subscription", "flag-cancel", "cancel", "approve", "save", "deleted", "undelete", "x.delete.y", "x:delete:y", "x/delete/y", "x-delete-y", "x_delete_y", "DELETE", "ＤＥＬＥＴＥ", "deleteAll", "removeAll", "destroy1", "purgeX", "WIPE9", "mergeNow", "revokeKey", "eraseAll", "unlockDoor", "terminateX", "disarmX", "deleteall", "  delete  ", "a delete", "delete\u00a0it", "delete\u2003it", "mañana delete", "deleted_items", "delete.", "undo-delete", "İdelete", "KELVIN remove", "removeß", "remove\u212a"];
  const infos = [undefined, {}, { tone: "negative" }, { tone: "danger" }, { tone: "positive" }, { confirm: {} }, { confirm: { prompt: "Sure?" } }, { confirm: [] }, { confirm: null }, { confirm: "yes" }];
  for (const n of names) {
    infos.push({ label: n }, { title: n }, { id: n }, { action: { event: { name: n } } }, { action: { functionCall: { "@call": n } } });
  }
  infos.push({ action: { event: { name: 5 } } }, { action: { event: "delete" } }, { action: "delete" }, { action: { functionCall: "x" } }, { action: [] }, { label: 5, title: ["delete"] }, { action: { event: { name: "ok" }, functionCall: { "@call": "delete" } } }, { action: { event: { name: "" }, functionCall: { "@call": "delete" } } });
  for (const info of infos) {
    await rec("labels", "isDestructiveA2uiAction", [info], host.isDestructiveA2uiAction);
  }
  const confirms = [{}, { prompt: "Delete {{user.name}}?" }, { prompt: { "@path": "/s" }, confirmLabel: " Yes ", cancelLabel: "Nope" }, { prompt: "   " }, { confirmLabel: "" }, { confirmLabel: { "@path": "/user/name" } }, { cancelLabel: null }, { cancelLabel: "{{n}}" }, { tone: "negative" }, { tone: "accent" }, { tone: "bogus" }, { tone: 5 }, { prompt: 5 }, { prompt: ["x"] }, { prompt: "{{missing}}" }, { prompt: "{{items.0.label}}", confirmLabel: "{{label}}" }];
  for (const confirm of confirms) {
    for (const extra of [{}, { label: "Go" }, { label: "  Go  " }, { title: "Title" }, { label: " ", title: " T " }, { tone: "negative" }, { label: 5, title: 5 }]) await rec("labels", "resolveActionConfirmConfig", [{ ...extra, confirm }, share("model", MODEL), {}], host.resolveActionConfirmConfig);
  }
  for (const info of infos.slice(0, 60)) await rec("labels", "resolveActionConfirmConfig", [info, share("model", MODEL), {}], host.resolveActionConfirmConfig);
  for (const info of [{ label: "Delete {{user.name}}", id: "x" }, { title: "Remove", action: { event: { name: "ok" } } }, { action: { event: { name: "delete_item" } } }, { action: { functionCall: { "@call": "removeAll" } } }, { id: "merge_pr" }, { label: "  ", id: "delete" }, { label: "Delete", tone: "positive" }]) {
    for (const ctx of [{}, { scopePath: "/items/0" }]) await rec("labels", "resolveActionConfirmConfig", [info, share("model", MODEL), ctx], host.resolveActionConfirmConfig);
  }

  // ── tables ──
  const tcols = [undefined, null, [], ["A", "B"], ["Name", "Value"], ["", "x", "y"], ["Feature", "Free", "Pro"], ["criteria", "A", "B", "C"], ["Compare", "A", "B"], ["vs.", "A", "B"], ["VS", "A", "B"], ["Attributes", "A"], ["a", "b", "c"], [{ key: "k1", label: "L1" }, { key: "k2" }, { label: "L3" }], [{ title: "T" }, { header: "H" }, { name: "N" }, { id: "I" }, { field: "F" }, { key: "K" }, {}], [{ label: null, key: null }, { label: 5, key: 6 }], [1, 2, 3], [null, undefined, true], [{ label: "x" }, "y", ["z"], 5], ["A", "A"], [R("", "x", 30), "y"], [" a ", "b"], [{ label: "Name", key: "name" }, { label: "Age", key: "age" }], "str", 5, {}, [["a"]], [{ x: 1 }], [{ label: { y: 1 } }]];
  const trows = [undefined, null, [], [["a", "b"], ["c", "d"]], [["a"], ["b", "c", "d"]], [{ k1: "x", k2: "y" }], [{ K1: "x", L1: "z", k2: 5 }], [{ a: 1, b: 2 }, { a: 3, b: 4 }], [{ Name: "n", AGE: 3 }], [{ name: "n", age: { label: "L" } }], [1, 2, "x"], [null, undefined], [[1, 2, 3, 4]], [[R("", "x", 40), R("", "y", 80)]], [["short", R("", "y", 80)], ["s2", R("", "z", 10)]], [{ x: { text: "T" } }, { x: { value: 0 } }, { x: { title: false } }, { x: { name: "N" } }, { x: { a: 1 } }, { x: { label: null, text: "T2" } }, { x: [1, [2, 3], null, "z"] }, { x: [] }], [[{ label: "L" }, { text: "T" }, { value: 5 }, { a: { b: 1 } }, [1, 2], []]], [[true, false, 0, 1.5, NaN, Infinity]], [["a", "b"], "str", 5, null, { a: 1 }], "rows", {}, [[]], [{}], [{ k: "v" }, { z: "w" }], [["ä", "ö"], ["😀", "x"]], [[R("", "x", 60), "y"]], [["a", R("", "b", 33)]], [[R("", "a", 24), R("", "b", 48)]], [[R("", "a", 25), R("", "b", 50)]], [[R("", "a", 10), R("", "b", 31)]], [[R("", "a", 10), R("", "b", 32)]], [["a", "b", R("", "c", 100)]], Array.from({ length: 30 }, (_, i) => [`r${i}`, `v${i}`])];
  let pair = 0;
  for (const c of tcols) for (const r of trows) {
    if (pair++ % 5 !== 0) continue;
    await rec("labels", "normalizeA2uiTable", [c, r], host.normalizeA2uiTable);
  }
  const stacks = [[["A", "B", "C"], [["1", "2", "3"], ["4", "5", "6"]]], [["Feature", "Free", "Pro"], [["Price", "$0", "$5"], ["Seats", "1", "5"], ["Only"]]], [["", "X", "Y"], [["r", "a", "b"]]], [["", "", ""], [["r", "a", "b"]]], [["Criteria", "A", "B", "C"], [["c", "1", "2", "3"]]], [["Vs.", "A", "B"], [["c", "1", "2"]]], [["Name", "Qty", "Price"], [["Apple", "1", "2"], ["", "3", "4"], [" ", "5", "6"]]], [["A", "B"], [["1", "2"]]], [["A", "B", "C"], []], [["A", "B", "C"], [["x"]]], [[], []], [["Item", "", "C"], [["i", "a", "b"]]], [["feature", "Option 1", ""], [["f", "a", "b"]]], [["attribute", "A", "B"], [["a1", "x", "y"]]], [["FACTORS", "A", "B"], [["f", "x"]]], [["  compare  ", "A", "B"], [["f", "x"]]], [["Aspect", "A", "B"], [["", "x"]]]];
  for (const [c, r] of stacks) await rec("labels", "stackA2uiTable", [c, r], host.stackA2uiTable);
  for (const [c, r] of [[null, []], [["A", "B", "C"], null], ["x", "y"], [["A", "B", "C"], "rows"]]) await rec("labels", "stackA2uiTable", [c, r], host.stackA2uiTable);
  for (const c of tcols.slice(0, 16)) for (const r of trows.slice(0, 4)) {
    await rec("labels", "tableThenStack", [c, r], (cols, rows) => { const t = host.normalizeA2uiTable(cols, rows); return [t, host.stackA2uiTable(t.columns, t.rows)]; });
  }

  // ── small tables and catalogs ──
  for (const s of ["done", "Done", " DONE ", "complete", "completed", "skipped", "skip", "dismissed", "answered", "submitted", "approved", "rejected", "declined", "cancelled", "canceled", "pending", "active", "", " ", "x", "resolved", "ok", "finished", "failed", "Resolved", true, false, 0, 1, null, undefined, [], {}, "dismiss", "declined ", "SKIPPED"]) await rec("misc", "isCardDeckStepResolved", [s], host.isCardDeckStepResolved);
  const statusSets = [[], ["done"], ["pending", "done"], ["done", "pending", "done"], ["done", "done"], [null, "x"], ["skipped", "", "active"], [true, false], ["done", "pending", "pending"], [undefined, "pending"]];
  for (const set of statusSets) for (const from of [0, 1, 2, 3, -1, -5, 99, 1.5, NaN, Infinity, -Infinity, "1", null, undefined, 0.2, 2.9]) await rec("misc", "findNextPendingCardDeckIndex", [set, from], (a, b) => host.findNextPendingCardDeckIndex(a, b));
  await rec("misc", "findNextPendingCardDeckIndex", [undefined, 0], host.findNextPendingCardDeckIndex);
  await rec("misc", "findNextPendingCardDeckIndex", [null, 0], host.findNextPendingCardDeckIndex);
  const catalogs = [F("desktop/test/fixtures/a2ui-v1_0/catalogs/basic/catalog.json")];
  await rec("misc", "constants", [], () => ({
    version: host.A2UI_VERSION, catalogVersion: host.A2UI_BOTKINS_CATALOG_VERSION, planBytes: host.PLAN_DOCUMENT_BYTES, basicId: host.A2UI_BASIC_CATALOG_ID, botkinsId: host.A2UI_BOTKINS_CATALOG_ID, limits: host.A2UI_LIMITS,
    basic: [...host.A2UI_BASIC_COMPONENTS], botkins: [...host.A2UI_BOTKINS_COMPONENTS], textVariants: [...host.A2UI_TEXT_VARIANTS], bannerTones: [...host.A2UI_BANNER_TONES], segmentTones: [...host.A2UI_BANNER_SEGMENT_TONES], collapsible: [...host.A2UI_COLLAPSIBLE_VARIANTS], heroVariants: [...host.A2UI_HERO_VARIANTS], heroTones: [...host.A2UI_HERO_TONES],
    icons: [...host.A2UI_BASIC_ICONS], basicDefs: host.A2UI_BASIC_FUNCTION_DEFS, botkinsDefs: host.A2UI_BOTKINS_FUNCTION_DEFS, basicFns: [...host.A2UI_BASIC_FUNCTIONS], botkinsFns: [...host.A2UI_BOTKINS_FUNCTIONS], supported: [...host.A2UI_SUPPORTED_CATALOG_IDS],
    fields: host.A2UI_COMPONENT_FIELDS, props: Object.fromEntries(Object.entries(host.A2UI_COMPONENT_PROPS).map(([k, v]) => [k, [...v]])),
  }));
  for (const [extra, inline] of [[undefined, undefined], [[], []], [["https://x.example/cat.json"], []], [[], [{ catalogId: "https://x.example/inline.json" }]], [["a", "b", "a"], [{ catalogId: " c " }, "x", null]], [[host.A2UI_BASIC_CATALOG_ID], []], [[1, null, "", "z"], "no"]]) {
    await rec("misc", "getA2uiRendererCapabilities", [extra, inline], (a, b) => host.getA2uiRendererCapabilities(a, b));
  }
  const fnDef = (extra = {}) => ({ type: "object", properties: { "@call": { const: "f" } }, required: ["@call"], returnType: "string", ...extra });
  const catBase = { catalogId: "https://x.example/c.json" };
  const catInputs = [...catalogs, F("mobile/link-host/a2ui-botkins-catalog.json"), undefined, null, 5, "x", [], {}, { catalogId: "" }, { catalogId: "  " }, { catalogId: 5 }, catBase, { ...catBase, extra: 1 }, { ...catBase, $schema: "s", $id: "i", title: "T", description: "D", protocolVersion: "1.2", catalogVersion: 2 }, { ...catBase, $schema: 5 }, { ...catBase, $id: 5 }, { ...catBase, protocolVersion: "x" }, { ...catBase, protocolVersion: 1.5 }, { ...catBase, protocolVersion: "1.2.3-beta" }, { ...catBase, protocolVersion: "01.2" }, { ...catBase, protocolVersion: "" }, { ...catBase, catalogVersion: 0 }, { ...catBase, catalogVersion: 1.5 }, { ...catBase, catalogVersion: "2" }, { ...catBase, metadata: 5 }, { ...catBase, metadata: { extensions: { a: 1 } } }, { ...catBase, metadata: { other: 1 } }, { ...catBase, metadata: { extensions: 5 } }, { ...catBase, metadata: { extensions: { "bad key": 1 } } }, { ...catBase, components: 5 }, { ...catBase, components: { Surface: {} } }, { ...catBase, components: { X: 5 } }, { ...catBase, components: { X: { anyOf: [] } } }, { ...catBase, components: { X: { oneOf: [] } } }, { ...catBase, components: { X: { allowedParents: "a" } } }, { ...catBase, components: { X: { allowedParents: [1] } } }, { ...catBase, components: { X: { allowedChildren: ["a", 2] } } }, { ...catBase, components: { X: { allowedParents: ["A"], allowedChildren: ["B"], properties: { child: { $ref: "common_types.json#/$defs/ComponentId" }, kids: { $ref: "common_types.json#/$defs/ChildList" } } } } }, { ...catBase, components: { X: { properties: { c: { type: "string" }, d: { type: "array", items: { $ref: "common_types.json#/$defs/ComponentId" } } } } } }, { ...catBase, components: { X: { properties: 5 } } }, { ...catBase, functions: 5 }, { ...catBase, functions: { f: 5 } }, { ...catBase, functions: { f: fnDef() } }, { ...catBase, functions: { f: fnDef({ type: "string" }) } }, { ...catBase, functions: { f: fnDef({ properties: {} }) } }, { ...catBase, functions: { f: fnDef({ properties: { "@call": { const: 5 } } }) } }, { ...catBase, functions: { f: fnDef({ required: [] }) } }, { ...catBase, functions: { f: fnDef({ required: "x" }) } }, { ...catBase, functions: { f: fnDef({ returnType: "bogus" }) } }, { ...catBase, functions: { f: fnDef({ returnType: undefined }) } }, ...["string", "number", "boolean", "array", "object", "validationResult", "any", "void"].map((returnType) => ({ ...catBase, functions: { f: fnDef({ returnType }) } })), { ...catBase, functions: { f: fnDef({ allowedCallers: "agentOnly" }) } }, { ...catBase, functions: { f: fnDef({ allowedCallers: "rendererOrAgent" }) } }, { ...catBase, functions: { f: fnDef({ allowedCallers: "x" }) } }, { ...catBase, functions: { f: fnDef({ requiresUserActivation: true }) } }, { ...catBase, functions: { f: fnDef({ requiresUserActivation: true, allowedCallers: "agentOnly" }) } }, { ...catBase, functions: { f: fnDef({ requiresUserActivation: "yes" }) } }, { ...catBase, $defs: { a: { type: "string" } }, components: {}, functions: {} }, { catalogId: " padded " }, { ...catBase, title: "", description: "" }, { ...catBase, "x-extra": 1 }, JSON.parse('{"catalogId":"c","components":{"__proto__":{}}}'), JSON.parse('{"catalogId":"c","components":{"X":{"constructor":1}}}'), { ...catBase, components: { X: { properties: { u: { type: "string", "x-a2ui-url-context": "media" } } } } }, { ...catBase, components: { X: { properties: { u: { type: "string", "x-a2ui-url-context": "bogus" } } } } }, { ...catBase, components: { X: { properties: { u: { type: "number", "x-a2ui-url-context": "media" } } } } }, { ...catBase, components: { X: { properties: { u: { $ref: "#/$defs/U" } } } }, $defs: { U: { type: "string", "x-a2ui-url-context": "navigation" } } }, { ...catBase, components: { X: { properties: { u: { type: "string", "x-a2ui-url-context": "embed" } } } } }, { ...catBase, components: { X: { properties: { u: { oneOf: [{ type: "string", "x-a2ui-url-context": "media" }, { type: "number" }] } } } } }, { ...catBase, components: { X: { properties: { u: { allOf: [{ type: "string", "x-a2ui-url-context": "media" }, { "x-a2ui-url-context": "navigation" }] } } } } }, { ...catBase, components: { X: { properties: { u: { type: "string", "x-a2ui-url-context": "media", format: "uri" } } } } }];
  catalogs.push(...[]);
  for (const c of catInputs.filter((x) => x !== false)) await rec("catalog", "validateCatalogDefinition", [c === undefined ? undefined : c], host.validateCatalogDefinition);
  for (const size of [host.A2UI_LIMITS.maxInlineCatalogBytes - 200, host.A2UI_LIMITS.maxInlineCatalogBytes - 60, host.A2UI_LIMITS.maxInlineCatalogBytes + 10]) {
    await rec("catalog", "validateCatalogDefinition", [{ catalogId: "https://x.example/big.json", description: R("", "x", size) }], host.validateCatalogDefinition);
  }
  const goodCatalog = { ...catBase, components: { Gauge: { properties: { value: { type: "number" }, kids: { $ref: "common_types.json#/$defs/ChildList" } } } }, functions: { f: fnDef(), g: fnDef({ returnType: "number", allowedCallers: "agentOnly" }), h: fnDef({ returnType: "void" }) } };
  for (const [extras] of [[[]], [[goodCatalog]], [[goodCatalog, { ...goodCatalog, catalogId: "https://x.example/d.json" }]], [[{ ...goodCatalog, catalogId: host.A2UI_BASIC_CATALOG_ID }]], [[5]], [[null]], [[{}]], [[goodCatalog, goodCatalog]], [Array.from({ length: 12 }, (_, i) => ({ catalogId: `https://x.example/${i}.json` }))], [undefined], ["x"]]) {
    await rec("catalog", "buildCatalogRegistry", [extras], (list) => [...host.buildCatalogRegistry(list)].map(([id, c]) => [id, c.builtin ?? null, c.components instanceof Set ? [...c.components].length : Object.keys(c.components), Object.keys(c.functions)]));
  }
  const fnNames = ["required", "regex", "length", "numeric", "email", "formatString", "formatNumber", "formatCurrency", "formatDate", "pluralize", "and", "or", "not", "openUrl", "openSpace", "copyToClipboard", "getThemeMode", "@index", "f", "g", "h", "nope", "", "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__defineGetter__", "__lookupGetter__"];
  for (const name of fnNames) {
    for (const [catalogId, opts] of [[undefined, {}], [host.A2UI_BOTKINS_CATALOG_ID, {}], ["https://x.example/c.json", { extraCatalogs: [goodCatalog] }], [undefined, { surfaceCatalogId: "https://x.example/c.json", inlineCatalogs: [goodCatalog] }], ["https://other/x.json", { inlineCatalogs: [goodCatalog] }]]) {
      await rec("catalog", "lookupCatalogFunction", [name, catalogId, opts], (n, c, o) => { const found = host.lookupCatalogFunction(n, c, o); // a prototype name finds a function; Rust says an empty definition
        return found && typeof found.def === "function" ? { ...found, def: {} } : nul(found); });
    }
  }
  await rec("catalog", "lookupCatalogFunction", ["f", undefined, { inlineCatalogs: [{ catalogId: "" }] }], host.lookupCatalogFunction);
  const defs = [undefined, null, {}, { returnType: "string" }, { returnType: "number" }, { returnType: "boolean" }, { returnType: "array" }, { returnType: "object" }, { returnType: "validationResult" }, { returnType: "any" }, { returnType: "void" }, { returnType: "bogus" }, { returnType: "" }, { returnType: null }];
  const values = [undefined, null, "s", "", 0, 1.5, NaN, Infinity, true, false, [], [1], {}, { a: 1 }, { valid: true }, { valid: false }, { valid: 1 }, { valid: true, severity: "error" }, { valid: true, severity: "warning" }, { valid: true, severity: "info" }, { valid: true, severity: "bad" }, { valid: true, severity: null }, { valid: false, severity: 5 }];
  for (const def of defs) for (const v of values) await rec("catalog", "validateFunctionReturnValue", [v, def], (value, d) => host.validateFunctionReturnValue(value, d));
  await rec("catalog", "validateFunctionReturnValue", [], () => host.validateFunctionReturnValue());
}

function dynBundle(value, model, ctx) {
  const list = (f) => { try { return f(); } catch (e) { return `throws ${e.name}`; } };
  return [
    nul(host.resolveDynamicValue(value, model, ctx)),
    list(() => host.resolveDynamicString(value, model, ctx)),
    list(() => { const n = host.resolveDynamicNumber(value, model, ctx); return Number.isNaN(n) ? "NaN" : n; }),
    list(() => host.resolveDynamicBoolean(value, model, ctx)),
    list(() => host.resolveDynamicStringList(value, model, ctx)),
  ];
}

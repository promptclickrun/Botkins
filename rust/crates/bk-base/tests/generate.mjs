// What JavaScript itself answers, for tests/js.rs:  node tests/generate.mjs > tests/golden/js.json
const texts = ["", "plain", "  padded\u00a0\ufeff", "a\u0085b", "two  words\n\tthree", "emoji 👩‍👩‍👧 end", "é́ combining", "👍👍👍", "日本語テキスト", "\u2028line"];
const numbers = [0, -0, 1, -1, 5.0, 0.1, 0.1 + 0.2, 1e21, 1e-7, 123456789.123456, 2.5, 3.5, -2.5, 1.005, 1234.5678, 0.0005, 999.9995, 1e6, 12345678901234567890, -1234567.891, 0.5, 1.45, 8.345, 1000, 999, 100000.5];
const values = [null, true, false, 0, 1.5, "x", "", [], [1], [1, [2, null]], {}, { a: 1 }, "12", " 12 ", "0x1f", "1e3", "abc", "Infinity"];
const documents = [{ a: 1.0, b: [1.5, -0, 1e21, 1e-7], c: "tab\t \u2028 \u007f é", d: {}, e: [], f: { g: [{ h: null }] } }, [], {}, "x", 3];
const zero = (n) => (Object.is(n, -0) ? "-0" : n);
process.stdout.write(JSON.stringify({
  texts: texts.map((t) => ({ text: t, length: t.length, trim: t.trim(), oneLine: t.replace(/\s+/g, " ").trim(), head: [0, 1, 3, 7, 50].map((n) => t.slice(0, n).toWellFormed().replace(/\ufffd$/, "")), tail: [1, 4, 50].map((n) => t.slice(-n).toWellFormed().replace(/^\ufffd/, "")), encoded: encodeURIComponent(t) })),
  numbers: numbers.map((n) => ({ number: zero(n), text: String(n), fixed: [0, 1, 2, 3].map((d) => n.toFixed(d)), grouped: n.toLocaleString("en-US"), round: zero(Math.round(n)) })),
  values: values.map((v) => ({ value: v, string: String(v), number: String(Number(v)), truthy: Boolean(v) })),
  documents: documents.map((d) => ({ document: d, text: JSON.stringify(d), indented: JSON.stringify(d, null, 2) })),
  times: [0, 1797885715193, -1, 253402300799999].map((ms) => ({ ms, iso: new Date(ms).toISOString() })),
}, null, 1) + "\n");

// Writes src/languages.json: what `new Intl.DisplayNames(["en"], { type: "language" }).of(tag)` says,
// as tables. A live voice is told the person's speech language by name ("American English (en-US)").
// Run: node tests/languages.mjs
import { writeFileSync } from "node:fs";
// Inside the parentheses of a language's name, a name's own parentheses are brackets.
const bracket = (name) => name.replace(/\(/g, "[").replace(/\)/g, "]");
const names = new Intl.DisplayNames(["en"], { type: "language" });
const letters = "abcdefghijklmnopqrstuvwxyz";
const of = (tag) => { try { return names.of(tag); } catch { return undefined; } };
const languages = {};
const codes = [];
for (const a of letters) for (const b of letters) codes.push(a + b);
for (const a of letters) for (const b of letters) for (const c of letters) codes.push(a + b + c);
for (const code of codes) {
  const name = of(code);
  if (name && name !== code && name.toLowerCase() !== code) languages[code] = name;
}
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
const regions = {};
const regionCodes = [];
for (const a of letters.toUpperCase()) for (const b of letters.toUpperCase()) regionCodes.push(a + b);
for (let i = 1; i < 1000; i++) regionCodes.push(String(i).padStart(3, "0"));
for (const code of regionCodes) {
  let name;
  try { name = regionNames.of(code); } catch {}
  if (name && name !== code) regions[code] = bracket(name);
}
const scriptNames = new Intl.DisplayNames(["en"], { type: "script" });
const scripts = {};
for (const code of ["Arab","Armn","Beng","Bopo","Brai","Cyrl","Deva","Ethi","Geor","Grek","Gujr","Guru","Hang","Hani","Hans","Hant","Hebr","Hira","Jpan","Kana","Khmr","Knda","Kore","Laoo","Latn","Mlym","Mong","Mymr","Orya","Sinh","Taml","Telu","Thaa","Thai","Tibt"]) {
  let name;
  try { name = scriptNames.of(code); } catch {}
  if (name && name !== code) scripts[code] = bracket(name);
}
// The dialect names: a language with a region or a script that has a name of its own.
const dialects = {};
for (const language of Object.keys(languages)) {
  for (const region of Object.keys(regions)) {
    const tag = `${language}-${region}`;
    const said = of(tag);
    if (said && said !== `${languages[language]} (${regions[region]})` && said !== tag) dialects[tag] = said;
  }
  for (const script of Object.keys(scripts)) {
    const tag = `${language}-${script}`;
    const said = of(tag);
    if (said && said !== `${languages[language]} (${scripts[script]})` && said !== tag) dialects[tag] = said;
  }
}
writeFileSync(new URL("../src/languages.json", import.meta.url), JSON.stringify({ languages, regions, scripts, dialects }));
console.log(Object.keys(languages).length, Object.keys(regions).length, Object.keys(scripts).length, Object.keys(dialects).length);

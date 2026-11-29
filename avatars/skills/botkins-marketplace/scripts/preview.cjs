#!/usr/bin/env node
// Build a portable review sheet with the renderer in the supplied Botkins checkout.
const fs = require("node:fs");
const path = require("node:path");
const [repo, folder, output] = process.argv.slice(2);
if (process.argv.length !== 5) {
  console.error("Usage: node preview.cjs BOTKINS_REPO SOURCE_FOLDER OUTPUT.html");
  process.exit(2);
}
const kit = path.resolve(repo, "mobile/design/botkins-kit");
const style = require(path.join(kit, "customize.js"));
const motion = require(path.join(kit, "motion/render.js"));
const rows = JSON.parse(fs.readFileSync(path.join(folder, "heads.json"), "utf8"));
if (!Array.isArray(rows) || !rows.length) throw new Error("heads.json must list at least one face");
const seen = new Set();
const items = rows.map(({ name, description }) => {
  const id = name.toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || seen.has(id) || typeof description !== "string") {
    throw new Error("Invalid or repeated head in heads.json: " + name);
  }
  seen.add(id);
  const art = fs.readFileSync(path.join(folder, id + ".svg"), "utf8");
  if (!art.includes("<title>" + name + "</title>") || !art.includes('viewBox="0 0 256 256"')
      || !/<g transform="translate\([\d.-]+ [\d.-]+\) scale\([\d.-]+\)">/.test(art)
      || !/<path data-role="shell" fill="#[0-9a-f]{6}"/i.test(art)
      || !/<g data-layer="eyes" data-anchors="[\d.]+,[\d.]+,[\d.]+" fill="#[0-9a-f]{6}">/i.test(art)) {
    throw new Error("Check the title, shell, placement and eye anchors in " + id + ".svg");
  }
  for (const state of motion.states) {
    for (const palette of Object.keys(style.palettes)) {
      const svg = motion.render(art, state, {palette, reducedMotion: true});
      if (!svg.includes('data-layer="eyes"') || /\b(?:NaN|undefined)\b/.test(svg)) {
        throw new Error([id, state, palette].join(" / ") + " did not render correctly");
      }
    }
  }
  return {name, description, art};
});
const embedded = JSON.stringify(items).replace(/</g, "\\u003c");
const renderer = ["customize.js", "motion/catalog.js", "motion/render.js"]
  .map(file => fs.readFileSync(path.join(kit, file), "utf8")).join("\n");
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Botkins avatar preview</title><style>*{box-sizing:border-box}body{margin:auto;max-width:1100px;padding:24px;background:#faf5e9;color:#44362c;font:16px system-ui}h1,h2{font-family:Georgia,serif}header,article{border-bottom:1px solid #d2c8b6}fieldset{display:flex;gap:16px;flex-wrap:wrap;border:0;padding:0 0 20px}label{display:flex;align-items:center;gap:6px}select{font:inherit}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:20px}article{padding:16px 4px}h2{margin:8px 0}p{margin:4px 0 12px}article img{vertical-align:bottom}.small{margin-left:6px}</style>
<header><h1>Botkins avatar preview</h1><fieldset aria-label="Preview controls"><label>Expression <select id="state"></select></label><label>Palette <select id="palette"></select></label><label><input type="checkbox" id="animate"> Animate</label></fieldset></header><main></main>
<script>${renderer}
const items=${embedded};
const byId=id=>document.getElementById(id);
for(const s of BotkinsMotion.states) byId('state').add(new Option(s,s));
for(const p of Object.keys(Botkins.palettes)) byId('palette').add(new Option(p,p));
byId('animate').checked=!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
function draw(){const main=document.querySelector('main');main.replaceChildren();for(const item of items){
 const card=document.createElement('article'), name=document.createElement('h2'), desc=document.createElement('p');
 const svg=BotkinsMotion.render(item.art,byId('state').value,{palette:byId('palette').value,reducedMotion:!byId('animate').checked});
 const src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
 for(const size of [144,32]){const img=new Image(size,size);img.alt=size===144?item.name:'';img.src=src;if(size===32)img.className='small';card.append(img);}
 name.textContent=item.name;desc.textContent=item.description;card.append(name,desc);main.append(card);}}
document.querySelector('fieldset').addEventListener('change',draw);draw();</script></html>`;
fs.writeFileSync(output, html);
console.log(`Wrote ${output}. Exercised ${items.length} faces, ${motion.states.length} states and ${Object.keys(style.palettes).length} palettes.`);

// The demo computer's HTML page ("page-preview-v1"): three cover drafts drawn inline, which change on a
// tap, with a text field and a button fixed at the bottom. It starts with three versions; a message with
// "cover" in it sends the next one. BOTKINS_DEV_PAGES=off acts as an older computer.
export const PAGE_PATH = "/Users/demo/Code/website/launch-covers.html";
export const PAGE_TURN = /\bcovers?\b/i;
export const pagesOn = () => process.env.BOTKINS_DEV_PAGES !== "off";

const DRAFTS = [
  { name: "Sunrise", sky: ["#ffd9a0", "#ff8f6b"], sun: "#fff3c4", hill: ["#c65f35", "#7c3320"], at: [112, 38], text: "Warm and calm. It reads well small." },
  { name: "River", sky: ["#bfe3ff", "#6f9cf2"], sun: "#ffffff", hill: ["#4c8c6a", "#235241"], at: [42, 30], text: "Cool and clear. The most room for a headline." },
  { name: "Night", sky: ["#2b2a55", "#8a5ea8"], sun: "#f6e7ff", hill: ["#3b2f63", "#1d1838"], at: [124, 26], text: "Strong contrast. It stands out in a store list." },
];
const HILLS = ["M0 76 C36 48 66 62 92 74 C120 87 142 80 160 62 V100 H0Z", "M0 88 C44 70 78 78 108 90 C132 99 150 96 160 86 V100 H0Z"];
const art = (d, id) =>
  '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1"><stop stop-color="' + d.sky[0] + '"/><stop offset="1" stop-color="' + d.sky[1] + '"/></linearGradient></defs>' +
  '<rect width="160" height="100" fill="url(#' + id + ')"/><circle cx="' + d.at[0] + '" cy="' + d.at[1] + '" r="13" fill="' + d.sun + '"/><path d="' + HILLS[0] + '" fill="' + d.hill[0] + '"/><path d="' + HILLS[1] + '" fill="' + d.hill[1] + '"/>';
const picked = (version) => (version + 2) % DRAFTS.length;

export function pageHtml(version) {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Launch covers</title>
<style>
  body { margin: 0; background: #fdfaf4; color: #2a2118; font: 16px/1.5 system-ui, sans-serif }
  main { max-width: 760px; margin: 0 auto; padding: 16px 16px 110px }
  h1 { font-size: 30px; line-height: 1.15; margin: 0 0 8px }
  p { margin: 0 0 16px }
  svg { display: block; width: 100%; height: auto }
  #hero { border-radius: 20px; overflow: hidden }
  .thumbs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 14px 0 }
  .thumbs button { padding: 0; border: 3px solid transparent; border-radius: 14px; overflow: hidden; background: none }
  .thumbs button[aria-pressed=true] { border-color: #b4531c }
  .note { background: #fff; border: 1px solid #e8dfd0; border-radius: 14px; padding: 12px 14px; margin: 0 0 14px }
  label { display: block; font-weight: 600; margin-bottom: 6px }
  input { box-sizing: border-box; width: 100%; font: inherit; padding: 12px 14px; border: 1px solid #d8ccb8; border-radius: 14px; background: #fff; color: inherit; margin-bottom: 14px }
  .use { position: fixed; left: 0; right: 0; bottom: 0; padding: 10px 16px; background: rgba(253,250,244,.94); border-top: 1px solid #eadfce }
  .use button { display: block; width: 100%; max-width: 460px; margin: 0 auto; min-height: 46px; border: 0; border-radius: 23px; background: #b4531c; color: #fff; font: 600 16px system-ui }
</style>
<main>
  <h1>Pick the launch cover</h1>
  <p>Three drafts. Tap one to see it large.</p>
  <div id="hero"></div>
  <div class="thumbs">${DRAFTS.map((d, i) => `<button data-pic="${i}" aria-label="${d.name}"><svg viewBox="0 0 160 100">${art(d, "t" + i)}</svg></button>`).join("")}</div>
  <div class="note" id="about"></div>
  <label for="note">Note for Mira</label>
  <input id="note" placeholder="What should change?">
  <div class="note">Export sizes: 1290 by 2796, 2064 by 2752 and 1280 by 800.</div>
  <div class="note">This is version ${version}.</div>
</main>
<div class="use"><button id="use"></button></div>
<script>
  const names = ${JSON.stringify(DRAFTS.map((d) => d.name))}, about = ${JSON.stringify(DRAFTS.map((d) => d.text))};
  const buttons = [...document.querySelectorAll("[data-pic]")];
  const draw = (n) => {
    document.getElementById("hero").innerHTML = buttons[n].innerHTML.replaceAll("t" + n, "hero-sky");
    document.getElementById("about").innerHTML = "<b>" + names[n] + ".</b> " + about[n];
    document.getElementById("use").textContent = "Use " + names[n];
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === n)));
  };
  buttons.forEach((b, i) => b.addEventListener("click", () => draw(i)));
  document.getElementById("use").addEventListener("click", (e) => { e.target.textContent = "Chosen"; });
  draw(${picked(version)});
</script>
`;
}

/** The top of the page, as the computer's WebKit would draw it: here a drawing, since the demo has no engine. */
export function pagePicture(version) {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="786" height="982" viewBox="0 0 393 491"><rect width="393" height="491" fill="#fdfaf4"/>' +
    '<text x="16" y="45" font-family="Helvetica, Arial, sans-serif" font-size="30" font-weight="700" fill="#2a2118">Pick the launch cover</text>' +
    '<text x="16" y="80" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#2a2118">Three drafts. Tap one to see it large.</text>' +
    '<svg x="16" y="100" width="361" height="226" viewBox="0 0 160 100">' + art(DRAFTS[picked(version)], "sky") + "</svg></svg>",
  );
}

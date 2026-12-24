// Runs the real JavaScript modules on many inputs and writes what they answer to golden/*.json.
// The Rust tests replay every input. Run: node tests/generate.mjs [area...]
const areas = process.argv.slice(2);
const parts = ["hours", "settings", "words", "model", "learning", "verifier", "traces", "signals", "automation"];
for (const part of parts) {
  if (areas.length && !areas.includes(part)) continue;
  await (await import(`./gen/${part}.mjs`)).default();
}

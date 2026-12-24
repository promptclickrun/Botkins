// Runs the real JavaScript module on many inputs and writes what it answers to golden/*.json.
// The Rust tests replay every input. Run: node tests/generate.mjs [area...]
const areas = process.argv.slice(2);
for (const part of ["pure", "runner", "scenes"]) {
  if (areas.length && !areas.includes(part)) continue;
  await (await import(`./gen/${part}.mjs`)).default();
}

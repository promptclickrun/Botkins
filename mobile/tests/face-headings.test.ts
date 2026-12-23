// Face has no small capitals. A heading over a group is `Label` or uses the same type (useHeadingFace).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const src = resolve(import.meta.dirname, "../src");
const read = (file: string) => readFileSync(join(src, file), "utf8");

test("nothing on the phone is drawn in capitals", () => {
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => /\.tsx?$/.test(file));
  assert.ok(files.length > 300);
  assert.deepEqual(files.filter((file) => /textTransform:\s*"uppercase"/.test(read(file))), []);
});

test("group headings, sheet titles and the roster's sections share one type", () => {
  for (const file of ["ui/List.tsx", "ui/Screen.tsx", "features/home/BotBoard.tsx"]) assert.match(read(file), /useHeadingFace\(\)/, file);
});

test("a Face style drawn at a size of its own has its own spacing too", () => {
  // The largest type is set tight. Kept at a third of the size, that spacing runs the letters into each other.
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".tsx"));
  const styles = files.flatMap((file) => [...read(file).matchAll(/type\.(?:display|title)\b[^}\n]*\bfontSize:[^}\n]*/g)].map(([style]) => ({ file, style })));
  assert.ok(styles.length > 5);
  assert.deepEqual(styles.filter(({ style }) => !style.includes("letterSpacing:")), []);
});

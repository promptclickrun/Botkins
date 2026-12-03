// Keeps the desktop's copy of the link host (desktop/desktop/link) in step with its source,
// mobile/link-host. Only the files named in scripts/link-host-mirror.json are copied, byte for
// byte, from mobile/link-host to the same path under desktop/desktop/link. A file that is not
// named there is never written or removed, so screen.mjs and the desktop's own docs stay as they are.
//
//   node scripts/link-host-mirror.mjs           copy every listed file (npm run link:sync)
//   node scripts/link-host-mirror.mjs --check   write nothing; exit 1 and name each file that is
//                                               missing or different (npm run link:check)
//
// The desktop copies stay checked in, so a desktop or Docker build needs nothing outside desktop/.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST = join(desktopRoot, "scripts", "link-host-mirror.json");
export const SOURCE = resolve(desktopRoot, "..", "mobile", "link-host");
export const TARGET = join(desktopRoot, "desktop", "link");

/** The manifest, checked: relative paths without "..", no file both listed and excluded. */
export function readManifest(path = MANIFEST) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const files = manifest.files ?? [];
  const excluded = Object.keys(manifest.excluded ?? {});
  const problems = [];
  const seen = new Set();
  for (const file of files) {
    if (typeof file !== "string" || !file || isAbsolute(file) || normalize(file) !== file || file.split(/[\\/]/).includes("..") || file.includes("\\"))
      problems.push(`not a plain relative path: ${JSON.stringify(file)}`);
    else if (seen.has(file)) problems.push(`listed twice: ${file}`);
    else if (excluded.includes(file)) problems.push(`both listed and excluded: ${file}`);
    seen.add(file);
  }
  if (problems.length) throw new Error(`${path}:\n  ${problems.join("\n  ")}`);
  return { files, excluded };
}

function walk(root, dir = "") {
  const out = [];
  for (const name of readdirSync(join(root, dir)).sort()) {
    const rel = dir ? `${dir}/${name}` : name;
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out;
}

const read = (path) => {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

/**
 * Compares each listed file. Returns the problems: a listed source that is missing, a listed
 * desktop copy that is missing or differs, and a source file the manifest neither lists nor excludes.
 */
export function check({ source = SOURCE, target = TARGET, manifest = MANIFEST } = {}) {
  const { files, excluded } = readManifest(manifest);
  const problems = [];
  for (const file of files) {
    const from = read(join(source, file));
    if (!from) {
      problems.push({ file, problem: "missing from mobile/link-host" });
      continue;
    }
    const to = read(join(target, file));
    if (!to) problems.push({ file, problem: "missing from desktop/desktop/link" });
    else if (!from.equals(to)) problems.push({ file, problem: "differs from mobile/link-host" });
  }
  const known = new Set([...files, ...excluded]);
  for (const file of walk(source)) if (!known.has(file)) problems.push({ file, problem: "in mobile/link-host but neither listed nor excluded in scripts/link-host-mirror.json" });
  return problems;
}

/** Copies each listed file that differs. Returns the files it wrote. */
export function sync({ source = SOURCE, target = TARGET, manifest = MANIFEST } = {}) {
  const { files } = readManifest(manifest);
  const written = [];
  for (const file of files) {
    const from = read(join(source, file));
    if (!from) throw new Error(`Listed in scripts/link-host-mirror.json but missing from mobile/link-host: ${file}`);
    const dest = join(target, file);
    if (!dest.startsWith(target + sep)) throw new Error(`Outside desktop/desktop/link: ${file}`);
    const to = read(dest);
    if (to && from.equals(to)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, from);
    written.push(file);
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const problems = check();
    if (problems.length) {
      for (const { file, problem } of problems) console.error(`${file}: ${problem}`);
      console.error("\nEdit mobile/link-host, then run `npm run link:sync` in desktop/. See mobile/link-host/README.md, \"One source\".");
      process.exit(1);
    }
    console.log(`link-host mirror: ${readManifest().files.length} files match.`);
  } else {
    const written = sync();
    for (const file of written) console.log(`copied ${file}`);
    console.log(`link-host mirror: ${written.length} of ${readManifest().files.length} files copied.`);
  }
}

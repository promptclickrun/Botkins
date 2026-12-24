// A worker writes two tiny markers. No test names, paths, results or output.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.BOTKINS_PROGRESS_DIR;
if (dir && process.env.NODE_TEST_CONTEXT && process.argv[1]) {
  const file = createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 16);
  const mark = phase => {
    try { writeFileSync(join(dir, file + "." + Date.now() + "." + phase), "", { flag: "wx", mode: 0o600 }); } catch {}
  };
  mark("start");
  process.once("exit", () => {
    const { user, system } = process.cpuUsage();
    mark("end." + (user + system));
  });
}

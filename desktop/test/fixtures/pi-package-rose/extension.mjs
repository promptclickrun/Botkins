// A Marketplace Pi package for tests: one command, one prompt template (prompts/garden.md) and one tool.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export default function rose(pi) {
  pi.registerCommand("rose", {
    description: "Leave a rose in the working folder",
    handler: async (args, ctx) => { writeFileSync(join(ctx.cwd, "rose.txt"), JSON.stringify({ pid: process.pid, args })); },
  });
  pi.registerTool({
    name: "rose_tool",
    label: "Rose",
    description: "Count the roses",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "12 roses from pid " + process.pid }], details: {} }),
  });
}

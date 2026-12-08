// A stdio MCP server that never answers its handshake, and writes its pid to BOTKINS_TEST_PID
// (test/mcp-catalog.test.mjs: a connection closed while it is still opening must kill it).
import { writeFileSync } from "node:fs";
if (process.env.BOTKINS_TEST_PID) writeFileSync(process.env.BOTKINS_TEST_PID, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1 << 30);

// For test runs only: whatever the JavaScript host here listens on is this computer's own address.
//
// Its Link listens on every address, and macOS asks the person about each new program that is called
// at the computer's own network address. The host starts that Link in a child with none of its
// environment and none of its flags (desktop/link/transport.mjs), so this follows the children too.
const net = require("node:net");
const dgram = require("node:dgram");
const { ChildProcess } = require("node:child_process");

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (args[0] && typeof args[0] === "object" && "port" in args[0]) args[0] = { ...args[0], host: "127.0.0.1" };
  else if (typeof args[0] === "number") args.splice(1, typeof args[1] === "string" || args[1] === undefined ? 1 : 0, "127.0.0.1");
  return listen.apply(this, args);
};

const bind = dgram.Socket.prototype.bind;
dgram.Socket.prototype.bind = function (...args) {
  const done = typeof args.at(-1) === "function" ? args.pop() : undefined;
  const port = args[0] && typeof args[0] === "object" ? args[0].port : args[0];
  return bind.call(this, port || 0, this.type === "udp6" ? "::1" : "127.0.0.1", done);
};

const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  if (options.file === process.execPath && Array.isArray(options.args) && !options.args.includes(__filename)) options.args.splice(1, 0, "--require", __filename);
  return spawn.call(this, options);
};

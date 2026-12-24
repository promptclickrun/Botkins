// The app's windows without the person at this computer noticing them: they are there and drawn, but
// can't be seen, take no focus and no click, and the app has no icon in the Dock. For the smokes
// (test/run-smokes.mjs --quiet), which load this with NODE_OPTIONS. Playwright starts an app without
// those, so in the smoke's own process this puts itself on the app's command line.
if (process.versions.electron && process.type === "browser") {
  const { app, BrowserWindow } = require("electron");
  const quiet = (win) => {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.setSkipTaskbar?.(true);
  };
  if (process.platform === "darwin") app.setActivationPolicy("accessory");
  app.on("browser-window-created", (_event, win) => quiet(win));
  const front = new WeakSet();
  const { show, hide } = BrowserWindow.prototype;
  BrowserWindow.prototype.show = function () {
    const before = this.isVisible();
    this.showInactive();
    front.add(this);
    if (!before) return;
    this.emit("focus");
  };
  // What asks for the focus believes it has it: the page a test works in is the one in front.
  BrowserWindow.prototype.focus = function () {
    front.add(this);
    this.emit("focus");
  };
  BrowserWindow.prototype.isFocused = function () {
    return this.isVisible() && !this.isMinimized();
  };
  BrowserWindow.prototype.hide = function () {
    hide.call(this);
    this.emit("blur");
  };
  void show;
} else if (!process.versions.electron) {
  const processes = require("node:child_process");
  const { spawn } = processes;
  processes.spawn = function (command, args, ...rest) {
    const app = Array.isArray(args) && args.includes("--remote-debugging-port=0");
    return spawn.call(this, command, app ? ["-r", __filename, ...args] : args, ...rest);
  };
}

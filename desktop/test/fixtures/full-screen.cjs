// Another app in full screen, for test/dock-smoke.mjs: `electron test/fixtures/full-screen.cjs <data folder>`.
// It says "full" once the system has given it the whole screen, and goes when its input closes.
const { app, BrowserWindow } = require("electron");
app.setPath("userData", process.argv.at(-1));
app.whenReady().then(() => {
  const win = new BrowserWindow({ title: "Another app", backgroundColor: "#204060", width: 700, height: 500 });
  win.on("page-title-updated", (event) => event.preventDefault());
  win.on("enter-full-screen", () => setTimeout(() => console.log("full"), 1500));
  win.loadURL("data:text/html,<title>Another app</title><body style='background:%23204060'>");
  win.once("ready-to-show", () => setTimeout(() => win.setFullScreen(true), 500));
});
process.stdin.on("end", () => app.exit()).resume();

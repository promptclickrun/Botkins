
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application(input.app);
  if (!app.running()) {
    if (!input.launch) return "not-running";
    app.launch();
  }
  app.name();
  return "ok";
}

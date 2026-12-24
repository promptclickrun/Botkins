// What the app asks of the system, kept for a test instead of shown to the person at this computer:
// its menus, notifications, shortcuts and file dialogs. Loaded before the app (`electron -r`).
if (process.versions.electron && process.type === "browser") {
  const { Tray, Notification, globalShortcut, dialog } = require("electron");
  const native = (globalThis.__native = { tray: null, icon: null, notes: [], shortcuts: {}, dialogs: [], files: null });
  const { setContextMenu } = Tray.prototype;
  Tray.prototype.setContextMenu = function (menu) {
    Object.assign(native, { icon: this, tray: menu });
    return setContextMenu.call(this, menu);
  };
  Notification.isSupported = () => true;
  Notification.prototype.show = function () {
    native.notes.push(this);
    this.emit("show");
  };
  globalShortcut.register = (accelerator, pressed) => {
    native.shortcuts[accelerator] = pressed;
    return true;
  };
  globalShortcut.isRegistered = (accelerator) => accelerator in native.shortcuts;
  globalShortcut.unregister = (accelerator) => void delete native.shortcuts[accelerator];
  dialog.showOpenDialog = async (...args) => {
    native.dialogs.push(args.at(-1));
    return native.files ? { canceled: false, filePaths: native.files } : { canceled: true, filePaths: [] };
  };
}

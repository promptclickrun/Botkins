// What this computer's own features need from its system, for the first run's access step and
// Settings › Device access. It only gathers the checks those features already have (computer use,
// screen sharing, hold to dictate, Messages, notifications) and shows what applies on this system.
// Everything is optional, and nothing asks the system until the person presses a row's button.
//
// States: "granted", "ask" (the system can still be asked), "denied" (only its settings change it) and
// "unknown" (the system doesn't say, as for notifications).
const MIC = { granted: "granted", "not-determined": "ask" };
const WINDOWS_MIC = "ms-settings:privacy-microphone";

/**
 * @param options.computerUse        { status(), requestPermission(kind) }: Accessibility and Screen Recording on a Mac
 * @param options.dictation          { status(), requestPermission(kind), openPermissionSettings(kind) }: the microphone on a Mac
 * @param options.mac                { available(), detect: { fullDisk() }, grant(permission) }: Messages and Mail on a Mac
 * @param options.systemPreferences  Electron's, for the microphone on Windows
 * @param options.notifications      { supported(), test() }
 */
export function createComputerAccess({ platform, computerUse, dictation, mac, systemPreferences, notifications, openExternal }) {
  const quiet = async (read, otherwise) => {
    try {
      return await read();
    } catch {
      return otherwise;
    }
  };
  const microphone = () =>
    platform === "darwin" ? dictation()?.status?.()?.permissions?.microphone : platform === "win32" ? systemPreferences?.getMediaAccessStatus?.("microphone") : undefined;

  /** The rows for this system, in order: [{ id, state }]. Empty when nothing applies. */
  async function status(scope) {
    const rows = [];
    if (platform === "darwin") {
      const { permissions } = (await quiet(() => computerUse.status(scope), null)) ?? {};
      if (permissions) {
        rows.push({ id: "accessibility", state: permissions.accessibility ? "granted" : "ask" });
        rows.push({ id: "screenRecording", state: permissions.screenRecording ? "granted" : "ask" });
      }
    }
    if (scope === "screen") return rows;
    const mic = await quiet(microphone, undefined);
    if (mic && mic !== "unsupported") rows.push({ id: "microphone", state: mic === "unknown" ? "ask" : MIC[mic] ?? "denied" });
    if (await quiet(() => notifications.supported(), false)) rows.push({ id: "notifications", state: "unknown" });
    if (platform === "darwin" && (await quiet(() => mac.available(), false))) {
      rows.push({ id: "fullDisk", state: (await quiet(() => mac.detect.fullDisk(), false)) ? "granted" : "ask" });
    }
    return rows;
  }

  /** A row's button: asks the system, or opens the settings page where the answer is changed. */
  async function request(id, scope) {
    const row = (await status(scope)).find((one) => one.id === id);
    if (!row) throw new Error("This computer doesn't use that permission.");
    if (id === "notifications") notifications.test();
    else if (row.state === "granted") return status(scope);
    else if (id === "accessibility" || id === "screenRecording") await computerUse.requestPermission(id);
    else if (id === "fullDisk") await mac.grant("fullDisk");
    else if (platform === "win32") await openExternal(WINDOWS_MIC);
    else if (row.state === "denied") await dictation().openPermissionSettings("microphone");
    else await dictation().requestPermission("microphone");
    return status(scope);
  }
  return { status, request };
}

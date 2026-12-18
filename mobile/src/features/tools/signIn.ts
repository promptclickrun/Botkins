// A tool's browser sign-in (OAuth), started from the phone. When the computer can hand the sign-in
// to the phone ("startMcpSignIn"), the page opens in the phone's browser and the address it comes
// back to goes to the computer, which trades it for tokens itself. A computer with no browser (a
// server) can only sign in this way. An older computer opens the page in its own browser.
//
// A tool behind Microsoft Entra signs in with a code instead: the computer answers `code`, the phone
// shows it and copies it, opens Microsoft's page, and then waits for the computer to see the sign-in done.
import * as Clipboard from "expo-clipboard";
import * as WebBrowser from "expo-web-browser";
import { Alert } from "react-native";
import type { Calls, McpAuth } from "@/link/types";
import { api, callHost, hostView } from "@/state/link";
import { useApp } from "@/state/store";

export const PHONE_SIGN_IN = "startMcpSignIn";

/** Whether the paired computer lets the phone's browser do a tool's sign-in. */
export const phoneSignIn = (capabilities: string[] | undefined) => !!capabilities?.includes(PHONE_SIGN_IN);

/** The page's answer, when it came back to the address the computer named. null when the person closed the page. */
export function answerOf(result: WebBrowser.WebBrowserAuthSessionResult, redirect: string): string | null {
  if (result.type !== "success") return null;
  const base = redirect.replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + base + "/?[?#]").test(result.url) ? result.url : null;
}

/** A sign-in code as the computer gave it, when it is one: short, letters, digits and dashes. */
export const codeOf = (code: unknown): string | null => (typeof code === "string" && /^[A-Za-z0-9-]{4,24}$/.test(code) ? code : null);

/** Shows the code, copies it, and opens the page to type it on. Resolves false when the person cancels. */
function showCode(code: string): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert("Enter this code on Microsoft's page", code + "\n\nIt's copied. Paste it there, then sign in. Botkins finishes by itself.", [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: "Open the page", onPress: () => resolve(true) },
    ]),
  );
}

/** Signs a tool in. Resolves the tool's sign-in state once it is done, or undefined when it was cancelled. Throws what went wrong. */
export async function signInTool(id: string, host?: string): Promise<McpAuth | undefined> {
  // Account IDs are native to the selected computer. Keep the callback on that same Link
  // even if Settings changes computers while the browser is open.
  const capabilities = host ? hostView(host).parts.meta?.capabilities : useApp.getState().parts.meta?.capabilities;
  const cancel = () => host ? callHost<boolean>(host, "cancelMcpSignIn", id) : api.cancelMcpSignIn(id);
  const finish = (answer: string) => host ? callHost<ReturnType<Calls["link.finishMcpSignIn"]>>(host, "link.finishMcpSignIn", id, answer) : api["link.finishMcpSignIn"](id, answer);
  if (!phoneSignIn(capabilities)) return host ? callHost<McpAuth>(host, "signInMcpServer", id) : api.signInMcpServer(id);
  const { url, redirect, code } = await (host ? callHost<ReturnType<Calls["link.startMcpSignIn"]>>(host, "link.startMcpSignIn", id) : api["link.startMcpSignIn"](id));
  if (!/^https:\/\//i.test(url)) {
    void cancel().catch(() => {});
    throw new Error("That sign-in page can't be opened.");
  }
  const typed = codeOf(code);
  if (code !== undefined) {
    if (!typed) {
      void cancel().catch(() => {});
      throw new Error("That sign-in code can't be shown.");
    }
    await Clipboard.setStringAsync(typed).catch(() => {});
    if (!(await showCode(typed))) {
      void cancel().catch(() => {});
      return undefined;
    }
    // The page is only where the code is typed: nothing comes back from it. The computer sees the sign-in done.
    await WebBrowser.openBrowserAsync(url).catch(() => {});
    // Each ask waits a short while on the computer, so it fits through the relay; it is asked again until the sign-in ends.
    for (;;) {
      let done: Awaited<ReturnType<(typeof api)["link.finishMcpSignIn"]>>;
      try {
        done = await finish("");
      } catch (error) {
        // Cancel on the tool's page ends the wait as a cancel, not as an error.
        if (/cancel/i.test(error instanceof Error ? error.message : String(error))) return undefined;
        throw error;
      }
      if (!(done && "pending" in done)) return done;
    }
  }
  const result = await WebBrowser.openAuthSessionAsync(url, redirect);
  const answer = answerOf(result, redirect);
  if (!answer) {
    void cancel().catch(() => {});
    return undefined;
  }
  const done = await finish(answer);
  return done && "pending" in done ? undefined : done;
}

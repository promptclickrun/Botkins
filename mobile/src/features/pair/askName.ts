// Use the signed-in person's profile for a new pairing or team request.
// A local-only installation asks for a name in the existing sheet.
import { router } from "expo-router";
import { useProfile } from "@/state/profile";

let waiting: ((name: string | null) => void) | undefined;

export function askPersonName(signal?: AbortSignal): Promise<string | null> {
  waiting?.(null);
  const { home, session } = useProfile.getState();
  const name = session && (home?.profile.name || session.name).trim();
  if (name) return Promise.resolve(name);
  return new Promise((resolve) => {
    const cancel = () => finish(null);
    const finish = (value: string | null) => {
      signal?.removeEventListener("abort", cancel);
      waiting = undefined;
      resolve(value);
    };
    waiting = finish;
    signal?.addEventListener("abort", cancel);
    router.push("/pair/name");
  });
}

/** Bind each sheet to its own request. A closing sheet must never answer a newer one. */
export function nameResponder() {
  const done = waiting;
  return (name: string | null) => {
    if (!done || waiting !== done) return false;
    done(name);
    return true;
  };
}

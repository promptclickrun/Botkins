import { demoCode } from "@/state/hostedDemo";

// Only a local sequence number goes through Expo Router and navigation history.
let sequence = 0;
let pending: string | null = null;

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  if (!/^botkins:\/\/demo(?:[/?#]|$)/i.test(path)) return path;
  const match = /^botkins:\/\/demo\?c=([^&#]+)$/i.exec(path);
  try {
    pending = match ? demoCode(decodeURIComponent(match[1].replace(/\+/g, " "))) : null;
  } catch {
    pending = null;
  }
  return "/demo?request=" + ++sequence;
}

export function demoIntent(request?: string) {
  const id = sequence;
  const linked = !!request && request === String(id);
  return {
    get code() { return linked && id === sequence ? pending : null; },
    current: () => id === sequence,
    clear: () => { if (linked && id === sequence) pending = null; },
  };
}

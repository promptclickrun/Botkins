// What this computer's system lets Botkins use: the first run's second step, and Settings › Device
// access. Only what applies on this system is listed (desktop/computer-access.mjs), all of it optional.
import { useCallback, useEffect, useRef, useState } from "react";
import { Accessibility, ArrowRight, Bell, Check, HardDrive, LoaderCircle, MessageSquare, Mic, ScreenShare } from "lucide-react";
import { AIConsentBody } from "./AIConsent";
import { FirstRunFrame, type OtherPath } from "./FirstRun";
import { Group, errorText } from "./SettingsRows";
import { ACCESS_WORDS, accessButton } from "./deviceAccessRows";
import type { ComputerAccess, State } from "./types";
import "./consent.css";

const api = window.botkins;
const ICONS = { accessibility: Accessibility, screenRecording: ScreenShare, microphone: Mic, notifications: Bell, fullDisk: MessageSquare } as const;

/** The rows, looked at again whenever the window comes back from the system's settings. Undefined while unknown. */
function useComputerAccess() {
  const [rows, setRows] = useState<ComputerAccess[]>();
  const [failed, setFailed] = useState(false);
  const look = useCallback(() => {
    api.computerAccess().then((next) => (setRows(next), setFailed(false)), () => setFailed(true));
  }, []);
  useEffect(() => {
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [look]);
  return { rows, failed, setRows };
}

function AccessRows({ rows, setRows }: { rows: ComputerAccess[]; setRows: (rows: ComputerAccess[]) => void }) {
  const [busy, setBusy] = useState("");
  const [tested, setTested] = useState(false);
  const [problem, setProblem] = useState("");
  const ask = async (id: ComputerAccess["id"]) => {
    setBusy(id);
    setProblem("");
    try {
      setRows(await api.requestComputerAccess(id));
      if (id === "notifications") setTested(true);
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy("");
    }
  };
  return (
    <>
      <ul className="access-rows" aria-label="Access on this computer">
        {rows.map(({ id, state }) => {
          const Icon = ICONS[id] ?? HardDrive;
          const words = ACCESS_WORDS[id];
          const label = accessButton(id, state);
          return (
            <li key={id}>
              <Icon size={20} aria-hidden="true" />
              <span className="access-text">
                <strong>{words.name}</strong>
                <small>{id === "notifications" && tested ? "Sent. If nothing appeared, turn on Botkins in your system's notification settings." : words.why}</small>
              </span>
              {label ? (
                <button type="button" disabled={!!busy} aria-label={label + ", " + words.name} onClick={() => void ask(id)}>
                  {label}
                </button>
              ) : (
                <span className="access-on">
                  <Check size={14} strokeWidth={3} aria-hidden="true" />
                  Allowed
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {problem && (
        <p className="consent-failed" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

/** The first run's second step. With nothing to show (or no answer) it moves on by itself, once. */
export function AccessStep({ finish, other }: { finish: () => Promise<unknown>; other?: (path: OtherPath) => void }) {
  const { rows, failed, setRows } = useComputerAccess();
  const [leaving, setLeaving] = useState(false);
  const [problem, setProblem] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const skipped = useRef(false);
  useEffect(() => heading.current?.focus(), []);
  const go = async () => {
    setLeaving(true);
    setProblem("");
    try {
      await finish();
    } catch (e) {
      setProblem(errorText(e));
      setLeaving(false);
    }
  };
  useEffect(() => {
    if (skipped.current || !(failed || rows?.length === 0)) return;
    skipped.current = true;
    void go();
  }, [rows, failed]);
  return (
    <FirstRunFrame step={2} label="access-title" stepRef={heading} other={other} busy={!rows && !failed}>
      {rows?.length ? (
        <AccessRows rows={rows} setRows={setRows} />
      ) : (
        <p className="welcome-signed" role="status">
          <LoaderCircle size={15} className="spin" />
          Checking this computer…
        </p>
      )}
      {problem && (
        <p className="consent-failed" role="alert">
          {problem}
        </p>
      )}
      <div className="welcome-action">
        <button className="welcome-primary" disabled={leaving || (!rows && !failed)} onClick={() => void go()}>
          Continue
          <ArrowRight size={16} />
        </button>
      </div>
    </FirstRunFrame>
  );
}

/** Settings › Device access: AI sharing in this window, and this computer's own permissions. */
export default function DeviceAccessSettings({ state }: { state: State }) {
  const { rows, failed, setRows } = useComputerAccess();
  const choice = state.settings.aiSharing;
  return (
    <>
      <Group title="AI sharing" footer={choice === "allow" ? "Allowed on this computer." : "Off. Bots on this computer can't answer, and nothing you write here is sent."}>
        <div className="consent-settings">
          <AIConsentBody current={choice} />
        </div>
      </Group>
      {failed && <p role="alert">Botkins couldn't check this computer's permissions.</p>}
      {!!rows?.length && (
        <Group title="This computer" footer="Everything here is optional.">
          <AccessRows rows={rows} setRows={setRows} />
        </Group>
      )}
    </>
  );
}

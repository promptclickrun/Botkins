import { useEffect, useRef, useState } from "react";

const api = window.botkins;

export const HOLD_KEY_OPTIONS = [
  { id: "right-option", name: "Right Option" },
  { id: "left-option", name: "Left Option" },
  { id: "fn", name: "Fn / Globe" },
  { id: "right-command", name: "Right Command" },
  { id: "right-control", name: "Right Control" },
  { id: "f5", name: "F5" },
  { id: "option-space", name: "Option+Space" },
];

/** `label` is what the host calls the key in use (HoldDictateStatus.keyLabel). */
export const holdKeyName = (key: string, label?: string) => HOLD_KEY_OPTIONS.find((o) => o.id === key)?.name ?? label ?? "Your own";

/** The hold key: one of the usual ones, or whatever the person holds down after "Set your own". */
export function HoldKeyField({ id, describedBy, value, label, disabled, save }: { id: string; describedBy?: string; value: string; label?: string; disabled: boolean; save: (key: string) => void }) {
  const [listening, setListening] = useState(false);
  const [held, setHeld] = useState("");
  const [problem, setProblem] = useState("");
  const saved = useRef(save);
  saved.current = save;

  useEffect(() => {
    if (!listening) return;
    let keys: string[] = [];
    let live = true;
    void api.holdDictatePause(true).catch(() => {});
    const down = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "Escape") return setListening(false);
      if (e.repeat || keys.includes(e.code)) return;
      setProblem("");
      keys = [...keys, e.code];
      const now = keys;
      void api.holdDictateKeys(now).then((read) => live && keys === now && setHeld(read.label), () => {});
    };
    // Letting go of any of them ends it: macOS sends no key-up for a letter held with Command.
    const up = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!keys.length) return;
      const pressed = keys;
      keys = [];
      setHeld("");
      void api.holdDictateKeys(pressed).then(
        ({ key, rule }) => {
          if (!live) return;
          if (!key) return setProblem(rule);
          setListening(false);
          saved.current(key);
        },
        () => live && setProblem("That key couldn't be read. Try again."),
      );
    };
    const stop = () => setListening(false);
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", stop);
    return () => {
      live = false;
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", stop);
      setHeld("");
      void api.holdDictatePause(false).catch(() => {});
    };
  }, [listening]);

  const own = !HOLD_KEY_OPTIONS.some((o) => o.id === value);
  return (
    <div className="hold-key">
      <div className="hold-key-row">
        {listening ? (
          <output className="hold-key-listen" role="status">
            {held || "Hold your keys, then let go"}
          </output>
        ) : (
          <select id={id} aria-describedby={describedBy} disabled={disabled} value={value} onChange={(e) => saved.current(e.target.value)}>
            {own && <option value={value}>{holdKeyName(value, label)}</option>}
            {HOLD_KEY_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="set-button"
          disabled={disabled}
          onClick={() => {
            setProblem("");
            setListening(!listening);
          }}
        >
          {listening ? "Cancel" : "Set your own"}
        </button>
      </div>
      {problem && (
        <small className="error-text" role="alert">
          {problem}
        </small>
      )}
    </div>
  );
}

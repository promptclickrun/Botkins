// A measuring probe for a development build: how smooth the app is while a script scrolls it.
// It is in the bundle only when Metro was started with EXPO_PUBLIC_BOTKINS_PERF=1 (the root layout
// wraps the app in it then); otherwise the app has none of this.
//
// Once a second it posts one line to the collector (scripts/perf-collect.mjs, at
// EXPO_PUBLIC_BOTKINS_PERF_URL, by default http://127.0.0.1:8097):
//   js    frames the JS thread drew, how many came late (over 1.5 frames), the longest gap, and the
//         time it was blocked (the part of every gap over 50 ms that is past one frame)
//   ui    the same for the UI thread, counted in a Reanimated frame callback
//   react commits and the time they took (a development bundle only: React reports none otherwise)
// The script that drives the simulator marks what it is doing (POST /mark), and the collector's
// summary gives each step its own numbers. Nothing here is shown to the person or kept on the phone.
import { Profiler, type ReactNode, useEffect } from "react";
import { useFrameCallback, useSharedValue } from "react-native-reanimated";

export const PERF_ON = process.env.EXPO_PUBLIC_BOTKINS_PERF === "1";
const URL = process.env.EXPO_PUBLIC_BOTKINS_PERF_URL ?? "http://127.0.0.1:8097";
/** A frame that takes longer than this many frames' time came late. */
const LATE = 1.5;
const FRAME_MS = 1000 / 60;
/** A gap longer than this counts as the thread being blocked. */
const BLOCKED_MS = 50;

const react = { commits: 0, ms: 0, worst: 0 };
function onRender(_id: string, _phase: string, actualDuration: number) {
  react.commits++;
  react.ms += actualDuration;
  if (actualDuration > react.worst) react.worst = actualDuration;
}

function Probe({ children, where }: { children: ReactNode; where: string }) {
  // The UI thread's frames: [frames, late, longest gap in ms, blocked ms], written on that thread only.
  const ui = useSharedValue<[number, number, number, number]>([0, 0, 0, 0]);
  useFrameCallback((frame) => {
    "worklet";
    const gap = frame.timeSincePreviousFrame ?? 0;
    const [frames, late, worst, blocked] = ui.value;
    ui.value = [frames + 1, late + (gap > LATE * FRAME_MS ? 1 : 0), gap > worst ? gap : worst, blocked + (gap > BLOCKED_MS ? gap - FRAME_MS : 0)];
  });
  useEffect(() => {
    let last = performance.now();
    const js = { frames: 0, late: 0, worst: 0, blocked: 0 };
    let frame = requestAnimationFrame(function tick(now) {
      const gap = now - last;
      last = now;
      js.frames++;
      if (gap > LATE * FRAME_MS) js.late++;
      if (gap > js.worst) js.worst = gap;
      if (gap > BLOCKED_MS) js.blocked += gap - FRAME_MS;
      frame = requestAnimationFrame(tick);
    });
    const timer = setInterval(() => {
      const [frames, late, worst, blocked] = ui.value;
      ui.value = [0, 0, 0, 0];
      const line = {
        t: Date.now(),
        where: whereNow,
        // A development bundle draws several times slower than a release: every line says which it was.
        dev: __DEV__,
        js: { ...js },
        ui: { frames, late, worst, blocked },
        react: { ...react },
      };
      js.frames = js.late = js.worst = js.blocked = 0;
      react.commits = react.ms = react.worst = 0;
      void fetch(URL + "/perf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(line) }).catch(() => {});
    }, 1000);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, [ui]);
  whereNow = where;
  return (
    <Profiler id="app" onRender={onRender}>
      {children}
    </Profiler>
  );
}
let whereNow = "";

/** Wraps the app when the probe is on; with it off the children are returned as they are. */
export function PerfProbe({ children, where }: { children: ReactNode; where: string }) {
  if (!PERF_ON) return children;
  return <Probe where={where}>{children}</Probe>;
}

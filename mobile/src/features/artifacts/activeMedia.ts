// Coordinates media playback across chat inline videos, carousels, fullscreen gallery, and A2UI surfaces
// so starting one clip pauses any other clip currently playing on the phone.
let activeMediaStop: (() => void) | null = null;

export function claimMobileMedia(stopFn: () => void) {
  if (activeMediaStop && activeMediaStop !== stopFn) {
    try {
      activeMediaStop();
    } catch {
      // ignore
    }
  }
  activeMediaStop = stopFn;
}

export function releaseMobileMedia(stopFn: () => void) {
  if (activeMediaStop === stopFn) {
    activeMediaStop = null;
  }
}

export function stopActiveMobileMedia() {
  if (!activeMediaStop) return;
  const stop = activeMediaStop;
  activeMediaStop = null;
  try {
    stop();
  } catch {
    // ignore
  }
}

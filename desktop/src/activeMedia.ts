// Coordinates inline HTML5 media playback across chat messages, carousels, A2UI surfaces, and the lightbox
// so starting one video or audio clip pauses any other clip currently playing in the window.
let activeMediaElement: HTMLMediaElement | null = null;

export function claimActiveMedia(el: HTMLMediaElement | null) {
  if (!el) return;
  if (activeMediaElement && activeMediaElement !== el) {
    try {
      activeMediaElement.pause();
    } catch {
      // ignore
    }
  }
  activeMediaElement = el;
}

export function releaseActiveMedia(el: HTMLMediaElement | null) {
  if (el && activeMediaElement === el) {
    activeMediaElement = null;
  }
}

export function pauseActiveMedia() {
  if (!activeMediaElement) return;
  try {
    activeMediaElement.pause();
  } catch {
    // ignore
  }
  activeMediaElement = null;
}

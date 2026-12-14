import { defineCapability } from './index.mjs';

// Serialize admission, not delivery. The next steer need not wait for the tool to finish.
export function orderedSteering(deliver) {
  let tail = Promise.resolve();
  return next => {
    const admission = tail.then(() => deliver(next));
    // The caller gets the error. A failed admission must not poison the next one.
    tail = admission.catch(() => {});
    return admission;
  };
}

export default defineCapability({id:'steering'});

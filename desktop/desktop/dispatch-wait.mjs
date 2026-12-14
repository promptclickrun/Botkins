// Hold one authenticated status request per job. A lost reply or older peer
// falls back to a normal status check, never a new submit or an approval.
export const STATUS_WAIT_MS = 2500;

export function waitForJobChange(task, waitMs) {
  if (task.wake || !Number.isInteger(waitMs) || waitMs < 1) return;
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      delete task.wake;
      resolve();
    };
    const timer = setTimeout(finish, Math.min(waitMs, STATUS_WAIT_MS));
    task.wake = finish;
  });
}

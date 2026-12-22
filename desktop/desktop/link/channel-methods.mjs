// The calls of "channel-work-v1", in a file of their own with no Node imports: the phone app bundles this
// one (src/state/unified.ts) and can't bundle methods.mjs, which checks what a phone sends on the computer.
export const CHANNEL_WORK_METHODS = ["repositories", "grow", "update", "saveGoal", "removeGoal", "saveBrief", "history", "restore", "attachRepo", "detachRepo", "syncRepo", "resolveConflict"].map((name) => "channelWork." + name);

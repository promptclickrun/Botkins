import { AppState, Platform } from "react-native";
import * as TaskManager from "expo-task-manager";

const name = "botkins-widget-refresh";
// The native scheduler registers at iOS launch even when no JS task is defined.
// Only link and load it on Android. iOS uses the existing silent push task.
const scheduler = Platform.OS === "android" ? require("expo-background-task") as typeof import("expo-background-task") : null;

if (scheduler && !TaskManager.isTaskDefined(name)) {
  const { BackgroundTaskResult } = scheduler;
  TaskManager.defineTask(name, async ({ error }) => {
    if (error) {
      console.warn("Android could not start the widget refresh.");
      return BackgroundTaskResult.Failed;
    }
    if (AppState.currentState === "active") return BackgroundTaskResult.Success;
    const { holdBackgroundLink, restIfAway, syncForPush } = await import("./link");
    const release = holdBackgroundLink("widgets");
    try {
      if (!await syncForPush(20_000, { prefetchChats: false })) return BackgroundTaskResult.Failed;
      await (await import("./widgets")).flushWidgets();
      return BackgroundTaskResult.Success;
    } catch {
      console.warn("Android could not refresh saved widgets.");
      return BackgroundTaskResult.Failed;
    } finally {
      release();
      restIfAway();
    }
  });
}

export async function scheduleWidgetSync(needed: boolean) {
  if (!scheduler) throw new Error("Only Android uses scheduled widget sync.");
  if (needed) await scheduler.registerTaskAsync(name, { minimumInterval: 30 });
  else await scheduler.unregisterTaskAsync(name);
}

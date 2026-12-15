import { AppState, Platform } from "react-native";
import * as TaskManager from "expo-task-manager";
import { BackgroundTaskResult, registerTaskAsync, unregisterTaskAsync } from "expo-background-task";

const name = "botkins-widget-refresh";

// Android doesn't receive the silent iOS wake. WorkManager starts JS without mounting a screen.
if (Platform.OS === "android" && !TaskManager.isTaskDefined(name)) {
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
  if (needed) await registerTaskAsync(name, { minimumInterval: 30 });
  else await unregisterTaskAsync(name);
}

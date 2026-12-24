import "./src/state/widgetRefresh";
import "expo-router/entry";
import { Car } from "./modules/botkins-car";
import { listenForShortcuts } from "./src/features/shortcuts/bridge";

// App Intents can start the JS runtime without mounting a scene.
listenForShortcuts(false);
// So can a car. The rest of it loads only in a build with a CarPlay screen.
if (Car) require("./src/features/car").listenForCar();

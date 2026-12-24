// The wire between the app and its CarPlay screen (plugins/carplay). `Car` is null in a build without
// that screen, on an iPhone too old for it, and on Android.
import { type EventSubscription, requireOptionalNativeModule } from "expo-modules-core";

export type CarEvent = {
  type: "opened" | "away" | "closed" | "tap" | "mute" | "end" | "retry" | "dismiss" | "interrupted" | "phone";
  /** tap: the bot. */
  id?: string;
  /** phone: the app's window on the iPhone came to the front. opened: CarPlay came back to the app by itself. interrupted: it began (true) or is over. */
  on?: boolean;
};
type Native = {
  supported: boolean;
  /** Draws a screen: the JSON of `drawn` in src/features/car/index.ts. */
  show(screen: string): void;
  /** Gives the sound back to the car once the call let go of it. A call that starts meanwhile keeps it. */
  releaseAudio(): void;
  /** Whether the app is in front on the iPhone itself, where a permission can be asked for. */
  phoneInFront(): Promise<boolean>;
  /** What happened before JavaScript ran is sent as soon as this listens. */
  addListener(name: "event", listener: (event: CarEvent) => void): EventSubscription;
};

const native = requireOptionalNativeModule<Native>("BotkinsCar");
export const Car = native?.supported ? native : null;

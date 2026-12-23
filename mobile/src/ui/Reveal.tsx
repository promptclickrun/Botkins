// Fades in the newest letters of the one Text inside it, natively (modules/botkins-reveal). The text is
// laid out in its final place first. An app built without the module shows the text as it is.
import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";

const Native = requireOptionalNativeModule("BotkinsReveal")
  ? requireNativeView<ViewProps & { on: boolean; release: number[] }>("BotkinsReveal")
  : null;

/** New letters start at `at` (ms since 1970), one every `pace` ms. `seen` letters were there before this view was. */
export type RevealProps = { on: boolean; at: number; pace: number; seen: number };

export function Reveal({ on, at, pace, seen, children }: RevealProps & { children: ReactNode }) {
  if (!Native) return <View>{children}</View>;
  return <Native on={on} release={[at, pace, seen]}>{children}</Native>;
}

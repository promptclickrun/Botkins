import type { MenuAction } from "@react-native-menu/menu";
import type { BarButton } from "@/features/chat/duoActions";

/** One source of actions for the page header and the Duo's native toolbar. */
export type FaceAction = {
  key: string;
  label: string;
  symbol: string;
  active?: boolean;
  menu?: MenuAction[];
  run: (event: string) => void;
};

// A menu choice such as "section:work" must stay distinct from every other
// item's choices. UIKit returns the leaf id over the same string-only bridge.
function choices(key: string, actions: MenuAction[]): MenuAction[] {
  return actions.map(action => ({
    ...action, id: key + ":" + action.id,
    ...(action.subactions && { subactions: choices(key, action.subactions) }),
  }));
}

export function faceButtons(commands: readonly FaceAction[]): BarButton<string>[] {
  return commands.map(({ key, label, symbol, active, menu }) => ({
    key, label, symbol, value: "",
    ...(active && { on: "yes" as const }),
    ...(menu && { menu: JSON.stringify(choices(key, menu)) }),
  }));
}

export function pickFaceAction(commands: readonly FaceAction[], event: string) {
  const separator = event.indexOf(":");
  const key = separator < 0 ? event : event.slice(0, separator);
  const item = commands.find(command => command.key === key);
  if (!item || !!item.menu !== (separator >= 0)) return;
  // Each menu handler checks the current actions again before making a change.
  item.run(separator < 0 ? key : event.slice(separator + 1));
}

// macOS has no title bar: the page runs to the top edge, and the close, minimize and zoom buttons
// sit over it. The page finds them through Window Controls Overlay (src/windowControls.ts), so a
// shell that opens the window with these options gets the same layout. Other systems keep their frame.
export const titleBarOptions = (platform = process.platform) =>
  platform === "darwin"
    ? { titleBarStyle: "hidden", titleBarOverlay: true, trafficLightPosition: { x: 20, y: 29 } }
    : {};

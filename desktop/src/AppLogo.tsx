import { useState } from "react";
import type { ComposioToolkit } from "./types";
import "./marketapps.css";

const LOGOS = "https://logos.composio.dev/";

/** An app's logo, or its first letter on a tile when there is none or it doesn't load. */
export function AppLogo({ app, size = 40 }: { app: Pick<ComposioToolkit, "name" | "logo">; size?: number }) {
  const [broken, setBroken] = useState(false);
  const style = { width: size, height: size, borderRadius: Math.round(size * 0.24) };
  // The window's policy lets pictures in from Composio's logo address only (index.html); any other is a letter.
  if (!app.logo || !app.logo.startsWith(LOGOS) || broken)
    return (
      <span className="app-logo app-logo-letter" style={{ ...style, fontSize: Math.round(size * 0.42) }} aria-hidden="true">
        {(app.name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase()}
      </span>
    );
  return (
    <span className="app-logo" style={style} aria-hidden="true">
      <img src={app.logo} alt="" loading={size >= 48 ? "eager" : "lazy"} referrerPolicy="no-referrer" onError={() => setBroken(true)} />
    </span>
  );
}

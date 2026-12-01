import "./fakeApi";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { themeOf, themeVars, type Mode } from "../../src/themes";
import "../../src/tokens.css";
import "../../src/ui.css";
import "../../src/settings.css";
import "./mock.css";
import ChannelsSettings from "../../src/ChannelsSettings";
import type { State } from "../../src/types";
import { BOTS, CONNECTIONS } from "./fixture";

const state = { bots: BOTS, channels: CONNECTIONS, remote: { hosts: [] } } as unknown as State;

// Ink, the default theme, in the mode the page asks for (?mode=dark) or the system's.
const asked = new URLSearchParams(location.search).get("mode");
const mode: Mode = asked === "dark" || asked === "light" ? asked : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
const root = document.documentElement;
root.dataset.mode = mode;
root.dataset.theme = "ink";
root.dataset.backdrop = "clean";
for (const [name, value] of Object.entries(themeVars(themeOf("ink")[mode]))) root.style.setProperty(name, value);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main className="set-page">
      <ChannelsSettings state={state} />
    </main>
  </StrictMode>,
);

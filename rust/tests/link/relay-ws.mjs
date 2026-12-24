// The relay's own package isn't installed here: its one dependency is the desktop app's copy.
import { registerHooks } from "node:module";

const ws = new URL("../../../desktop/node_modules/ws/wrapper.mjs", import.meta.url).href;
registerHooks({ resolve: (name, context, next) => (name === "ws" ? { url: ws, shortCircuit: true } : next(name, context)) });

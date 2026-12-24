// Lets Node run the phone's TypeScript as it is: its imports leave out the file extension.
import { register } from "node:module";
register(new URL("./hooks.mjs", import.meta.url));

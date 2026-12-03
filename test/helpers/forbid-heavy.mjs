import { register } from "node:module";

register(new URL("./forbid-heavy-hooks.mjs", import.meta.url));

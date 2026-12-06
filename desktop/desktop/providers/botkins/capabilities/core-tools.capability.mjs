import { defineCapability } from './index.mjs';
export const coding = ['read','bash','edit','write','grep','find','ls'];
export default defineCapability({id:'core-tools', applies:t => !t.sourcesOnly, tools:ctx => [ctx.bash(), ...(ctx.read ? [ctx.read()] : [])]});

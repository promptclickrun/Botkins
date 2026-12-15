import { isAbsolute } from "node:path";
import { createShopExchange } from "./exchange.mts";

function required(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Set ${name} on the Shop exchange server.`);
  return value;
}

const database = required("SHOP_DATABASE");
if (!isAbsolute(database)) throw new Error("SHOP_DATABASE must be an absolute file path.");
const port = process.env.PORT ?? "8787";
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error("Invalid PORT.");
process.umask(0o077);
const server = createShopExchange({
  database,
  clientId: required("BOTKINS_SHOP_CLIENT_ID"),
  exchangeUrl: required("BOTKINS_SHOP_EXCHANGE_URL"),
  clientSecret: required("SHOP_CLIENT_SECRET"),
  key: required("SHOP_STORE_KEY"),
  capabilities: process.env.SHOP_CAPABILITIES?.trim() ? process.env.SHOP_CAPABILITIES.split(",").map(s => s.trim()) : [],
});
server.listen(Number(port), "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log(`Shop exchange listening on 127.0.0.1:${address.port}`);
});
process.once("SIGTERM", () => server.close());
process.once("SIGINT", () => server.close());

import { Redirect } from "expo-router";

// The Marketplace no longer has this. An older link opens the Marketplace itself.
export default function OldMarketPage() {
  return <Redirect href="/market" />;
}

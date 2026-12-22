import { type Href, Redirect } from "expo-router";

// Before Face, the Chat tab. Its address still opens the bot the person was last with.
export default function Conversation() {
  return <Redirect href={"/main" as Href} />;
}

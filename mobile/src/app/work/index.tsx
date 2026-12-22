import { type Href, Redirect } from "expo-router";

// Before Face, the Work tab. Tasks are with the bot or channel they belong to.
export default function Work() {
  return <Redirect href={"/work/tasks" as Href} />;
}

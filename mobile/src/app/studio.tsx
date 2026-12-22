import { type Href, Redirect } from "expo-router";

// Before Face, the Projects tab.
export default function Studio() {
  return <Redirect href={"/projects" as Href} />;
}

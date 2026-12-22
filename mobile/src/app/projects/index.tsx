import { type Href, Redirect, useLocalSearchParams } from "expo-router";

/** Before Face, the Projects list. A project is a channel now, and an old "New project" link (`?new=1`) opens New channel. */
export default function Projects() {
  const { new: fresh } = useLocalSearchParams<{ new?: string }>();
  return <Redirect href={(fresh === "1" ? "/topic-channel" : "/channels") as Href} />;
}

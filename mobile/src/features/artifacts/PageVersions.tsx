// The versions the computer kept of an HTML page ("page-preview-v1"), newest first, over the open page.
import { router, useLocalSearchParams } from "expo-router";
import { CircleAlert } from "lucide-react-native";
import { useEffect, useState } from "react";
import { usePart } from "@/state/hooks";
import { past } from "@/state/time";
import { EmptyState, Group, Loading, Row, Sheet } from "@/ui";
import { type PageVersion, versionName } from "../../../../desktop/src/shared/pagePreview";
import { pickVersion, readPageVersions, usePickedVersions } from "./data";

export default function PageVersions() {
  const { id = "" } = useLocalSearchParams<{ id: string }>();
  const revision = usePart("revs")?.artifacts;
  const [versions, setVersions] = useState<PageVersion[]>();
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const picked = usePickedVersions((all) => all[id]);
  useEffect(() => {
    let live = true;
    readPageVersions(id).then(
      (list) => {
        if (!live) return;
        setVersions(list);
        setFailed(false);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [id, revision, tries]);
  const newest = versions?.[0]?.version ?? 0;
  const shown = picked ?? newest;
  return (
    <Sheet title="Versions">
      {!versions ? (
        failed ? <EmptyState icon={CircleAlert} title="Couldn't read the versions" action="Try again" onAction={() => setTries((n) => n + 1)} /> : <Loading />
      ) : (
        <Group>
          {versions.map((item) => (
            <Row key={item.version} title={versionName(item, newest)} subtitle={past(item.time)}
              tone={item.version === shown ? "accent" : undefined} value={item.version === shown ? "Shown" : undefined}
              onPress={() => {
                pickVersion(id, item.version === newest ? undefined : item.version);
                router.back();
              }} />
          ))}
        </Group>
      )}
    </Sheet>
  );
}

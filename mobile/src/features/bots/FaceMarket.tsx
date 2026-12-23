import { Image } from "expo-image";
import { useEffect, useState } from "react";
import { Alert, FlatList, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFaces } from "@/data/downloadedFaces";
import { faceCatalog, installFace, purgeFaces, removeFace } from "@/state/faceFiles";
import { Button, Group, Label, Row, space, T, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import type { MarketFace } from "../../../link-host/face-market.mjs";

export function FaceMarket({ supported, select }: { supported: boolean; select: (id: string) => void }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<MarketFace[]>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const installed = useFaces();
  const downloads = [...installed.values()].filter(face => !face.generated);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setRows(undefined);
    setError("");
    faceCatalog().then(
      (list) => {
        if (active) setRows(list);
      },
      (e) => {
        if (active) setError(String(e.message));
      },
    );
    return () => {
      active = false;
    };
  }, [open, retry]);
  async function change(id: string, item?: MarketFace) {
    setBusy(id);
    setError("");
    try {
      if (item) {
        await installFace(item);
        if (supported) {
          select(id);
          setOpen(false);
        }
      } else await removeFace(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change downloaded faces.");
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <Button title="More faces" variant="ghost" onPress={() => setOpen(true)} />
      <Modal visible={open} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setOpen(false)}>
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
          <View style={{ padding: space.lg, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <T variant="title1">More faces</T>
            <Button title="Done" size="sm" onPress={() => setOpen(false)} />
          </View>
          <FlatList
            data={rows ?? []}
            keyExtractor={(item) => item.key}
            contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.xxl }}
            ListHeaderComponent={
              <>
                {!supported && <T>Update your connected computer to use downloaded faces.</T>}
                {downloads.length > 0 && (
                  <>
                    <Label>Downloaded on this phone</Label>
                    <Group>
                      {downloads.map(({ head }) => (
                        <Row
                          key={head.id}
                          title={head.name}
                          trailing={<Button title="Remove" size="sm" variant="ghost" disabled={!!busy} accessibilityLabel={"Remove " + head.name}
                            onPress={() => Alert.alert(`Remove “${head.name}”?`, "Bots using it show a built-in face until you download it again.", [
                              { text: "Cancel", style: "cancel" },
                              { text: "Remove", style: "destructive", onPress: () => void change(head.id) },
                            ])} />}
                        />
                      ))}
                    </Group>
                  </>
                )}
                <Label>Catalog</Label>
                {error ? (
                  <>
                    <T>{error}</T>
                    <Button title="Retry" variant="ghost" onPress={() => setRetry(retry + 1)} />
                  </>
                ) : (
                  !rows && <T>Loading faces…</T>
                )}
              </>
            }
            renderItem={({ item }) => (
              <Row
                title={item.name}
                subtitle={item.collection}
                leading={<Image cachePolicy="memory" source={{ uri: item.preview }} style={{ width: 52, height: 52 }} />}
                trailing={
                  <Button
                    title={busy === item.key ? "Downloading…" : installed.has(item.key) ? "Use face" : "Download"}
                    size="sm"
                    disabled={!!busy || (installed.has(item.key) && !supported)}
                    onPress={() => {
                      if (installed.has(item.key)) {
                        select(item.key);
                        setOpen(false);
                      } else void change(item.key, item);
                    }}
                  />
                }
              />
            )}
          />
        </SafeAreaView>
      </Modal>
    </>
  );
}

export function DownloadStorage() {
  const count = [...useFaces().values()].filter(face => !face.generated).length;
  return (
    <Group>
      <Row
        title="Remove downloaded faces"
        subtitle={count ? count + (count === 1 ? " face on this phone" : " faces on this phone") : "None on this phone"}
        disabled={!count}
        onPress={() =>
          Alert.alert("Remove all downloaded faces?", "Bots using a removed face show a built-in face until you download it again.", [
            { text: "Cancel", style: "cancel" },
            {
              text: "Remove all faces",
              style: "destructive",
              onPress: () => {
                void purgeFaces().catch((e) => Alert.alert("Could not remove faces", String(e.message)));
              },
            },
          ])
        }
      />
    </Group>
  );
}

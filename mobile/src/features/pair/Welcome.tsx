import { Image } from "expo-image";
import { type Href, router } from "expo-router";
import { type LucideIcon, Plus, QrCode, UserRound, Users } from "lucide-react-native";
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeInDown } from "react-native-reanimated";
import { BotAvatar, space, T, Tap, useTheme } from "@/ui";
import { useProfile } from "@/state/profile";
import { useShape } from "@/ui/useShape";
import { pairingLayout } from "@/ui/duoLayout";
import { useFaceRoles, useFaceType } from "@/features/face/tokens";
import { faceColors } from "../../../../desktop/src/shared/face";
import { FACE_RADIUS, type FaceRoles } from "../../../../desktop/src/shared/faceTokens";
import { SETUP_WELCOME_SUBTITLE } from "./onboarding";

const WORDMARK = 208;
/** The wordmark's height over its width (assets/images/wordmark.png). */
const WORDMARK_SHAPE = 473 / 1400;
// The page takes Clover's wash, as a Face page takes its bot's.
const PAGE = faceColors({ head: "clover", palette: "original" }, "");
// The six Face characters in two rows, as on the computer's first run.
const BACK = ["wisp", "dune", "ripple"];
const FRONT = ["orbit", "mallow", "clover"];

/** A large Face card with an icon, what it does, and how. The first is filled. */
function Choice({ icon: Icon, roles, title, subtitle, href, primary }: { icon: LucideIcon; roles: FaceRoles; title: string; subtitle: string; href: Href; primary?: boolean }) {
  const type = useFaceType();
  const ink = primary ? roles.inverse : roles.ink;
  return (
    <Tap
      onPress={() => router.push(href)}
      accessibilityLabel={title + ", " + subtitle}
      style={{ minHeight: 64, flexDirection: "row", alignItems: "center", gap: space.lg, padding: space.lg, borderRadius: FACE_RADIUS.card, borderWidth: StyleSheet.hairlineWidth, borderColor: primary ? roles.solid : roles.hairline, backgroundColor: primary ? roles.solid : roles.surface }}
    >
      <Icon size={24} color={primary ? ink : roles.accentText} strokeWidth={2.2} />
      <View style={{ flex: 1, gap: 2 }}>
        <T style={[type.label, { color: ink, fontSize: 17, lineHeight: 22 }]}>{title}</T>
        <T variant="footnote" color={primary ? ink : roles.muted}>{subtitle}</T>
      </View>
    </Tap>
  );
}

export default function Welcome() {
  const { dark } = useTheme();
  const roles = useFaceRoles(PAGE);
  const type = useFaceType();
  const shape = useShape();
  const { insets } = shape.viewport;
  const { first, second } = pairingLayout({ ...shape.viewport, shape });
  const profile = useProfile((state) => state.session);
  // The faces and the actions never compete for the same height. Reserve a scrollable
  // action area even in a short landscape window or when the person uses larger text.
  const hero = second ? first.height : Math.max(0, Math.min(first.height * 0.45, Math.max(116, first.height - 516)));
  const word = Math.min(WORDMARK, first.width * 0.72, hero * 0.88);
  const top = Math.max(0, insets.top - first.y);
  // Two overlapping rows stand about 1.6 faces tall. Too small to read, they are left out.
  const face = Math.floor(Math.min(128, first.width / 3.4, (hero - top - word * WORDMARK_SHAPE - space.xl) / 1.6));
  const actions = second ?? { ...first, y: first.y + hero, height: first.height - hero };
  return (
    <View style={{ flex: 1, backgroundColor: roles.base }}>
      <View style={{ position: "absolute", left: first.x, top: first.y, width: first.width, height: hero, paddingTop: top, alignItems: "center", justifyContent: "center", gap: space.md, overflow: "hidden" }}>
        <Animated.View entering={FadeInDown.delay(150).duration(500)}>
          <Image source={dark ? require("../../../assets/images/wordmark-dark.png") : require("../../../assets/images/wordmark.png")} style={{ width: word, height: word * WORDMARK_SHAPE }} contentFit="contain" accessibilityLabel="Botkins" />
        </Animated.View>
        {face >= 40 && (
          <Animated.View entering={FadeIn.duration(500)} style={{ alignItems: "center" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <View style={{ flexDirection: "row" }}>
              {BACK.map((head) => <BotAvatar key={head} look={{ head, palette: "original" }} size={face * 0.7} badge={false} still />)}
            </View>
            <View style={{ flexDirection: "row", marginTop: -face * 0.12 }}>
              {FRONT.map((head) => <BotAvatar key={head} look={{ head, palette: "original" }} size={face} badge={false} still />)}
            </View>
          </Animated.View>
        )}
      </View>
      <View style={{ position: "absolute", left: actions.x, width: actions.width, top: actions.y, bottom: 0 }}>
        <ScrollView
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ width: "100%", maxWidth: 560, alignSelf: "center", flexGrow: 1, justifyContent: "center", paddingTop: space.md, paddingHorizontal: actions.width < 360 ? space.md : space.xl, paddingBottom: insets.bottom + space.lg, gap: space.md }}
        >
          <T style={[type.title, { color: roles.ink, marginBottom: space.xs }]} center accessibilityRole="header">
            Your bots, in your pocket
          </T>
          <Choice icon={QrCode} roles={roles} title="Connect to my computer" subtitle="Scan the code, or type it in" href="/pair/scan" primary />
          <Choice icon={Users} roles={roles} title="Join a team" subtitle="With the invite code from its owner" href="/join" />
          <Choice icon={Plus} roles={roles} title="Set up a new Botkins" subtitle={SETUP_WELCOME_SUBTITLE} href="/setup" />
          <Choice icon={UserRound} roles={roles} title={profile ? "Use my Botkins profile" : "Set up a Botkins profile"} subtitle={profile ? "Choose a trusted computer or team" : "Optional · use your identity on other devices"} href="/profile" />
          <Tap accessibilityRole="link" onPress={() => router.push("/demo")} style={{ minHeight: 44, justifyContent: "center" }}>
            <T style={[type.label, { color: roles.accentText, fontSize: 17, lineHeight: 22 }]} center>Try a demo with a code</T>
          </Tap>
        </ScrollView>
      </View>
    </View>
  );
}

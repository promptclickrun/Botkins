import { Image } from "expo-image";
import { type Href, router } from "expo-router";
import { type LucideIcon, Plus, QrCode, UserRound, Users } from "lucide-react-native";
import { ScrollView, useWindowDimensions, View } from "react-native";
import Animated, { FadeIn, FadeInDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { brand, radius, space, T, Tap, useTheme } from "@/ui";
import { useProfile } from "@/state/profile";
import { useShape } from "@/ui/useShape";
import { pairingLayout } from "@/ui/duoLayout";
import { SETUP_WELCOME_SUBTITLE } from "./onboarding";

// How much of the illustration's ground the panel covers, so the bots stand just above it.
const OVERLAP = 96;
const WORDMARK = 208;

/** A large card with an icon, what it does, and how. The first is dark. */
function Choice({ icon: Icon, color, title, subtitle, href, primary }: { icon: LucideIcon; color: string; title: string; subtitle: string; href: Href; primary?: boolean }) {
  const { colors } = useTheme();
  const ink = primary ? colors.onPrimary : colors.ink;
  return (
    <Tap
      onPress={() => router.push(href)}
      accessibilityLabel={title + ", " + subtitle}
      style={{ minHeight: 64, flexDirection: "row", alignItems: "center", gap: space.md + 2, padding: space.lg, borderRadius: radius.lg, backgroundColor: primary ? colors.primary : colors.sunken }}
    >
      <Icon size={24} color={primary ? ink : color} strokeWidth={2.2} />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="headline" weight="700" color={ink}>
          {title}
        </T>
        <T variant="footnote" color={primary ? ink : "muted"} style={primary ? { opacity: 0.8 } : undefined}>
          {subtitle}
        </T>
      </View>
    </Tap>
  );
}

export default function Welcome() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { first, second } = pairingLayout({ width, height, insets, shape: useShape() });
  const profile = useProfile((state) => state.session);
  // The artwork and the action panel never compete for the same height. Reserve a scrollable
  // action area even in a short landscape window or when the person uses larger text.
  const hero = second ? first.height : Math.max(0, Math.min(first.height * 0.45, Math.max(116, first.height - 516)));
  const word = Math.min(WORDMARK, first.width * 0.72, hero * 0.88);
  // Only the lower 60% of the image contains the characters. Crop the empty sky, not their faces.
  const art = Math.min(first.width, 560, Math.max(0, (hero - word * 0.31 - 14) / 0.75));
  const actions = second ?? { ...first, y: first.y + hero, height: first.height - hero };
  return (
    <View style={{ flex: 1, backgroundColor: brand.peach }}>
      <View style={{ position: "absolute", left: first.x, top: first.y, width: first.width, height: hero, alignItems: "center", overflow: "hidden" }}>
        <Animated.View entering={FadeIn.duration(500)} style={{ position: "absolute", bottom: -Math.min(OVERLAP, art * 0.18) }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Image source={require("../../../assets/images/welcome.jpg")} style={{ width: art, height: art * 1.5 }} contentFit="cover" />
        </Animated.View>
        <Animated.View entering={FadeInDown.delay(150).duration(500)} style={{ marginTop: Math.min(space.xxl, hero * 0.06) }}>
          <Image source={require("../../../assets/images/wordmark.png")} style={{ width: word, height: word * (421 / 1400) }} contentFit="contain" accessibilityLabel="Botkins" />
        </Animated.View>
      </View>
      <View
        style={{ position: "absolute", left: actions.x, width: actions.width, top: actions.y, bottom: 0, backgroundColor: colors.canvas, borderTopLeftRadius: 34, borderTopRightRadius: 34, overflow: "hidden" }}
      >
        <ScrollView
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ width: "100%", maxWidth: 560, alignSelf: "center", flexGrow: 1, justifyContent: "center", paddingTop: space.xl, paddingHorizontal: actions.width < 360 ? space.md : space.xl, paddingBottom: insets.bottom + space.lg, gap: space.md }}
        >
          <T variant="title1" center accessibilityRole="header" style={{ marginBottom: space.xs }}>
            Your bots, in your pocket
          </T>
          <Choice icon={QrCode} color={brand.tide} title="Connect to my computer" subtitle="Scan the code, or type it in" href="/pair/scan" primary />
          <Choice icon={Users} color={brand.clay} title="Join a team" subtitle="With the invite code from its owner" href="/join" />
          <Choice icon={Plus} color={brand.tide} title="Set up a new Botkins" subtitle={SETUP_WELCOME_SUBTITLE} href="/setup" />
          <Choice icon={UserRound} color={brand.clay} title={profile ? "Use my Botkins profile" : "Set up a Botkins profile"} subtitle={profile ? "Choose a trusted computer or team" : "Optional · use your identity on other devices"} href="/profile" />
          <Tap accessibilityRole="link" onPress={() => router.push("/demo")} style={{ minHeight: 44, justifyContent: "center" }}>
            <T variant="headline" center color="accentText">Try a demo with a code</T>
          </Tap>
        </ScrollView>
      </View>
    </View>
  );
}

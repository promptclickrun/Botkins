// The face on a band of Home. It blinks and makes one small movement for what its bot is doing, only
// while some of it is on screen, the app is in front and nothing covers it (Face spec pages 38 and 39).
import { type RefObject, useEffect, useState } from "react";
import { View, type ViewInstance } from "react-native";
import type { Bot } from "@/link/types";
import type { AvatarState } from "@/state/hooks";
import { BotAvatar, useFaceMotion } from "@/ui";
import { faceBusy, SMILE_MS } from "../../../../desktop/src/shared/faceMoves";

/** What the face shows: a brief smile when its bot finishes while it is being watched, else its state. */
function usePose(state: AvatarState, watched: boolean): AvatarState {
  const [was, setWas] = useState(state);
  const [smiling, setSmiling] = useState(false);
  if (was !== state) {
    setWas(state);
    setSmiling(watched && faceBusy(was) && state === "idle");
  } else if (smiling && !watched) setSmiling(false);
  useEffect(() => {
    if (!smiling) return;
    const timer = setTimeout(() => setSmiling(false), SMILE_MS);
    return () => clearTimeout(timer);
  }, [smiling]);
  return smiling ? "completed" : state;
}

export function BandFace({ bot, state, size, face }: { bot: Bot; state: AvatarState; size: number; /** Also where a flight starts and ends. */ face: RefObject<ViewInstance | null> }) {
  const moves = useFaceMotion(face);
  const pose = usePose(state, moves);
  return <View ref={face} collapsable={false} style={{ width: size, height: size }}><BotAvatar bot={bot} state={pose} size={size} calm={moves} /></View>;
}

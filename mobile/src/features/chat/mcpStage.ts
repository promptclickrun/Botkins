// Which card's page is full screen, per chat on screen, and the room that chat gives it. The page
// moves there natively (react-native-teleport), so it keeps its state and is never loaded again.
import { create } from "zustand";

/** What the full screen page keeps clear of: safe areas and the keyboard, as they overlap the stage. */
export type StageRoom = { top: number; right: number; bottom: number; left: number };

export const useMcpStage = create<{ open: Record<string, string | undefined>; room: Record<string, StageRoom | undefined> }>(() => ({ open: {}, room: {} }));
export const showFull = (stage: string, card: string) => useMcpStage.setState(({ open }) => ({ open: { ...open, [stage]: card } }));
/** Leaves full screen; with a card, only if it is the one there. */
export const leaveFull = (stage: string, card?: string) => useMcpStage.setState((state) =>
  state.open[stage] && (!card || state.open[stage] === card) ? { open: { ...state.open, [stage]: undefined } } : state);

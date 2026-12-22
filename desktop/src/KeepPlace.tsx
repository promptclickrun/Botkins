// Holds the reader's place as a turn folds. A turn that closes swaps its updates for one line above
// the reply. The rows are read just before that change is drawn, and the first of them that is still
// there keeps its place on screen. A chat that follows its newest text is left to the scroll chaser.
import { Component, type RefObject } from "react";
import { captureRowAnchors, holdRowAnchor, type RowAnchor } from "./transcriptViewport";

type Props = { /** The turn drawn open. */ turn?: string; scroller: RefObject<HTMLElement | null>; released: () => boolean };
type Place = { rows: RowAnchor[]; focused: boolean };

export class KeepPlace extends Component<Props> {
  getSnapshotBeforeUpdate(before: Props): Place | null {
    const el = this.props.scroller.current;
    if (!el || !before.turn || before.turn === this.props.turn) return null;
    return {
      rows: this.props.released() ? captureRowAnchors(el) : [],
      focused: !!document.activeElement?.closest(".live-work"),
    };
  }
  componentDidUpdate(_props: Props, _state: unknown, place: Place | null) {
    const el = this.props.scroller.current;
    if (!el || !place) return;
    place.rows.some(row => holdRowAnchor(el, row));
    // The bubble is gone: its focus goes to the line that took over its log.
    if (place.focused) [...el.querySelectorAll<HTMLElement>(".work-story-line")].at(-1)?.focus({ preventScroll: true });
  }
  render() {
    return null;
  }
}

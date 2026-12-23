// One screen that can't be drawn must not take the window with it. React removes everything up to
// the nearest guard when a component throws, so without one the whole window goes blank.
import { Component, type ReactNode } from "react";

type Props = {
  children: ReactNode;
  /** What is on screen. Going somewhere else tries again by itself. */
  place?: string;
  /** Leaves the screen that failed. Left out on the outermost guard, where only a reload helps. */
  home?: () => void;
};
type Held = { failed: boolean; place?: string };

export class ScreenGuard extends Component<Props, Held> {
  state: Held = { failed: false, place: this.props.place };
  static getDerivedStateFromError(): Partial<Held> {
    return { failed: true };
  }
  static getDerivedStateFromProps(props: Props, held: Held): Held | null {
    return props.place === held.place ? null : { failed: false, place: props.place };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const { home } = this.props;
    return (
      <div className="screen-guard" role="alert">
        <strong>This screen hit a problem</strong>
        <span>Your chats are safe, and bots keep working.</span>
        <div>
          <button type="button" className="primary" onClick={() => (home ? this.setState({ failed: false }) : window.location.reload())}>{home ? "Try again" : "Reload"}</button>
          {home && <button type="button" className="secondary" onClick={home}>Go home</button>}
        </div>
      </div>
    );
  }
}

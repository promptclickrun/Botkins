import SwiftUI

/// Only the visible character ticks. WidgetKit and the sessions list use BotkinFace directly.
struct AnimatedFace: View {
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.isLuminanceReduced) private var dimmed
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let look: WatchLook
  let size: CGFloat
  var state = "idle"
  var level = 0.0
  var visible = true

  var body: some View {
    if !visible || scenePhase != .active || dimmed || reduceMotion {
      BotkinFace(look: look, size: size)
    } else {
      TimelineView(.animation(minimumInterval: state == "talking" ? 1.0 / 20 : 1.0 / 12)) { tick in
        let t = tick.date.timeIntervalSinceReferenceDate
        let breath = sin(t * 1.8)
        let thinking = state == "thinking" || state == "connecting"
        let speech = state == "talking" ? min(1, max(0, level * 2.2)) : 0
        let glance = thinking ? sin(t * 3.2) * 5 : sin(t * 0.95) * 2.2
        let blink = abs((t + 0.24 * sin(t)).remainder(dividingBy: 4.3))
        let openness = min(1.0, blink / 0.13) * (state == "listening" ? 1.07 : 1)
        let lean = thinking ? -5.0 : (state == "listening" ? 3.5 : sin(t * 1.25) * 1.4)
        BotkinFace(look: look, size: size, gaze: CGPoint(x: glance, y: thinking ? -5 : breath * 1.2),
                   openness: CGFloat(openness))
          .scaleEffect(x: 1 - 0.008 * breath - 0.02 * speech, y: 1 + 0.016 * breath + 0.05 * speech, anchor: .bottom)
          .rotationEffect(.degrees(lean + 2 * speech))
          .offset(y: -size * CGFloat(0.013 * breath + 0.028 * speech))
      }
    }
  }
}

struct WatchAction: View {
  let icon: String
  let label: String
  var fill: Color = .white.opacity(0.15)
  var ink: Color = .white
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: icon)
        .font(.system(size: 19, weight: .semibold, design: .rounded))
        .foregroundStyle(ink)
        .frame(width: 44, height: 44)
        .background(fill, in: Circle())
        .overlay(Circle().strokeBorder(.white.opacity(0.1), lineWidth: 0.7))
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

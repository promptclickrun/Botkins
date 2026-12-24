// The bot's sound as it arrives from the iPhone, for one call (the other end: WatchAudioOutbox.swift).
import Foundation

struct WatchAudioInbox {
  enum Verdict: Equatable { case play, flush, ignore }

  /// The iPhone sends again what is missing, so a gap waits for it. An older iPhone doesn't.
  let strict: Bool
  private(set) var last: UInt32 = 0

  init(strict: Bool) { self.strict = strict }

  /// Takes the next packet only, or any later flush.
  mutating func take(sequence: UInt32, isFlush: Bool) -> Verdict {
    guard sequence > last, isFlush || !strict || sequence == last &+ 1 else { return .ignore }
    last = sequence
    return isFlush ? .flush : .play
  }

  /// The answer to a packet: the last one taken, as four bytes.
  var reply: Data { Data((0..<4).map { UInt8(truncatingIfNeeded: last >> ($0 * 8)) }) }

  /// How long a call goes on while the iPhone is out of reach: longer while the bot still works.
  static func patience(waiting: Bool) -> Duration { .seconds(waiting ? 600 : 60) }
}

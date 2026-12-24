// The bot's sound on its way from the iPhone to the Watch, for one call. WatchConnectivity can refuse or
// lose a packet, so each stays here until the Watch says it has it. Packets keep their order: after a
// failure everything from the first missing one goes again, and the Watch takes only the next one.
// Bounded: past the limit new sound is refused, so an answer keeps its beginning. Plain Swift, for the tests.
import Foundation

struct WatchAudioOutbox {
  struct Packet: Equatable {
    let sequence: UInt32
    /// Empty for a flush: the Watch drops what it still has to play.
    let pcm: Data
    var isFlush: Bool { pcm.isEmpty }
  }

  /// Well under WatchConnectivity's limit of about 65 KB for one message.
  static let packetBytes = 12_288
  /// More than one on the way keeps a slow Bluetooth answer from starving the speaker.
  static let window = 3
  static let limitSeconds = 180

  let sessionId: String
  let limitBytes: Int
  private var sequence: UInt32 = 0
  /// Given a number, and not yet known to be on the Watch. The first `sent` are on their way.
  private var unacknowledged: [Packet] = []
  private var sent = 0
  /// Not yet cut into packets.
  private var waiting = Data()
  /// Bytes refused because the outbox was full.
  private(set) var refused = 0

  init(sessionId: String, rate: Int, limitSeconds: Int = Self.limitSeconds) {
    self.sessionId = sessionId
    self.limitBytes = max(1, rate) * 2 * limitSeconds
  }

  var bytes: Int { waiting.count + unacknowledged.reduce(0) { $0 + $1.pcm.count } }
  var isEmpty: Bool { waiting.isEmpty && unacknowledged.isEmpty }

  /// False when the sound was refused.
  mutating func add(_ pcm: Data) -> Bool {
    let even = pcm.count & ~1
    guard even > 0 else { return true }
    guard bytes + even <= limitBytes else {
      refused += even
      return false
    }
    waiting.append(pcm.prefix(even))
    return true
  }

  /// The next packet to send now, or nil: nothing waits, or enough is on its way.
  mutating func next() -> Packet? {
    if sent < unacknowledged.count {
      guard sent < Self.window else { return nil }
      sent += 1
      return unacknowledged[sent - 1]
    }
    guard sent < Self.window, !waiting.isEmpty else { return nil }
    let count = min(Self.packetBytes, waiting.count)
    sequence &+= 1
    let packet = Packet(sequence: sequence, pcm: Data(waiting.prefix(count)))
    waiting = Data(waiting.dropFirst(count))
    unacknowledged.append(packet)
    sent += 1
    return packet
  }

  /// The Watch has everything up to and including `last`.
  mutating func delivered(through last: UInt32) {
    while let first = unacknowledged.first, first.sequence <= last {
      unacknowledged.removeFirst()
      sent = max(0, sent - 1)
    }
  }

  /// This packet didn't arrive. True when it still matters: it and all after it go again.
  mutating func failed(_ sequence: UInt32) -> Bool {
    guard let index = unacknowledged.firstIndex(where: { $0.sequence == sequence }) else { return false }
    sent = min(sent, index)
    return true
  }

  /// The Watch is back within reach: what was on its way may be lost, and the Watch ignores what it has.
  mutating func resend() { sent = 0 }

  /// The bot was interrupted: what waited is dropped, and the Watch is told to drop what it has.
  mutating func flush() {
    waiting.removeAll()
    unacknowledged.removeAll()
    sequence &+= 1
    unacknowledged.append(Packet(sequence: sequence, pcm: Data()))
    sent = 0
  }
  /// What the Watch answered to a packet: the last one it took.
  static func lastTaken(in reply: Data) -> UInt32? {
    guard reply.count == 4 else { return nil }
    return reply.reversed().reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
  }

  /// How long a call goes on while the Watch is out of reach: longer while the bot still works or its answer waits.
  static func patience(waiting: Bool) -> Duration { .seconds(waiting ? 600 : 60) }
}

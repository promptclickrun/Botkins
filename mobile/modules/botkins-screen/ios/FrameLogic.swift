import Foundation

// The plain rules of screen capture, apart from ScreenCaptureKit and UIKit so a Mac can compile
// and test them with swiftc alone (tests/fixtures/screen-capture/main.swift): what a blank or
// protected frame is, how much a frame changed, how many stills are kept and for how long, and
// which view the person was looking at in another app before they came back.

/// A frame's brightness on a coarse grid. Read from each kept frame; it never leaves the module.
struct LumaGrid: Equatable {
  let columns: Int
  let rows: Int
  let cells: [UInt8]
}

enum FrameChange: String {
  /// The first frame of a session, or after a flush.
  case first
  /// Nothing moved.
  case same
  /// A few cells: a clock, a cursor, a badge, a progress bar.
  case minor
  /// Only the lower part changed: the keyboard or a sheet rising from the bottom.
  case lower
  /// The content is different.
  case material
}

enum FrameSource: String {
  /// Botkins itself, in front and settled.
  case app
  /// Another app, the Home Screen or anything else while Botkins is in the background (full display only).
  case external
  /// Between the two: app switching, Control Center, a banner. Never marked.
  case transition
}

enum StillKind: String {
  /// The newest frames, replaced as new ones arrive.
  case latest
  /// The views of another app seen before the person came back, offered to pick from.
  case candidate
  /// The view chosen at the person's return to Botkins.
  case marked
  /// A frame the person froze on purpose.
  case held
}

struct Still {
  let id: String
  let session: Int
  let seq: Int
  /// Monotonic milliseconds (mach time) when the frame was shown on screen.
  let capturedAt: Double
  /// The last time the screen was seen unchanged since this frame.
  var seenAt: Double
  let source: FrameSource
  let change: FrameChange
  let width: Int
  let height: Int
  let jpeg: Data
  var kind: StillKind = .latest
  var expiresAt: Double?
  var dwellMs: Double?

  func retagged(_ kind: StillKind, id: String, expiresAt: Double?) -> Still {
    var copy = Still(id: id, session: session, seq: seq, capturedAt: capturedAt, seenAt: seenAt, source: source, change: change, width: width, height: height, jpeg: jpeg)
    copy.kind = kind
    copy.expiresAt = expiresAt
    copy.dwellMs = dwellMs
    return copy
  }
}

enum FrameLogic {
  /// The longest clip SCClipBufferingOutput keeps and exports (its header: "Maximum duration is 15 seconds").
  static let replayMaxSeconds = 15.0
  /// A frame delivered later than this after it was on screen is stale and dropped.
  static let staleAfterMs = 1000.0
  /// How long a marked, held or candidate still can be used before it is dropped.
  static let stillTTLMs = 120_000.0
  /// A view of another app counts as looked at when it stayed this long without a material change.
  static let minDwellMs = 1200.0
  /// After Botkins becomes active, frames this soon are still the switch animation.
  static let settleMs = 400.0
  /// The biggest JPEG kept for one still.
  static let maxStillBytes = 450_000

  static func replaySeconds(_ requested: Double?) -> Double {
    guard let requested, requested.isFinite, requested > 0 else { return replayMaxSeconds }
    return min(replayMaxSeconds, max(1, requested))
  }

  static func framesPerSecond(_ requested: Double) -> Double {
    guard requested.isFinite, requested > 0 else { return 1 }
    return min(2, max(0.2, requested))
  }

  static func maxEdge(_ requested: Int) -> Int { min(1280, max(320, requested)) }

  /// The stream's size: the screen's pixels scaled down so the long edge is at most `maxEdge`, in even numbers.
  static func streamSize(width: Int, height: Int, maxEdge: Int) -> (width: Int, height: Int) {
    guard width > 0, height > 0 else { return (0, 0) }
    let scale = min(1, Double(maxEdge) / Double(max(width, height)))
    let even = { (value: Double) -> Int in max(2, Int((value / 2).rounded()) * 2) }
    return (even(Double(width) * scale), even(Double(height) * scale))
  }

  /// The grid to read a frame of this shape into: 18 columns and as many square-ish rows as fit.
  static func gridShape(width: Int, height: Int) -> (columns: Int, rows: Int) {
    let columns = 18
    guard width > 0, height > 0 else { return (columns, 32) }
    return (columns, min(48, max(8, Int((Double(columns) * Double(height) / Double(width)).rounded()))))
  }

  /// A frame that shows nothing: content the system blanks (protected video, a secure field's
  /// screen), a black or a uniform screen. Such a frame is dropped and older frames are not used instead.
  static func isBlank(_ grid: LumaGrid) -> Bool {
    guard !grid.cells.isEmpty else { return true }
    var sum = 0.0
    var top: UInt8 = 0
    for cell in grid.cells {
      sum += Double(cell)
      top = max(top, cell)
    }
    let mean = sum / Double(grid.cells.count)
    var spread = 0.0
    for cell in grid.cells { spread += (Double(cell) - mean) * (Double(cell) - mean) }
    let deviation = (spread / Double(grid.cells.count)).squareRoot()
    return deviation < 2.5 || (mean < 10 && top < 28)
  }

  /// How much `next` differs from `previous`. A cell changed when its brightness moved by more than 12.
  static func classify(previous: LumaGrid?, next: LumaGrid) -> FrameChange {
    guard let previous, previous.columns == next.columns, previous.rows == next.rows, previous.cells.count == next.cells.count, !next.cells.isEmpty else { return .first }
    let lowerStart = Int((Double(next.rows) * 0.55).rounded(.down))
    var changed = 0
    var upper = 0
    var lower = 0
    for index in next.cells.indices where abs(Int(next.cells[index]) - Int(previous.cells[index])) > 12 {
      changed += 1
      if index / next.columns < lowerStart { upper += 1 } else { lower += 1 }
    }
    if changed == 0 { return .same }
    let total = Double(next.cells.count)
    if Double(changed) / total <= 0.03 { return .minor }
    let upperCells = Double(lowerStart * next.columns)
    let lowerCells = total - upperCells
    if Double(upper) <= upperCells * 0.02, Double(lower) >= lowerCells * 0.2 { return .lower }
    return .material
  }

  /// A queued or rate-limited buffer must still belong to the same visible interval. Evaluate
  /// the switch animation at capture time, never at the later time an idle callback processes it.
  static func sampleSource(phase: AppPhase, phaseSince: Double, validAfter: Double, capturedAt: Double, now: Double) -> FrameSource? {
    guard capturedAt > validAfter, capturedAt <= now, now - capturedAt <= staleAfterMs else { return nil }
    let origin = source(phase: phase, phaseSince: phaseSince, now: capturedAt)
    return origin == .transition ? nil : origin
  }

  /// Where a frame came from, from what Botkins was doing when it was captured.
  static func source(phase: AppPhase, phaseSince: Double, now: Double) -> FrameSource {
    switch phase {
    case .active: return now - phaseSince >= settleMs ? .app : .transition
    case .background: return now - phaseSince >= 300 ? .external : .transition
    case .inactive, .returning: return .transition
    }
  }
}

enum AppPhase {
  case active
  case inactive
  case background
  /// Coming back from the background: the switch animation, before Botkins is active.
  case returning
}

/// Lets at most one frame through every `minIntervalMs`. Checked before any pixel is read.
struct RateGate {
  var minIntervalMs: Double
  private var last: Double?

  init(framesPerSecond: Double) { minIntervalMs = 1000 / FrameLogic.framesPerSecond(framesPerSecond) }

  mutating func admit(_ now: Double) -> Bool {
    if let last, now - last < minIntervalMs { return false }
    last = now
    return true
  }

  mutating func reset() { last = nil }
}

/// Every still the module keeps, bounded in count and bytes. Nothing here is written to disk.
final class StillStore {
  static let latestLimit = 2
  static let candidateLimit = 4
  static let byteBudget = 3_000_000

  private(set) var latest: [Still] = []
  private(set) var candidates: [Still] = []
  private(set) var marked: Still?
  private(set) var held: Still?
  /// A blank or protected frame arrived after the newest one: no frame is current until a good one comes.
  private(set) var blocked = false
  private var next = 0

  func newId() -> String {
    next += 1
    return "s" + String(next)
  }

  var bytes: Int {
    latest.reduce(0) { $0 + $1.jpeg.count } + candidates.reduce(0) { $0 + $1.jpeg.count } + (marked?.jpeg.count ?? 0) + (held?.jpeg.count ?? 0)
  }

  var count: Int { latest.count + candidates.count + (marked == nil ? 0 : 1) + (held == nil ? 0 : 1) }

  @discardableResult
  func addLatest(_ still: Still) -> Bool {
    guard still.jpeg.count <= FrameLogic.maxStillBytes else { block(); return false }
    expire(now: still.seenAt)
    blocked = false
    latest.append(still)
    if latest.count > Self.latestLimit { latest.removeFirst(latest.count - Self.latestLimit) }
    trim()
    return true
  }

  /// The screen is still showing the newest frame's content.
  func seen(at now: Double) {
    guard !blocked, !latest.isEmpty else { return }
    latest[latest.count - 1].seenAt = now
  }

  /// A blank or protected view: the newest frames go, so nothing older is passed off as current.
  func block() {
    latest.removeAll()
    blocked = true
  }

  func newest(maxAgeMs: Double, now: Double) -> Still? {
    guard !blocked, let still = latest.last, now - still.seenAt <= maxAgeMs else { return nil }
    return still
  }

  /// Freezes the newest frame on purpose, for `FrameLogic.stillTTLMs`.
  func hold(now: Double, maxAgeMs: Double) -> Still? {
    guard let still = newest(maxAgeMs: maxAgeMs, now: now) else { return nil }
    held = still.retagged(.held, id: newId(), expiresAt: now + FrameLogic.stillTTLMs)
    trim()
    return held
  }

  /// The views seen in another app, offered at the person's return; `marked` is the one picked.
  func offer(candidates views: [Still], marked pick: Still?, now: Double) {
    let expires = now + FrameLogic.stillTTLMs
    candidates = views.prefix(Self.candidateLimit).map { $0.retagged(.candidate, id: newId(), expiresAt: expires) }
    marked = pick.map { $0.retagged(.marked, id: newId(), expiresAt: expires) }
    trim()
  }

  /// Makes a candidate the marked view.
  func mark(id: String, now: Double) -> Still? {
    guard let still = candidates.first(where: { $0.id == id }), (still.expiresAt ?? .infinity) > now else { return nil }
    marked = still.retagged(.marked, id: newId(), expiresAt: still.expiresAt)
    trim()
    return marked
  }

  func find(id: String, now: Double) -> Still? {
    expire(now: now)
    if let held, held.id == id { return held }
    if let marked, marked.id == id { return marked }
    // A latest frame is readable only through newest(maxAgeMs:now:), never as an unexpired still.
    return candidates.first(where: { $0.id == id })
  }

  func release(id: String) {
    if held?.id == id { held = nil }
    if marked?.id == id { marked = nil }
    candidates.removeAll { $0.id == id }
  }

  func expire(now: Double) {
    let live = { (still: Still) in (still.expiresAt ?? .infinity) > now }
    if let held, !live(held) { self.held = nil }
    if let marked, !live(marked) { self.marked = nil }
    candidates.removeAll { !live($0) }
  }

  /// Drops every frame and still: stop, pause, lock, a lost connection, a new selection.
  func flush() {
    latest.removeAll()
    candidates.removeAll()
    marked = nil
    held = nil
    blocked = false
  }

  /// Keeps the store under its byte budget: candidates go first, then the older latest frames.
  private func trim() {
    while bytes > Self.byteBudget, !candidates.isEmpty { candidates.removeLast() }
    while bytes > Self.byteBudget, latest.count > 1 { latest.removeFirst() }
  }
}

/// Only completed exports of the current session can be handed to a local preview. In-flight
/// files always belong to the writer, even when the caller keeps the previously completed clips.
struct ReplayFilesInUse {
  private(set) var writers = Set<String>()
  private(set) var completed = Set<String>()

  mutating func begin(_ uri: String) { writers.insert(uri) }

  mutating func finish(_ uri: String) -> Bool {
    guard writers.remove(uri) != nil else { return false }
    completed.insert(uri)
    return true
  }

  mutating func discard(_ uri: String) {
    writers.remove(uri)
    completed.remove(uri)
  }

  mutating func cancelWriters() -> Set<String> {
    defer { writers.removeAll() }
    return writers
  }

  mutating func end(keepExports: Bool) -> Set<String> {
    let pending = cancelWriters()
    defer { completed.removeAll() }
    return keepExports ? pending : pending.union(completed)
  }
}

/// The distinct views of other apps, newest last: a material change starts a new one, a smaller
/// change updates the newest. Read once when the person comes back to Botkins.
final class ExternalViews {
  static let limit = 4

  struct View {
    var still: Still
    let firstAt: Double
    var endedAt: Double?
  }

  private(set) var views: [View] = []

  func observe(_ still: Still, availableBytes: Int = StillStore.byteBudget) {
    guard still.jpeg.count <= FrameLogic.maxStillBytes else { clear(); return }
    defer {
      while !views.isEmpty && views.reduce(0, { $0 + $1.still.jpeg.count }) > availableBytes { views.removeFirst() }
    }
    switch still.change {
    case .same, .minor, .lower:
      if !views.isEmpty, views[views.count - 1].endedAt == nil {
        views[views.count - 1].still = still
        return
      }
    case .first, .material:
      break
    }
    if !views.isEmpty, views[views.count - 1].endedAt == nil { views[views.count - 1].endedAt = still.capturedAt }
    views.append(View(still: still, firstAt: still.capturedAt, endedAt: nil))
    if views.count > Self.limit { views.removeFirst(views.count - Self.limit) }
  }

  /// A transition frame: whatever comes next is a new view.
  func interrupt(at time: Double) {
    if !views.isEmpty, views[views.count - 1].endedAt == nil { views[views.count - 1].endedAt = time }
  }

  /// The newest view the person stayed on for `minDwellMs` (the Home Screen or the app switcher
  /// on the way back is usually shorter), and every view to choose from instead, newest first.
  func pick(returnAt: Double, minDwellMs: Double = FrameLogic.minDwellMs) -> (marked: Still?, candidates: [Still]) {
    let dwelled = views.map { view -> Still in
      var still = view.still
      still.dwellMs = (view.endedAt ?? returnAt) - view.firstAt
      return still
    }
    let newestFirst = Array(dwelled.reversed())
    return (newestFirst.first(where: { ($0.dwellMs ?? 0) >= minDwellMs }), newestFirst)
  }

  /// A blank or protected view: the views before it are not offered in its place.
  func clear() { views.removeAll() }
}

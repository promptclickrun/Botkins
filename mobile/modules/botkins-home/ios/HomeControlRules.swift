import CoreFoundation
import Foundation

enum HomeOperation: Equatable, Sendable {
  case power(Bool)
  case brightness(Int)

  static func percent(_ number: Double) -> Int? {
    guard (0...100).contains(number) else { return nil }
    return Int(exactly: number)
  }
}

struct HomeControlInput: Sendable {
  let id: String
  let accessory: String
  let home: String?
  let room: String?
  let operation: HomeOperation

  init?(_ fields: [String: Any]) {
    func name(_ key: String) -> String? {
      guard let value = fields[key] as? String,
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return value
    }
    guard let id = name("id"), id.utf8.count <= 256, let accessory = name("accessory") else { return nil }
    let home = name("home"), room = name("room")
    guard fields["home"] == nil || home != nil, fields["room"] == nil || room != nil else { return nil }
    switch (fields["power"], fields["brightness"]) {
    case (let power as NSNumber, nil) where CFGetTypeID(power) == CFBooleanGetTypeID():
      operation = .power(power.boolValue)
    case (nil, let brightness as NSNumber) where CFGetTypeID(brightness) != CFBooleanGetTypeID():
      guard let value = HomeOperation.percent(brightness.doubleValue) else { return nil }
      operation = .brightness(value)
    default:
      return nil
    }
    self.id = id
    self.accessory = accessory
    self.home = home
    self.room = room
  }

  func matches(home: String, room: String, accessory: String) -> Bool {
    func matches(_ value: String, _ filter: String?) -> Bool {
      guard let filter else { return true }
      return value.compare(filter, options: .caseInsensitive) == .orderedSame
    }
    return matches(home, self.home) && matches(room, self.room) && matches(accessory, self.accessory)
  }

  static func only<T>(_ candidates: [T]) -> T? {
    candidates.count == 1 ? candidates.first : nil
  }
}

/// `cancel` can run on the Expo JS thread before the main queue has seen the request.
/// The lock also orders cancellation against the one call that submits a HomeKit write.
final class HomeCommandGate: @unchecked Sendable {
  struct Ticket: Equatable, Sendable {
    let id: String
    let generation = UUID()
    let expires: TimeInterval
  }

  static let lifetime: TimeInterval = 30
  private let lock = NSLock()
  private var pending: Ticket?
  private var cancelled: [String: TimeInterval] = [:]
  private var refuseUntil: TimeInterval = 0
  private var closed = false

  // Reads don't reserve the write slot, but a cancel can arrive before the main queue
  // even sees the read. Honor the same cancellation tombstones on both sides of loading.
  func permitsRead(_ id: String, now: TimeInterval) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return !closed && now >= refuseUntil && (cancelled[id] ?? 0) <= now
  }

  func begin(_ id: String, now: TimeInterval) -> Ticket? {
    lock.lock()
    defer { lock.unlock() }
    reap(now)
    guard !closed, pending == nil, now >= refuseUntil, cancelled[id] == nil else { return nil }
    let ticket = Ticket(id: id, expires: now + Self.lifetime)
    pending = ticket
    return ticket
  }

  func isLive(_ ticket: Ticket, now: TimeInterval) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return pending == ticket && now < ticket.expires
  }

  func cancel(_ id: String, now: TimeInterval) {
    guard !id.isEmpty, id.utf8.count <= 256 else { return }
    lock.lock()
    defer { lock.unlock() }
    guard !closed else { return }
    reap(now)
    if pending?.id == id { pending = nil }
    // Bound tombstones for commands cancelled before dispatch. Overflow fails closed.
    if cancelled.count >= 256 && cancelled[id] == nil { refuseUntil = now + Self.lifetime }
    else { cancelled[id] = now + Self.lifetime }
  }

  func discard(_ ticket: Ticket) {
    lock.lock()
    defer { lock.unlock() }
    if pending == ticket { pending = nil }
  }

  func invalidatePending() {
    lock.lock()
    defer { lock.unlock() }
    pending = nil
  }

  func shutdown() {
    lock.lock()
    defer { lock.unlock() }
    closed = true
    pending = nil
    cancelled.removeAll()
  }

  func submit(_ ticket: Ticket, now: TimeInterval, _ action: () -> Void) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard pending == ticket, now < ticket.expires else { return false }
    pending = nil
    if cancelled.count >= 256 { refuseUntil = now + Self.lifetime }
    else { cancelled[ticket.id] = now + 60 }
    action()
    return true
  }

  private func reap(_ now: TimeInterval) {
    if let pending, now >= pending.expires { self.pending = nil }
    cancelled = cancelled.filter { $0.value > now }
  }
}

import Foundation

// One synchronous producer, an asynchronous player and a stop request from
// any thread. Never hold the condition while calling AVFoundation: stopping
// a player can itself invoke completion handlers.
final class NeuPlaybackQueue: @unchecked Sendable {
  private let playerLock = NSLock()
  private let condition = NSCondition()
  private var stopped = false
  private var pending = 0

  private func wait(below limit: Int, seconds: TimeInterval) -> Bool {
    let deadline = Date(timeIntervalSinceNow: seconds)
    condition.lock()
    defer { condition.unlock() }
    while !stopped && pending >= limit {
      if !condition.wait(until: deadline) { return false }
    }
    return !stopped
  }

  func submit(valid: () -> Bool, schedule: (@escaping @Sendable () -> Void) -> Void) -> Bool {
    guard wait(below: 5, seconds: 2) else { return false }
    playerLock.lock()
    defer { playerLock.unlock() }
    // Stop may have won while the producer waited. Reserve capacity only
    // after all fallible preparation and this last cancellation check.
    guard valid() else { return false }
    condition.lock()
    guard !stopped else { condition.unlock(); return false }
    pending += 1
    condition.unlock()
    schedule { [self] in
      condition.lock()
      if !stopped { pending -= 1 }
      condition.broadcast()
      condition.unlock()
    }
    return true
  }

  func drain() -> Bool { wait(below: 1, seconds: 3) }

  func stop(_ flush: () -> Void) {
    playerLock.lock()
    defer { playerLock.unlock() }
    condition.lock()
    guard !stopped else { condition.unlock(); return }
    stopped = true
    // Discard outstanding buffers even if the player never calls back.
    // Any late callback belongs only to this stopped queue.
    pending = 0
    condition.broadcast()
    condition.unlock()
    flush()
  }
}

import ExpoModulesCore
import Foundation
import UIKit

/// App Intents and the app's JS run in the same process. A cold launch can claim
/// work after registering its listener. Never persist permission to start a call.
@MainActor
public enum ShortcutRequests {
  nonisolated fileprivate static let changed = Notification.Name("app.botkins.shortcuts.changed")
  private struct Request {
    let fields: [String: String]
    let completion: CheckedContinuation<String, Error>?
    var expires: ContinuousClock.Instant? = nil
    var claimed = false
  }
  private static var requests: [String: Request] = [:]
  private static let voiceLifetime = Duration.seconds(12)
  private static let backgroundObserver = NotificationCenter.default.addObserver(
    forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
  ) { _ in
    // The bridge might not have mounted yet. Do not let a quick trip back to
    // the app claim an intent left over from a previous foreground.
    MainActor.assumeIsolated { cancelVoice() }
  }

  private static func cancelVoice() {
    for (id, request) in requests where request.fields["action"] == "voice" {
      finish(id, error: "Voice chat cancelled.")
    }
  }

  /// Unlike a prompt or a workflow there is no result for Shortcuts to wait for.
  /// Never let an older or unclaimed intent start audio on a later foreground.
  public static func enqueueVoice(_ fields: [String: String]) {
    _ = backgroundObserver
    cancelVoice()
    let id = UUID().uuidString
    var parameters = fields
    parameters["id"] = id
    parameters["action"] = "voice"
    requests[id] = Request(fields: parameters, completion: nil, expires: .now + voiceLifetime)
    NotificationCenter.default.post(name: changed, object: nil)
    Task {
      try? await Task.sleep(for: voiceLifetime)
      finish(id, error: "Voice chat timed out.")
    }
  }

  public static func run(_ fields: [String: String]) async throws -> String {
    let id = UUID().uuidString
    let timeout = Task {
      try await Task.sleep(nanoseconds: 25_000_000_000)
      guard requests[id]?.claimed == true else {
        finish(id, error: "Botkins could not start this shortcut. Open Botkins and try again.")
        return
      }
      try await Task.sleep(nanoseconds: 600_000_000_000)
      finish(id, error: "The shortcut timed out. Check the chat in Botkins.")
    }
    defer { timeout.cancel() }
    return try await withTaskCancellationHandler {
      try Task.checkCancellation()
      return try await withCheckedThrowingContinuation { continuation in
        var parameters = fields
        parameters["id"] = id
        requests[id] = Request(fields: parameters, completion: continuation)
        NotificationCenter.default.post(name: changed, object: nil)
      }
    } onCancel: {
      Task { @MainActor in finish(id, error: "Shortcut cancelled.") }
    }
  }

  fileprivate static func take(foreground: Bool) -> [[String: String]] {
    // Timers can be suspended while the device is asleep.
    for (id, request) in requests where request.expires.map({ $0 <= .now }) == true {
      finish(id, error: "Voice chat timed out.")
    }
    let pending = requests.filter {
      !$0.value.claimed && (["voice", "open"].contains($0.value.fields["action"] ?? "")) == foreground
    }
    for id in pending.keys { requests[id]?.claimed = true }
    return pending.values.map(\.fields)
  }

  fileprivate static func isPending(_ id: String) -> Bool {
    guard let request = requests[id] else { return false }
    return request.expires.map { $0 > .now } ?? true
  }

  fileprivate static func finish(_ id: String, value: String = "", error: String? = nil) {
    guard let request = requests.removeValue(forKey: id) else { return }
    if let error {
      request.completion?.resume(throwing: NSError(domain: "Botkins.Shortcuts", code: 1, userInfo: [NSLocalizedDescriptionKey: error]))
    } else {
      request.completion?.resume(returning: value)
    }
    NotificationCenter.default.post(name: changed, object: nil, userInfo: ["finished": id])
  }
}

public final class BotkinsShortcutsModule: Module {
  private var observer: NSObjectProtocol?
  public func definition() -> ModuleDefinition {
    Name("BotkinsShortcuts")
    Events("changed")
    OnCreate { [weak self] in
      self?.observer = NotificationCenter.default.addObserver(forName: ShortcutRequests.changed, object: nil, queue: .main) { [weak self] note in
        self?.sendEvent("changed", ["finished": note.userInfo?["finished"] as? String ?? ""])
      }
    }
    OnDestroy {
      if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
    }
    AsyncFunction("take") { (foreground: Bool) in await ShortcutRequests.take(foreground: foreground) }
    AsyncFunction("isPending") { (id: String) in await ShortcutRequests.isPending(id) }
    AsyncFunction("finish") { (id: String, value: String, error: String?) in
      await ShortcutRequests.finish(id, value: value, error: error)
    }
  }
}

// MetricKit crash and hang reports for usage and diagnostics (src/state/telemetry.ts, docs/telemetry.md).
//
//   setEnabled(on)   subscribes to MXMetricManager (kept across launches) or stops and drops what was kept
//   drain() -> json  the reports kept since the last drain, as a JSON list, and forgets them
//
// iOS hands reports over up to a day later, without symbols, on a real device only. Only plain numbers and the
// crashing thread's frames as { b: binary UUID, o: offset, n: binary name } are kept. A termination reason, an
// exception reason or any other text MetricKit offers is never read. At most MAX_KEPT reports wait.
import ExpoModulesCore
import Foundation
#if canImport(MetricKit)
import MetricKit
#endif

private let diagnosticsEnabledKey = "botkins.diagnostics.enabled"
private let diagnosticsKeptKey = "botkins.diagnostics.kept"
private let MAX_KEPT = 20
private let MAX_FRAMES = 64

enum DiagnosticsMapping {
  /// The innermost `MAX_FRAMES` frames of the thread that crashed or hung, innermost first.
  static func frames(_ data: Data) -> [[String: Any]] {
    guard !data.isEmpty, data.count <= 4_194_304,
          let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let stacks = root["callStacks"] as? [[String: Any]] else { return [] }
    let stack = stacks.first { ($0["threadAttributed"] as? Bool) == true } ?? stacks.first
    guard var level = stack?["callStackRootFrames"] as? [[String: Any]] else { return [] }
    var path: [[String: Any]] = []
    while path.count < 4_096, let next = level.max(by: { (($0["sampleCount"] as? Int) ?? 0) < (($1["sampleCount"] as? Int) ?? 0) }) {
      path.append(next)
      level = (next["subFrames"] as? [[String: Any]]) ?? []
    }
    return path.reversed().compactMap { frame -> [String: Any]? in
      guard let uuid = frame["binaryUUID"] as? String, uuid.range(of: "^[0-9a-fA-F-]{32,36}$", options: .regularExpression) != nil,
            let offset = (frame["offsetIntoBinaryTextSegment"] as? NSNumber).flatMap({ Int(exactly: $0.int64Value) }), offset >= 0 else { return nil }
      let raw = frame["binaryName"] as? String ?? ""
      let name = raw.range(of: "^[A-Za-z0-9_.+-]{1,64}$", options: .regularExpression) != nil ? raw : "unknown"
      return ["b": uuid.lowercased(), "o": offset, "n": name]
    }.prefix(MAX_FRAMES).map { $0 }
  }

  static func keep(_ report: [String: Any]) {
    var kept = (UserDefaults.standard.array(forKey: diagnosticsKeptKey) as? [String]) ?? []
    guard let data = try? JSONSerialization.data(withJSONObject: report), let json = String(data: data, encoding: .utf8) else { return }
    kept.append(json)
    if kept.count > MAX_KEPT { kept.removeFirst(kept.count - MAX_KEPT) }
    UserDefaults.standard.set(kept, forKey: diagnosticsKeptKey)
  }
}

#if canImport(MetricKit)
final class DiagnosticsSubscriber: NSObject, MXMetricManagerSubscriber {
  static let shared = DiagnosticsSubscriber()
  private var subscribed = false
  private let lock = NSLock()

  func start() {
    lock.lock()
    defer { lock.unlock() }
    guard !subscribed else { return }
    subscribed = true
    MXMetricManager.shared.add(self)
  }

  func stop() {
    lock.lock()
    defer { lock.unlock() }
    guard subscribed else { return }
    subscribed = false
    MXMetricManager.shared.remove(self)
  }

  func didReceive(_ payloads: [MXDiagnosticPayload]) {
    guard UserDefaults.standard.bool(forKey: diagnosticsEnabledKey) else { return }
    for payload in payloads {
      let t = Int(payload.timeStampEnd.timeIntervalSince1970 * 1000)
      for crash in payload.crashDiagnostics ?? [] {
        var report: [String: Any] = ["name": "crash", "t": t, "kind": "native", "frames": DiagnosticsMapping.frames(crash.callStackTree.jsonRepresentation())]
        if let value = crash.exceptionType?.intValue, value >= 0 { report["exceptionType"] = value }
        if let value = crash.exceptionCode?.intValue, value >= 0 { report["exceptionCode"] = value }
        if let value = crash.signal?.intValue, value >= 0 { report["signal"] = value }
        DiagnosticsMapping.keep(report)
      }
      for hang in payload.hangDiagnostics ?? [] {
        let seconds = hang.hangDuration.converted(to: .seconds).value
        var report: [String: Any] = ["name": "hang", "t": t, "kind": "native", "frames": DiagnosticsMapping.frames(hang.callStackTree.jsonRepresentation())]
        if seconds.isFinite, seconds >= 0 { report["durationMs"] = min(Int((seconds * 1_000).rounded()), 86_400_000) }
        DiagnosticsMapping.keep(report)
      }
    }
  }
}
#endif

public final class BotkinsDiagnosticsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsDiagnostics")

    OnCreate {
      // Reports come at launch: subscribe before JavaScript reads the switch, when it was on.
      #if canImport(MetricKit)
      if UserDefaults.standard.bool(forKey: diagnosticsEnabledKey) { DiagnosticsSubscriber.shared.start() }
      #endif
    }

    Function("setEnabled") { (on: Bool) in
      UserDefaults.standard.set(on, forKey: diagnosticsEnabledKey)
      #if canImport(MetricKit)
      if on {
        DiagnosticsSubscriber.shared.start()
      } else {
        DiagnosticsSubscriber.shared.stop()
        UserDefaults.standard.removeObject(forKey: diagnosticsKeptKey)
      }
      #endif
    }

    Function("drain") { () -> String in
      let kept = (UserDefaults.standard.array(forKey: diagnosticsKeptKey) as? [String]) ?? []
      UserDefaults.standard.removeObject(forKey: diagnosticsKeptKey)
      return "[" + kept.joined(separator: ",") + "]"
    }
  }
}

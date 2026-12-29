import CoreFoundation
import Foundation

// Plain rules for Apple Home v2, with no HomeKit types, so tests/fixtures/HomeCatalogTest.swift can run
// them on any Mac. HomeCatalog.swift applies them to the real HomeKit objects.

/// The only writes v2 makes. Locks, security systems, doors, garage doors and anything that needs
/// authorization data are never written, directly or through a scene.
enum HomeSetAction: String, CaseIterable, Sendable {
  case power, brightness, position, speed, hue, saturation, targetTemperature
}

enum HomeValue: Equatable, Sendable {
  case bool(Bool)
  case number(Double)

  init?(_ raw: Any?) {
    guard let number = raw as? NSNumber else { return nil }
    if CFGetTypeID(number) == CFBooleanGetTypeID() { self = .bool(number.boolValue); return }
    guard number.doubleValue.isFinite else { return nil }
    self = .number(number.doubleValue)
  }
}

/// A characteristic's value format, as far as v2 handles it. Anything else is never read or written.
enum HomeFormat: Sendable { case bool, int, float, other }

struct HomeRange: Equatable, Sendable {
  let min: Double?
  let max: Double?
  let step: Double?
}

struct HomePage: Equatable, Sendable {
  let start: Int
  let end: Int
  let next: Int?
}

/// One step of a scene, as the safety check sees it.
enum HomeSceneStep: Sendable {
  case write(sensitive: Bool, authorization: Bool)
  case other
}

private func homeText(_ fields: [String: Any], _ key: String, required: Bool) -> String?? {
  guard let raw = fields[key] else { return required ? nil : .some(nil) }
  guard let value = raw as? String, HomeRules.isId(value) else { return nil }
  return .some(value)
}

private func requestId(_ fields: [String: Any]) -> String? {
  guard let id = fields["id"] as? String, !id.isEmpty, id.utf8.count <= 256 else { return nil }
  return id
}

struct HomeReadInput: Sendable {
  let id: String
  let homeId: String?
  let roomId: String?
  let accessoryId: String?
  let offset: Int
  let limit: Int
  let live: Bool

  init?(_ fields: [String: Any]) {
    func whole(_ key: String, _ fallback: Int, _ range: ClosedRange<Int>) -> Int? {
      guard let raw = fields[key] else { return fallback }
      guard case .number(let value)? = HomeValue(raw), let number = Int(exactly: value), range.contains(number) else { return nil }
      return number
    }
    guard let id = requestId(fields),
          let home = homeText(fields, "homeId", required: false),
          let room = homeText(fields, "roomId", required: false),
          let accessory = homeText(fields, "accessoryId", required: false),
          let offset = whole("offset", 0, 0...Int(Int32.max)),
          let limit = whole("limit", HomeRules.maxLimit, 1...HomeRules.maxLimit) else { return nil }
    var live = false
    if let raw = fields["live"] {
      guard case .bool(let value)? = HomeValue(raw) else { return nil }
      live = value
    }
    (self.id, homeId, roomId, accessoryId, self.offset, self.limit, self.live) = (id, home, room, accessory, offset, limit, live)
  }
}

struct HomeSceneInput: Sendable {
  let id: String
  let homeId: String
  let sceneId: String

  init?(_ fields: [String: Any]) {
    guard let id = requestId(fields),
          let home = homeText(fields, "homeId", required: true) ?? nil,
          let scene = homeText(fields, "sceneId", required: true) ?? nil else { return nil }
    (self.id, homeId, sceneId) = (id, home, scene)
  }
}

struct HomeSetInput: Sendable {
  let id: String
  let homeId: String
  let accessoryId: String
  let serviceId: String
  let characteristicId: String
  let action: HomeSetAction
  let value: HomeValue

  // Only used after HomeCatalog.verify succeeds on this exact characteristic.
  // No native names, extra fields or diagnostics cross the bridge.
  var acknowledgment: [String: Any] {
    var fields: [String: Any] = [
      "id": id, "homeId": homeId, "accessoryId": accessoryId, "serviceId": serviceId,
      "characteristicId": characteristicId, "action": action.rawValue, "verified": true
    ]
    switch value {
    case .bool(let bit): fields["value"] = bit
    case .number(let number): fields["value"] = number
    }
    return fields
  }

  init?(_ fields: [String: Any]) {
    guard let id = requestId(fields),
          let home = homeText(fields, "homeId", required: true) ?? nil,
          let accessory = homeText(fields, "accessoryId", required: true) ?? nil,
          let service = homeText(fields, "serviceId", required: true) ?? nil,
          let characteristic = homeText(fields, "characteristicId", required: true) ?? nil,
          let action = (fields["action"] as? String).flatMap(HomeSetAction.init(rawValue:)),
          let value = HomeValue(fields["value"]) else { return nil }
    switch (action, value) {
    case (.power, .bool), (.brightness, .number), (.position, .number), (.speed, .number),
         (.hue, .number), (.saturation, .number), (.targetTemperature, .number): break
    default: return nil
    }
    (self.id, homeId, accessoryId, serviceId, characteristicId, self.action, self.value) = (id, home, accessory, service, characteristic, action, value)
  }
}

enum HomeRules {
  static let maxLimit = 50
  static let readSeconds: TimeInterval = 8

  static func isId(_ value: String) -> Bool {
    guard (1...128).contains(value.utf8.count) else { return false }
    return value.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || "._:-".unicodeScalars.contains($0) }
  }

  /// Display text for a name: no control or bidi override characters, trimmed, at most 256 characters.
  static func clean(_ value: String) -> String? {
    let banned = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"))
    let kept = String(String.UnicodeScalarView(value.unicodeScalars.filter { !banned.contains($0) }))
    let trimmed = kept.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : String(trimmed.prefix(256))
  }

  /// The value to write for `action`, or nil unless it fits the action, the format and the device's own range and step.
  static func encode(_ value: HomeValue, for action: HomeSetAction, format: HomeFormat, range: HomeRange?) -> NSNumber? {
    switch (action, value) {
    case (.power, .bool(let on)):
      switch format {
      case .bool: return NSNumber(value: on)
      case .int:
        // Active: 0 inactive, 1 active.
        if let min = range?.min, min > 0 { return nil }
        if let max = range?.max, max < 1 { return nil }
        return NSNumber(value: on ? 1 : 0)
      default: return nil
      }
    case (.power, _), (_, .bool): return nil
    case (_, .number(let number)):
      guard format == .int || format == .float, number.isFinite else { return nil }
      let limit: ClosedRange<Double>? = switch action {
        case .hue: 0...360
        case .targetTemperature: nil
        default: 0...100
      }
      if let limit, !limit.contains(number) { return nil }
      if action == .targetTemperature && (range?.min == nil || range?.max == nil) { return nil }
      if (action == .brightness || action == .position) && number.rounded() != number { return nil }
      if let min = range?.min, number < min { return nil }
      if let max = range?.max, number > max { return nil }
      if let step = range?.step, step > 0 {
        let steps = (number - (range?.min ?? 0)) / step
        if abs(steps - steps.rounded()) > 1e-6 { return nil }
      }
      if format == .int {
        guard let whole = Int(exactly: number) else { return nil }
        return NSNumber(value: whole)
      }
      return NSNumber(value: number)
    }
  }

  /// HomeKit can represent a scene's On/Active target as a numeric 0/1. Convert it to
  /// the same logical operation as a direct request and apply the same range checks.
  static func sceneValue(_ raw: NSNumber, for action: HomeSetAction, format: HomeFormat, range: HomeRange?) -> NSNumber? {
    guard var value = HomeValue(raw) else { return nil }
    if action == .power, case .number(let bit) = value {
      guard bit == 0 || bit == 1 else { return nil }
      value = .bool(bit == 1)
    }
    return encode(value, for: action, format: format, range: range)
  }

  /// Whether the device's own reading matches what was written.
  static func applied(_ read: Any?, expected: NSNumber, format: HomeFormat, step: Double?) -> Bool {
    guard let read = read as? NSNumber, read.doubleValue.isFinite else { return false }
    switch format {
    case .bool: return read.boolValue == expected.boolValue
    case .int: return read.doubleValue == expected.doubleValue
    case .float: return abs(read.doubleValue - expected.doubleValue) <= Swift.max(1e-6, (step ?? 0) / 2 - 1e-9)
    case .other: return false
    }
  }

  /// A reading as a JSON scalar of the declared format, or nil.
  static func scalar(_ raw: Any?, format: HomeFormat) -> Any? {
    guard let number = raw as? NSNumber, number.doubleValue.isFinite else { return nil }
    switch format {
    case .bool: return number.boolValue
    case .int: return number.doubleValue.rounded() == number.doubleValue ? Int(exactly: number.doubleValue) : nil
    case .float: return number.doubleValue
    case .other: return nil
    }
  }

  /// A fixed word for a HomeKit error code. The error's own text never leaves the phone.
  static func error(code: Int?) -> String {
    switch code {
    case 4, 9, 54, 61: return "unreachable" // not reachable, powered off, communication failure, blocked
    case 8, 14: return "timeout" // timed out, busy
    case 47, 82: return "unavailable" // home access not authorized, device locked
    default: return "failed"
    }
  }

  static func page(total: Int, offset: Int, limit: Int) -> HomePage {
    let start = Swift.min(offset, total)
    let end = Swift.min(total, start + limit)
    return HomePage(start: start, end: end, next: end < total ? end : nil)
  }

  /// Order by home, room and accessory name, case-insensitively, then by id so duplicate names stay stable.
  static func ordered(_ a: [String], _ b: [String]) -> Bool {
    for (left, right) in zip(a, b) {
      let order = left.compare(right, options: [.caseInsensitive, .numeric])
      if order != .orderedSame { return order == .orderedAscending }
    }
    return a.lexicographicallyPrecedes(b)
  }

  /// A scene may run only when every step is a plain write to a characteristic v2 would itself allow.
  static func sceneSafe(_ steps: [HomeSceneStep]) -> Bool {
    !steps.isEmpty && steps.allSatisfy {
      if case .write(let sensitive, let authorization) = $0 { return !sensitive && !authorization }
      return false
    }
  }
}

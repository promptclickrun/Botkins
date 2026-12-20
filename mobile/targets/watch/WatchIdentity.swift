import Foundation

struct WatchLook: Codable, Equatable {
  let head: String
  let palette: String
  let eyes: String?
  let colors: [String]?
}

/// Shared only on the Watch. Never copy the transcript, account or voice session into WidgetKit.
struct WatchIdentity: Codable, Equatable {
  let name: String
  let look: WatchLook

  static let defaults = UserDefaults(suiteName: "group.app.botkins.mobile")
  static let placeholder = WatchIdentity(
    name: "Botkins", look: WatchLook(head: "brim", palette: "original", eyes: nil, colors: nil)
  )
  private static let key = "watch.primary.v1"

  static var current: WatchIdentity? {
    guard let data = defaults?.data(forKey: key) else { return nil }
    return try? JSONDecoder().decode(Self.self, from: data)
  }

  static func replace(with identity: WatchIdentity?) -> Bool {
    guard identity != current else { return false }
    defaults?.set(identity.flatMap { try? JSONEncoder().encode($0) }, forKey: key)
    return true
  }
}

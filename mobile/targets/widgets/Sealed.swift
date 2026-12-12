// What only this phone sees of a Botkin's card (docs/live-cards.md, section 5). Apple carries only
// the box. Until the first unlock or when previews are off, the card shows only the plain state.
import CryptoKit
import Foundation
import os.log
import Security

struct CardDetail: Decodable {
  let c: [Chat]

  struct Chat: Decodable {
    let id: String
    /// The chat's title.
    let t: String
    /// What it is doing now, in a few words.
    let l: String
    /// The Botkin's name, on the card for all Botkins.
    let b: String?
    /// The model's id.
    let m: String?
    /// The last three steps, when the card shows one chat.
    let s: [Step]?
    /// The latest sentence of thinking.
    let th: String?
    /// The reply's first line, once done.
    let r: String?
    /// The chat's oldest open request.
    let q: Ask?
  }

  struct Step: Decodable, Hashable {
    /// run, read, edit, search, web, helper or tool
    let k: String
    let l: String
    /// 0 running, 1 done, 2 failed
    let d: Int
    let at: Double?
  }

  struct Ask: Decodable {
    let id: String
    /// permission, question, form or secure
    let k: String
    let t: String
    let p: String?
    let ch: [String]?
    let rm: Bool?
    let free: Bool?
  }

  func chat(_ id: String) -> Chat? { c.first { $0.id == id } }
}

enum Sealed {
  private static let aad = Data("botkins-card-v1".utf8)
  private static let log = OSLog(subsystem: "app.botkins.mobile.widgets", category: "sealed")

  /// The renderer cannot write App Group diagnostics. Log counts only, never the card or its keys.
  static func open(_ sealed: String?, folder: URL?, chatIds: [String] = []) -> (detail: CardDetail, host: String?)? {
    guard let sealed else { return nil }
    guard let data = Data(base64Encoded: sealed), let box = try? ChaChaPoly.SealedBox(combined: data) else {
      os_log("Sealed.open: malformed box", log: log, type: .error)
      return nil
    }
    let keys = keys(in: folder)
    guard !keys.isEmpty else {
      os_log("Sealed.open: no key", log: log, type: .error)
      return nil
    }
    for (account, key) in keys where key.count == 32 {
      let host = hostFromAccount(account)
      guard host != nil || account == "key" else { continue }
      guard let plain = try? ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: aad) else { continue }
      guard let detail = try? JSONDecoder().decode(CardDetail.self, from: plain) else {
        os_log("Sealed.open: decode failed", log: log, type: .error)
        return nil
      }
      let matched = chatIds.filter { detail.chat($0) != nil }.count
      os_log("Sealed.open: ok, matchedChatCount=%{public}d/%{public}d", log: log, type: .debug, matched, chatIds.count)
      return (detail, host)
    }
    os_log("Sealed.open: decrypt failed", log: log, type: .error)
    return nil
  }

  /// Extracts `<serverId>` from `"key:<serverId>"` or `"key:<serverId>:<deviceId>"`.
  private static func hostFromAccount(_ account: String) -> String? {
    guard account.hasPrefix("key:") else { return nil }
    let rest = account.dropFirst(4)
    guard !rest.isEmpty else { return nil }
    if let sep = rest.firstIndex(of: ":") {
      let host = rest[..<sep]
      return host.isEmpty ? nil : String(host)
    }
    return String(rest)
  }

  /// WidgetKeys.save replaces this file on pairing changes. Do not cache keys between renders.
  private static func keys(in folder: URL?) -> [String: Data] {
    if let folder {
      let url = folder.appendingPathComponent("LiveActivity/card-keys.json")
      do { return try JSONDecoder().decode([String: Data].self, from: Data(contentsOf: url)) }
      catch CocoaError.fileReadNoSuchFile { /* An upgrade before the app's first key sync. */ }
      catch {
        os_log("Sealed.open: cannot read widget keys", log: log, type: .error)
        return [:]
      }
    }
    // Keep the old lookup for systems that permit it. Live Activity renders can get -25291 here.
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "app.botkins.push",
      kSecReturnData as String: true,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    if let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String, !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    func lookup() -> [String: Data] {
      var found: CFTypeRef?
      guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let items = found as? [[String: Any]] else { return [:] }
      var keys: [String: Data] = [:]
      for item in items {
        if let account = item[kSecAttrAccount as String] as? String, let data = item[kSecValueData as String] as? Data, data.count == 32 {
          keys[account] = data
        }
      }
      return keys
    }
    let scoped = lookup()
    if scoped.isEmpty, query.removeValue(forKey: kSecAttrAccessGroup as String) != nil { return lookup() }
    return scoped
  }
}

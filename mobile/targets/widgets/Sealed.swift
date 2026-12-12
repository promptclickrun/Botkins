// What only this phone sees of a Botkin's card (docs/live-cards.md, section 5): the chats' titles,
// steps, thinking and requests. The computer (or the app, while it runs) seals them with the push
// key of the pairing, and they are opened here, as the card is drawn, with the keys the app writes to
// the App Group (a Live Activity's process can't reach the keychain; the keychain is the fallback).
// Apple carries only the box. When it can't be opened (no key yet, or another computer's card), the
// card shows what Apple may see.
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
  private static let defaultsKey = "botkins.widget.sealedOpen.v1"
  private static let diagFileName = "widget-sealed-diag.json"
  private static let keysFileName = "card-keys.json"
  private static let fallbackAppGroup = "group.app.botkins.mobile"
  private static let diagnosticLock = NSLock()
  private static var lastDiagnostic: Data?

  private struct LoadedKey {
    let account: String
    let host: String?
    let key: Data
    let fingerprint: String
  }

  private struct LoadedKeys {
    let keys: [LoadedKey]
    let rawCount: Int
    let status: OSStatus
    let unscopedStatus: OSStatus?
    let unscopedCount: Int?
    let usedFallback: Bool
    let group: String
  }

  /// The detail, and the id of the computer whose key opened it.
  static func open(_ sealed: String?, card: String? = nil, chatIds: [String] = []) -> (detail: CardDetail, host: String?)? {
    let loaded = keys()
    guard let sealed else {
      recordDiagnostic(outcome: "no sealed", detail: "state.sealed is nil", loaded: loaded, sealedLength: 0, matched: nil, card: card, chatIds: chatIds, decoded: nil)
      return nil
    }
    guard let data = Data(base64Encoded: sealed), data.count > 28, let box = try? ChaChaPoly.SealedBox(combined: data) else {
      os_log("Sealed.open: decrypt failed (malformed box, chars=%{public}d)", log: log, type: .debug, sealed.count)
      recordDiagnostic(outcome: "decrypt failed", detail: "malformed box", loaded: loaded, sealedLength: sealed.count, matched: nil, card: card, chatIds: chatIds, decoded: nil)
      return nil
    }
    guard !loaded.keys.isEmpty else {
      os_log("Sealed.open: no key (status=%{public}d)", log: log, type: .debug, Int32(loaded.status))
      recordDiagnostic(outcome: "no key", detail: nil, loaded: loaded, sealedLength: sealed.count, matched: nil, card: card, chatIds: chatIds, decoded: nil)
      return nil
    }
    for entry in loaded.keys {
      guard let plain = try? ChaChaPoly.open(box, using: SymmetricKey(data: entry.key), authenticating: aad) else { continue }
      guard let detail = try? JSONDecoder().decode(CardDetail.self, from: plain) else {
        os_log("Sealed.open: decode failed (bytes=%{public}d)", log: log, type: .debug, plain.count)
        recordDiagnostic(outcome: "decode failed", detail: "bytes=\(plain.count)", loaded: loaded, sealedLength: sealed.count, matched: entry, card: card, chatIds: chatIds, decoded: nil)
        return nil
      }
      recordDiagnostic(outcome: "ok", detail: nil, loaded: loaded, sealedLength: sealed.count, matched: entry, card: card, chatIds: chatIds, decoded: detail)
      return (detail, entry.host)
    }
    os_log("Sealed.open: decrypt failed (keys=%{public}d)", log: log, type: .debug, loaded.keys.count)
    recordDiagnostic(outcome: "decrypt failed", detail: "no matching key", loaded: loaded, sealedLength: sealed.count, matched: nil, card: card, chatIds: chatIds, decoded: nil)
    return nil
  }

  /// First 4 bytes of SHA-256 of `data` as 8 lowercase hex characters (never the raw key).
  private static func fingerprint(_ data: Data) -> String {
    SHA256.hash(data: data).prefix(4).map { String(format: "%02x", $0) }.joined()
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

  private static func parseKeyItems(_ found: CFTypeRef?) -> (keys: [LoadedKey], rawCount: Int) {
    guard let items = found as? [[String: Any]] else { return ([], 0) }
    var loaded: [LoadedKey] = []
    for item in items {
      guard let key = item[kSecValueData as String] as? Data, key.count == 32, let account = item[kSecAttrAccount as String] as? String else { continue }
      if let host = hostFromAccount(account) {
        loaded.append(LoadedKey(account: account, host: host, key: key, fingerprint: fingerprint(key)))
      } else if account == "key" {
        loaded.append(LoadedKey(account: account, host: nil, key: key, fingerprint: fingerprint(key)))
      }
    }
    return (loaded, items.count)
  }

  /// The keys the app writes to the App Group (`card-keys.json`, BotkinsActivityModule.writeWidgetKeys).
  /// A Live Activity is drawn in a process that can't reach securityd (the keychain answers -25291 on a
  /// phone), so this copy is the one a card is opened with; the keychain is only tried without it.
  private static func fileKeys() -> [LoadedKey] {
    let appGroup = (Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackAppGroup
    guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup),
          let data = try? Data(contentsOf: folder.appendingPathComponent(keysFileName)),
          let file = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let rows = file["keys"] as? [[String: Any]] else { return [] }
    return rows.compactMap { row in
      guard let host = row["host"] as? String, !host.isEmpty,
            let base64 = row["key"] as? String, let key = Data(base64Encoded: base64), key.count == 32 else { return nil }
      return LoadedKey(account: "file:" + host, host: host, key: key, fingerprint: fingerprint(key))
    }
  }

  private static func keys() -> LoadedKeys {
    let group = (Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String) ?? ""
    let fromFile = fileKeys()
    if !fromFile.isEmpty {
      return LoadedKeys(keys: fromFile, rawCount: fromFile.count, status: errSecSuccess, unscopedStatus: nil, unscopedCount: nil, usedFallback: false, group: "file")
    }
    return keychainKeys(group: group)
  }

  /// Every push key the app keeps: `"key:<serverId>"`, `"key:<serverId>:<deviceId>"`, or legacy `"key"`.
  /// Queries `BotkinsKeychainGroup` first and falls back to an unscoped lookup across the extension's
  /// entitled keychain groups if the scoped lookup yields no keys.
  private static func keychainKeys(group: String) -> LoadedKeys {
    let base: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "app.botkins.push",
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var query = base
    if !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    let scoped: (keys: [LoadedKey], rawCount: Int) = status == errSecSuccess ? parseKeyItems(found) : (keys: [], rawCount: 0)
    if !scoped.keys.isEmpty || group.isEmpty {
      return LoadedKeys(keys: scoped.keys, rawCount: scoped.rawCount, status: status, unscopedStatus: nil, unscopedCount: nil, usedFallback: false, group: group)
    }
    var unscopedFound: CFTypeRef?
    let unscopedStatus = SecItemCopyMatching(base as CFDictionary, &unscopedFound)
    let unscoped: (keys: [LoadedKey], rawCount: Int) = unscopedStatus == errSecSuccess ? parseKeyItems(unscopedFound) : (keys: [], rawCount: 0)
    if !unscoped.keys.isEmpty {
      return LoadedKeys(keys: unscoped.keys, rawCount: unscoped.rawCount, status: status, unscopedStatus: unscopedStatus, unscopedCount: unscoped.keys.count, usedFallback: true, group: group)
    }
    return LoadedKeys(keys: [], rawCount: scoped.rawCount, status: status, unscopedStatus: unscopedStatus, unscopedCount: unscoped.keys.count, usedFallback: false, group: group)
  }

  /// Writes the last Sealed.open outcome (never keys or plaintext) to the App Group container file
  /// (`widget-sealed-diag.json`) and mirrors it to App Group UserDefaults for Diagnostics.
  private static func recordDiagnostic(
    outcome: String,
    detail: String?,
    loaded: LoadedKeys,
    sealedLength: Int,
    matched: LoadedKey?,
    card: String?,
    chatIds: [String],
    decoded: CardDetail?
  ) {
    let appGroup = (Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackAppGroup
    var payload: [String: Any] = [
      "outcome": outcome,
      "keyCount": loaded.keys.count,
      "rawItemCount": loaded.rawCount,
      "status": Int(loaded.status),
      "usedFallback": loaded.usedFallback,
      "keychainGroup": loaded.group,
      "accounts": loaded.keys.map { entry -> [String: Any] in
        var row: [String: Any] = ["account": entry.account, "fingerprint": entry.fingerprint]
        if let host = entry.host { row["host"] = host }
        return row
      },
      "sealedLength": sealedLength,
      "chatCount": chatIds.count,
      "at": Int64(Date().timeIntervalSince1970 * 1000),
    ]
    if let unscopedStatus = loaded.unscopedStatus { payload["unscopedStatus"] = Int(unscopedStatus) }
    if let unscopedCount = loaded.unscopedCount { payload["unscopedCount"] = unscopedCount }
    if let card, !card.isEmpty { payload["card"] = card }
    if let decoded {
      payload["decodedChatCount"] = decoded.c.count
      payload["matchedChatCount"] = chatIds.filter { decoded.chat($0) != nil }.count
    }
    if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String, !version.isEmpty {
      payload["bundleVersion"] = version
    }
    if let detail, !detail.isEmpty { payload["detail"] = detail }
    if let matched {
      payload["matchedAccount"] = matched.account
      payload["matchedFingerprint"] = matched.fingerprint
    }
    // Every render of every Live Activity family opens the card, so an unchanged outcome is not written
    // again: writing each time passed iOS's daily disk-write limit for the extension (over 1 GB in 5.5 h).
    var summary = payload
    summary.removeValue(forKey: "at")
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let key = try? JSONSerialization.data(withJSONObject: summary, options: .sortedKeys) else { return }
    diagnosticLock.lock()
    let unchanged = lastDiagnostic == key
    lastDiagnostic = key
    diagnosticLock.unlock()
    if unchanged { return }
    if let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      let url = folder.appendingPathComponent(diagFileName)
      try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    if let defaults = UserDefaults(suiteName: appGroup), let json = String(data: data, encoding: .utf8) {
      defaults.set(json, forKey: defaultsKey)
      defaults.synchronize()
    }
  }
}

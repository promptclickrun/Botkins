// Live Activities, the key sealed notifications are opened with, answers given away from the app,
// and what the widgets show.
//
//   enabled()                          Live Activities are allowed for this app
//   start(about, state) -> id          starts a chat's card (the app must be in front)
//   update(chatId, state), end(chatId, state?, lingerSeconds), running() -> [key]
//   startCard(about, state, detail, host, relevance) -> id     a Botkin's card ("activity-bots-v1")
//   startAllCard(state, detail, host, relevance) -> id         the card for all Botkins ("activity-all-v1")
//   updateCard(key, state, detail, host, relevance), endCard(key, lingerSeconds)
//   tokens() -> [{ chatId: key, token }]   the address of every activity that has one now
//   dismissEnded()                     takes away ended activities that still show on the Lock Screen
//   setPushKey(base64 | null)          keeps the key where the notification extension can read it
//   setPushKeys([{ host, key }])       keeps one key for each paired computer, in place of all kept before
//   takeAnswers() -> [answer], answered(id, ok)   answers given on a card, the island or a notification
//   setWidgetData(json), setWidgetDataFor(json, [kind]), getWidgetData() -> json?, installedWidgets() -> [kind]
//   events: token { chatId, token }    Apple's address for one activity's updates (chatId is the card's key)
//           startToken { token }       the address that can start an activity from afar (iOS 17.2)
//           ended { chatId }
//           answer { ...answer }       an answer was given while the app runs
//
// The views are in targets/widgets. Both sides share BotkinActivityAttributes. A card's key is the
// chat's id, "bot:" and the Botkin's id for a Botkin's card, or "all" for the card for all Botkins.
import ActivityKit
import CryptoKit
import ExpoModulesCore
import Security
import WidgetKit

struct AboutRecord: Record {
  @Field var chatId: String = ""
  @Field var botId: String = ""
  @Field var botName: String = ""
  @Field var head: String = ""
  @Field var palette: String = "original"
  @Field var eyes: String = "oval"
  @Field var colors: [String] = []
}

struct StateRecord: Record {
  @Field var phase: String = "thinking"
  @Field var label: String = ""
  @Field var steps: Int = 0
  @Field var startedAt: Double = 0
  @Field var finishedAt: Double = 0

  var value: BotkinActivityAttributes.ContentState {
    BotkinActivityAttributes.ContentState(phase: phase, label: label, steps: steps, startedAt: startedAt > 0 ? startedAt : Date().timeIntervalSince1970, finishedAt: finishedAt > 0 ? finishedAt : nil)
  }
}

private let staleAfter: TimeInterval = 15 * 60
private let keyService = "app.botkins.push"
private let keyAccount = "key"
private let shareKeyService = "app.botkins.share"
private let shareAccountPrefix = "pairing:"
private let widgetSealedDefaultsKey = "botkins.widget.sealedOpen.v1"
private let widgetSealedDiagFileName = "widget-sealed-diag.json"
/// The push keys as the widget extension reads them (Sealed.swift): it can't reach the keychain.
private let widgetKeysFileName = "card-keys.json"
private let fallbackAppGroup = "group.app.botkins.mobile"
/// What a card's sealed part is authenticated as (link-host/cards.mjs, CARD_AAD).
private let cardAAD = Data("botkins-card-v1".utf8)

/// Minimal CardDetail shape used by diagnostics to verify live activity sealed blobs without exposing plaintext.
private struct CardDetailProbe: Decodable {
  let c: [Chat]
  struct Chat: Decodable {
    let id: String
    let t: String
    let l: String
  }
}

private func activityStateLabel(_ state: ActivityState) -> String {
  switch state {
  case .active: return "active"
  case .stale: return "stale"
  case .ended: return "ended"
  case .dismissed: return "dismissed"
  default: return "unknown"
  }
}

private func keyFingerprint(_ data: Data) -> String {
  SHA256.hash(data: data).prefix(4).map { String(format: "%02x", $0) }.joined()
}

private func hostFromPushAccount(_ account: String) -> String? {
  guard account.hasPrefix(keyAccount + ":") else { return nil }
  let rest = account.dropFirst(keyAccount.count + 1)
  guard !rest.isEmpty else { return nil }
  if let sep = rest.firstIndex(of: ":") {
    let host = rest[..<sep]
    return host.isEmpty ? nil : String(host)
  }
  return String(rest)
}

private func accessibleLabel(_ raw: Any?) -> String {
  guard let value = raw as? String else { return "" }
  switch value {
  case String(kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly): return "afterFirstUnlockThisDeviceOnly"
  case String(kSecAttrAccessibleAfterFirstUnlock): return "afterFirstUnlock"
  case String(kSecAttrAccessibleWhenUnlockedThisDeviceOnly): return "whenUnlockedThisDeviceOnly"
  case String(kSecAttrAccessibleWhenUnlocked): return "whenUnlocked"
  case String(kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly): return "whenPasscodeSetThisDeviceOnly"
  default: return value
  }
}

private func hex(_ data: Data) -> String {
  data.map { String(format: "%02x", $0) }.joined()
}

private func live(_ activity: Activity<BotkinActivityAttributes>) -> Bool {
  activity.activityState == .active || activity.activityState == .stale
}

public final class BotkinsActivityModule: Module {
  private let lock = NSLock()
  private let keychainLock = NSLock()
  private var followed = Set<String>()
  private var tasks: [Task<Void, Never>] = []
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("BotkinsActivity")

    Events("token", "startToken", "ended", "answer")

    OnCreate {
      // An answer given while the app runs (an App Intent, a notification's action) goes to JavaScript at once.
      self.observer = NotificationCenter.default.addObserver(forName: AnswerQueue.queued, object: nil, queue: nil) { [weak self] note in
        guard let item = note.userInfo as? [String: Any] else { return }
        self?.sendEvent("answer", item)
        if let card = item["card"] as? String, let words = item["words"] as? String { Task { await markSent(card, words) } }
      }
      // Answers given before the app was running (it was launched to send them) show on their cards too.
      let waiting = AnswerQueue.pending().compactMap { item -> (String, String)? in
        guard let card = item["card"] as? String, let words = item["words"] as? String else { return nil }
        return (card, words)
      }
      if !waiting.isEmpty { Task { for (card, words) in waiting { await markSent(card, words) } } }
    }

    Function("enabled") { () -> Bool in
      ActivityAuthorizationInfo().areActivitiesEnabled
    }

    // ── A chat's card ──────────────────────────────────────────────────────────────────────────

    AsyncFunction("start") { (about: AboutRecord, state: StateRecord) -> String in
      guard ActivityAuthorizationInfo().areActivitiesEnabled else {
        throw Exception(name: "E_ACTIVITIES_OFF", description: "Live Activities are off for Botkins in Settings.")
      }
      // One activity for a chat.
      for old in Activity<BotkinActivityAttributes>.activities where old.attributes.key == about.chatId {
        await old.end(nil, dismissalPolicy: .immediate)
      }
      let attributes = BotkinActivityAttributes(chatId: about.chatId, botId: about.botId, botName: about.botName, head: about.head, palette: about.palette, eyes: about.eyes, colors: about.colors)
      let content = ActivityContent(state: state.value, staleDate: Date().addingTimeInterval(staleAfter))
      let activity = try Activity.request(attributes: attributes, content: content, pushType: .token)
      self.follow(activity)
      return activity.id
    }

    AsyncFunction("update") { (chatId: String, state: StateRecord) in
      let content = ActivityContent(state: state.value, staleDate: Date().addingTimeInterval(staleAfter))
      for activity in Activity<BotkinActivityAttributes>.activities where activity.attributes.key == chatId {
        await activity.update(content)
      }
    }

    AsyncFunction("end") { (chatId: String, state: StateRecord?, lingerSeconds: Double) in
      let content = state.map { ActivityContent(state: $0.value, staleDate: nil) }
      for activity in Activity<BotkinActivityAttributes>.activities where activity.attributes.key == chatId {
        await activity.end(content, dismissalPolicy: lingerSeconds > 0 ? .after(Date().addingTimeInterval(lingerSeconds)) : .immediate)
      }
    }

    // ── A Botkin's card ("activity-bots-v1") ───────────────────────────────────────────────────

    AsyncFunction("startCard") { (about: AboutRecord, state: String, detail: String?, host: String?, relevance: Double) -> String in
      guard ActivityAuthorizationInfo().areActivitiesEnabled else {
        throw Exception(name: "E_ACTIVITIES_OFF", description: "Live Activities are off for Botkins in Settings.")
      }
      let key = "bot:" + about.botId
      // One card for a Botkin.
      for old in Activity<BotkinActivityAttributes>.activities where old.attributes.key == key {
        await old.end(nil, dismissalPolicy: .immediate)
      }
      let attributes = BotkinActivityAttributes(chatId: "", botId: about.botId, botName: about.botName, head: about.head, palette: about.palette, eyes: about.eyes, colors: about.colors, card: "bot")
      let content = ActivityContent(state: try cardState(state, detail: detail, host: host), staleDate: Date().addingTimeInterval(staleAfter), relevanceScore: relevance)
      let activity = try Activity.request(attributes: attributes, content: content, pushType: .token)
      self.follow(activity)
      return activity.id
    }

    AsyncFunction("startAllCard") { (state: String, detail: String?, host: String?, relevance: Double) -> String in
      guard ActivityAuthorizationInfo().areActivitiesEnabled else {
        throw Exception(name: "E_ACTIVITIES_OFF", description: "Live Activities are off for Botkins in Settings.")
      }
      // One card for all Botkins: it takes the place of any other card of ours.
      for old in Activity<BotkinActivityAttributes>.activities {
        await old.end(nil, dismissalPolicy: .immediate)
      }
      let attributes = BotkinActivityAttributes(chatId: "", botId: "", botName: "Botkins", head: "", palette: "", eyes: "", colors: [], card: "all")
      let content = ActivityContent(state: try cardState(state, detail: detail, host: host), staleDate: Date().addingTimeInterval(staleAfter), relevanceScore: relevance)
      let activity = try Activity.request(attributes: attributes, content: content, pushType: .token)
      self.follow(activity)
      return activity.id
    }

    AsyncFunction("updateCard") { (key: String, state: String, detail: String?, host: String?, relevance: Double) in
      let next = try cardState(state, detail: detail, host: host)
      for activity in Activity<BotkinActivityAttributes>.activities where activity.attributes.key == key && live(activity) {
        // A card that says done stays a while without being shown as out of date.
        let over = (next.chats ?? []).allSatisfy { $0.phase == "done" || $0.phase == "failed" }
        await activity.update(ActivityContent(state: next, staleDate: Date().addingTimeInterval(over ? 31 * 60 : staleAfter), relevanceScore: relevance))
      }
    }

    AsyncFunction("endCard") { (key: String, lingerSeconds: Double) in
      for activity in Activity<BotkinActivityAttributes>.activities where activity.attributes.key == key {
        await activity.end(nil, dismissalPolicy: lingerSeconds > 0 ? .after(Date().addingTimeInterval(lingerSeconds)) : .immediate)
      }
    }

    AsyncFunction("running") { () -> [String] in
      Activity<BotkinActivityAttributes>.activities.filter(live).map { $0.attributes.key }
    }

    // iOS ends an activity by itself after some hours but leaves it on the Lock Screen for hours more,
    // where nothing can change it. Asked for when the app starts and comes to the front.
    AsyncFunction("dismissEnded") { () in
      for activity in Activity<BotkinActivityAttributes>.activities where activity.activityState == .ended {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }

    // Asked for when the app starts and when the computer is reached again: an address that came
    // while nothing was listening, or could not be passed on then, is not lost.
    AsyncFunction("tokens") { () -> [[String: String]] in
      Activity<BotkinActivityAttributes>.activities
        .filter(live)
        .compactMap { activity in
          guard let token = activity.pushToken else { return nil }
          return ["chatId": activity.attributes.key, "token": hex(token)]
        }
    }

    AsyncFunction("setPushKey") { (base64: String?) in
      try self.savePushKey(base64)
    }

    AsyncFunction("setPushKeys") { (keys: [[String: String]]) in
      try self.savePushKeys(keys)
    }

    AsyncFunction("hasPushKey") { (host: String?) -> Bool in
      pushKey(host) != nil
    }

    AsyncFunction("diagnosePushKeys") { (probeSealed: String?, probeAad: String?, hostFingerprint: String?) -> [String: Any] in
      self.diagnosePushKeys(probeSealed: probeSealed, probeAad: probeAad, hostFingerprint: hostFingerprint)
    }

    // ── Answers given away from the app ────────────────────────────────────────────────────────

    AsyncFunction("takeAnswers") { () -> [[String: Any]] in
      AnswerQueue.pending()
    }

    AsyncFunction("answered") { (id: String, ok: Bool) in
      let item = AnswerQueue.finish(id)
      // Refused or not sent: the card gets its buttons back.
      if !ok, let card = item?["card"] as? String { await markSent(card, nil) }
      NotificationCenter.default.post(name: AnswerQueue.done, object: nil, userInfo: ["id": id, "ok": ok])
    }

    // ── Widgets ────────────────────────────────────────────────────────────────────────────────

    AsyncFunction("setWidgetData") { (json: String) in
      guard let url = widgetFile() else { return }
      try Data(json.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      WidgetCenter.shared.reloadAllTimelines()
    }

    // Saves the snapshot like setWidgetData, and asks iOS to draw again only the widget kinds named
    // (none: just the file, for the Share sheet and Live Activities that read it).
    AsyncFunction("setWidgetDataFor") { (json: String, kinds: [String]) in
      guard let url = widgetFile() else { return }
      try Data(json.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      for kind in Set(kinds) { WidgetCenter.shared.reloadTimelines(ofKind: kind) }
    }

    AsyncFunction("syncWidgetFaces") {
      syncDownloadedFaces()
    }

    AsyncFunction("getWidgetData") { () -> String? in
      guard let url = widgetFile(), let data = try? Data(contentsOf: url) else { return nil }
      return String(data: data, encoding: .utf8)
    }

    AsyncFunction("installedWidgets") { (promise: Promise) in
      WidgetCenter.shared.getCurrentConfigurations { result in
        promise.resolve(Array(Set((try? result.get())?.map { $0.kind } ?? [])))
      }
    }

    // ── Share Extension handoff ───────────────────────────────────────────────────────────────

    AsyncFunction("readShare") { (id: String) -> String? in
      guard let dir = shareDir(id),
            let data = try? Data(contentsOf: dir.appendingPathComponent("payload.json")),
            var obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
      if let list = obj["attachments"] as? [[String: Any]] {
        obj["attachments"] = list.map { entry -> [String: Any] in
          var next = entry
          if let rel = entry["relativePath"] as? String {
            next["uri"] = dir.appendingPathComponent(rel).absoluteString
          }
          return next
        }
      }
      guard let out = try? JSONSerialization.data(withJSONObject: obj) else { return nil }
      return String(data: out, encoding: .utf8)
    }

    AsyncFunction("clearShare") { (id: String) in
      guard let dir = shareDir(id) else { return }
      try? FileManager.default.removeItem(at: dir)
    }

    AsyncFunction("setSharePairings") { (json: String) in
      try self.saveSharePairings(json)
    }

    // Tokens are followed only while JavaScript is listening.
    OnStartObserving {
      self.observe()
    }
    OnDestroy {
      self.lock.lock()
      let all = self.tasks
      self.tasks.removeAll()
      self.followed.removeAll()
      self.lock.unlock()
      for task in all { task.cancel() }
      if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
    }
  }

  /// Follows every activity of ours, also the ones a push started while the app was closed.
  private func observe() {
    lock.lock()
    let first = tasks.isEmpty
    lock.unlock()
    guard first else { return }
    var started: [Task<Void, Never>] = []
    started.append(Task { [weak self] in
      for await activity in Activity<BotkinActivityAttributes>.activityUpdates {
        // One activity for a chat or a Botkin: a new one (a push started it) takes the place of an earlier one.
        for old in Activity<BotkinActivityAttributes>.activities where old.id != activity.id && old.attributes.key == activity.attributes.key {
          await old.end(nil, dismissalPolicy: .immediate)
        }
        self?.follow(activity)
      }
    })
    if #available(iOS 17.2, *) {
      started.append(Task { [weak self] in
        for await token in Activity<BotkinActivityAttributes>.pushToStartTokenUpdates {
          self?.sendEvent("startToken", ["token": hex(token)])
        }
      })
    }
    lock.lock()
    tasks.append(contentsOf: started)
    lock.unlock()
    for activity in Activity<BotkinActivityAttributes>.activities { follow(activity) }
  }

  private func follow(_ activity: Activity<BotkinActivityAttributes>) {
    lock.lock()
    let fresh = followed.insert(activity.id).inserted
    lock.unlock()
    guard fresh else { return }
    let key = activity.attributes.key
    // An activity a push started while the app was closed has its address already, and
    // `pushTokenUpdates` tells only of changes: the address it has now is passed on first.
    if let token = activity.pushToken {
      sendEvent("token", ["chatId": key, "token": hex(token)])
    }
    let tokens = Task { [weak self] in
      for await token in activity.pushTokenUpdates {
        self?.sendEvent("token", ["chatId": key, "token": hex(token)])
      }
    }
    let states = Task { [weak self] in
      for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
        self?.sendEvent("ended", ["chatId": key])
        break
      }
    }
    lock.lock()
    tasks.append(tokens)
    tasks.append(states)
    lock.unlock()
  }

  /// One key for each paired computer, each in an entry named "key:<the computer's id>".
  /// Upserts current keys before pruning removed hosts (and the legacy single "key" entry) so a
  /// transient keychain error or concurrent read by the widget extension never leaves the group
  /// empty. An empty list removes them all.
  private func savePushKeys(_ keys: [[String: String]]) throws {
    keychainLock.lock()
    defer { keychainLock.unlock() }
    // First, because a keychain error below throws: the Live Activity reads only this copy.
    writeWidgetKeys(keys, clear: keys.isEmpty)
    var base: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keyService,
    ]
    if let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String, !group.isEmpty {
      base[kSecAttrAccessGroup as String] = group
    }
    var keepAccounts = Set<String>()
    for entry in keys {
      guard let host = entry["host"], !host.isEmpty, let base64 = entry["key"], let key = Data(base64Encoded: base64), key.count == 32 else { continue }
      let account = keyAccount + ":" + host
      var query = base
      query[kSecAttrAccount as String] = account
      // A notification or Live Activity can open while the phone is locked.
      let update: [String: Any] = [
        kSecValueData as String: key,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
      if updateStatus == errSecItemNotFound {
        var addItem = query
        addItem[kSecValueData as String] = key
        addItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addItem as CFDictionary, nil)
        if addStatus != errSecSuccess {
          throw Exception(name: "E_KEYCHAIN", description: "A notification key could not be saved (\(addStatus)).")
        }
      } else if updateStatus != errSecSuccess {
        // Recover from legacy items whose attributes block in-place update by replacing just this account.
        SecItemDelete(query as CFDictionary)
        var addItem = query
        addItem[kSecValueData as String] = key
        addItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addItem as CFDictionary, nil)
        if addStatus != errSecSuccess {
          throw Exception(name: "E_KEYCHAIN", description: "A notification key could not be updated (\(updateStatus), re-add \(addStatus)).")
        }
      }
      keepAccounts.insert(account)
    }
    // Prune stale accounts only after all current keys are persisted (or when clearing all keys).
    guard keys.isEmpty || !keepAccounts.isEmpty else { return }
    var listQuery = base
    listQuery[kSecReturnAttributes as String] = true
    listQuery[kSecMatchLimit as String] = kSecMatchLimitAll
    var found: CFTypeRef?
    let listStatus = SecItemCopyMatching(listQuery as CFDictionary, &found)
    if listStatus == errSecSuccess, let rows = found as? [[String: Any]] {
      for row in rows {
        guard let account = row[kSecAttrAccount as String] as? String, !keepAccounts.contains(account) else { continue }
        var deleteQuery = base
        deleteQuery[kSecAttrAccount as String] = account
        SecItemDelete(deleteQuery as CFDictionary)
      }
    }
  }

  /// A Live Activity is drawn in a process that can't reach the keychain (SecItemCopyMatching answers
  /// -25291, errSecNotAvailable, on a phone) but can read the App Group, so the keys the widget opens a
  /// card's sealed part with are also written there (`card-keys.json`, readable once the phone was
  /// unlocked after a restart, as the keychain items are). The notification extension keeps the keychain.
  private func writeWidgetKeys(_ keys: [[String: String]], clear: Bool) {
    let appGroup = (Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackAppGroup
    guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return }
    let url = folder.appendingPathComponent(widgetKeysFileName)
    let rows: [[String: String]] = keys.compactMap { entry in
      guard let host = entry["host"], !host.isEmpty, let base64 = entry["key"], let key = Data(base64Encoded: base64), key.count == 32 else { return nil }
      return ["host": host, "key": base64]
    }
    if rows.isEmpty {
      if clear { try? FileManager.default.removeItem(at: url) }
      return
    }
    guard let data = try? JSONSerialization.data(withJSONObject: ["v": 1, "keys": rows]) else { return }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  /// How many keys the widget can read from `card-keys.json` (never the keys).
  private func widgetKeyCount(_ folder: URL?) -> Int {
    guard let folder,
          let data = try? Data(contentsOf: folder.appendingPathComponent(widgetKeysFileName)),
          let file = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let rows = file["keys"] as? [[String: Any]] else { return 0 }
    return rows.count
  }

  /// Runs the same keychain query as Sealed.swift, optionally tries opening a host probe blob with
  /// every stored key, and reads the widget extension's last Sealed.open outcome from App Group UserDefaults.
  /// Never returns raw key bytes.
  private func diagnosePushKeys(probeSealed: String?, probeAad: String?, hostFingerprint: String?) -> [String: Any] {
    keychainLock.lock()
    defer { keychainLock.unlock() }
    let group = (Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String) ?? ""
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keyService,
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    if !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    let rawItems = (status == errSecSuccess ? found as? [[String: Any]] : nil) ?? []

    let aadString = (probeAad?.isEmpty == false) ? probeAad! : "botkins-card-v1"
    let aadData = Data(aadString.utf8)
    let normalizedHostFp = hostFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var probeBox: ChaChaPoly.SealedBox?
    var probeMalformed = false
    if let probeSealed, !probeSealed.isEmpty {
      if let data = Data(base64Encoded: probeSealed), data.count > 28, let box = try? ChaChaPoly.SealedBox(combined: data) {
        probeBox = box
      } else {
        probeMalformed = true
      }
    }

    var accounts: [[String: Any]] = []
    var validKeys: [(account: String, host: String?, key: Data, fingerprint: String)] = []
    var validKeyCount = 0
    var matchedAccount: String?
    var matchedHost: String?
    var matchedFingerprint: String?
    var decodeFailedMatch: (account: String, host: String?, fingerprint: String)?
    var fingerprintMatches = false

    for item in rawItems {
      let account = item[kSecAttrAccount as String] as? String ?? ""
      let data = item[kSecValueData as String] as? Data
      let byteCount = data?.count ?? 0
      let fp = data.map(keyFingerprint) ?? ""
      let host = hostFromPushAccount(account)
      let accessGroup = item[kSecAttrAccessGroup as String] as? String ?? ""
      let accessible = accessibleLabel(item[kSecAttrAccessible as String])
      let fpMatch = (normalizedHostFp != nil && !normalizedHostFp!.isEmpty && fp == normalizedHostFp!)
      if fpMatch { fingerprintMatches = true }

      var opened = false
      var probeValid = false
      if let key = data, key.count == 32, (host != nil || account == keyAccount) {
        validKeyCount += 1
        validKeys.append((account, host, key, fp))
        if let box = probeBox, let plain = try? ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: aadData) {
          opened = true
          if let obj = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any],
             let probeVal = obj["probe"] as? NSNumber,
             probeVal.intValue == 1 {
            probeValid = true
            if matchedAccount == nil {
              matchedAccount = account
              matchedHost = host
              matchedFingerprint = fp
            }
          } else if decodeFailedMatch == nil {
            decodeFailedMatch = (account, host, fp)
          }
        }
      }

      var row: [String: Any] = [
        "account": account,
        "accessGroup": accessGroup,
        "accessible": accessible,
        "byteCount": byteCount,
        "fingerprint": fp,
        "matchesHostFingerprint": fpMatch,
        "opened": opened,
        "probeValid": probeValid,
      ]
      if let host { row["host"] = host }
      accounts.append(row)
    }

    // Also inspect all "app.botkins.push" items across any access group to detect misplaced keys.
    let unscopedQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keyService,
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var unscopedFound: CFTypeRef?
    let unscopedStatus = SecItemCopyMatching(unscopedQuery as CFDictionary, &unscopedFound)
    let unscopedRaw = (unscopedStatus == errSecSuccess ? unscopedFound as? [[String: Any]] : nil) ?? []
    let unscopedAccounts: [[String: Any]] = unscopedRaw.map { item in
      let account = item[kSecAttrAccount as String] as? String ?? ""
      let data = item[kSecValueData as String] as? Data
      var row: [String: Any] = [
        "account": account,
        "accessGroup": item[kSecAttrAccessGroup as String] as? String ?? "",
        "accessible": accessibleLabel(item[kSecAttrAccessible as String]),
        "byteCount": data?.count ?? 0,
        "fingerprint": data.map(keyFingerprint) ?? "",
      ]
      if let host = hostFromPushAccount(account) { row["host"] = host }
      return row
    }

    var probeResult: [String: Any] = [
      "aad": aadString,
      "fingerprintMatches": fingerprintMatches,
    ]
    if let normalizedHostFp, !normalizedHostFp.isEmpty {
      probeResult["hostFingerprint"] = normalizedHostFp
    }
    if probeSealed == nil || probeSealed!.isEmpty {
      probeResult["outcome"] = "not run"
    } else if probeMalformed {
      probeResult["outcome"] = "decrypt failed"
      probeResult["detail"] = "malformed box"
    } else if validKeyCount == 0 {
      probeResult["outcome"] = "no key"
    } else if let matchedAccount {
      probeResult["outcome"] = "ok"
      probeResult["matchedAccount"] = matchedAccount
      if let matchedHost { probeResult["matchedHost"] = matchedHost }
      if let matchedFingerprint { probeResult["matchedFingerprint"] = matchedFingerprint }
    } else if let failed = decodeFailedMatch {
      probeResult["outcome"] = "decode failed"
      probeResult["matchedAccount"] = failed.account
      if let host = failed.host { probeResult["matchedHost"] = host }
      probeResult["matchedFingerprint"] = failed.fingerprint
    } else {
      probeResult["outcome"] = "decrypt failed"
      probeResult["detail"] = "no matching key"
    }

    let appGroup = (Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackAppGroup
    let groupFolder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
    let widgetFileExists = groupFolder.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("widgets.json").path) } ?? false

    let activities: [[String: Any]] = Activity<BotkinActivityAttributes>.activities.map { activity in
      let state = activity.content.state
      let chats = state.chats ?? []
      let chatIds = chats.map(\.id)
      let sealed = state.sealed
      var row: [String: Any] = [
        "key": activity.attributes.key,
        "activityState": activityStateLabel(activity.activityState),
        "hasPushToken": activity.pushToken != nil,
        "phase": state.phase,
        "chatCount": chats.count,
        "sealedLength": sealed?.count ?? 0,
      ]
      if let card = activity.attributes.card { row["card"] = card }
      if !chatIds.isEmpty { row["chatIds"] = chatIds }
      if let sealed, !sealed.isEmpty {
        if let raw = Data(base64Encoded: sealed), raw.count > 28, let box = try? ChaChaPoly.SealedBox(combined: raw) {
          if validKeys.isEmpty {
            row["appSealedOutcome"] = "no key"
          } else {
            var outcome = "decrypt failed"
            for entry in validKeys {
              guard let plain = try? ChaChaPoly.open(box, using: SymmetricKey(data: entry.key), authenticating: cardAAD) else { continue }
              if let detail = try? JSONDecoder().decode(CardDetailProbe.self, from: plain) {
                let decodedIds = Set(detail.c.map(\.id))
                outcome = "ok"
                row["decodedChatCount"] = detail.c.count
                row["matchedChatCount"] = chatIds.filter { decodedIds.contains($0) }.count
                row["matchedAccount"] = entry.account
                row["matchedFingerprint"] = entry.fingerprint
                break
              } else {
                outcome = "decode failed"
                row["matchedAccount"] = entry.account
                row["matchedFingerprint"] = entry.fingerprint
                break
              }
            }
            row["appSealedOutcome"] = outcome
          }
        } else {
          row["appSealedOutcome"] = "malformed box"
        }
      } else {
        row["appSealedOutcome"] = "no sealed"
      }
      return row
    }

    var result: [String: Any] = [
      "service": keyService,
      "keychainGroup": group,
      "status": Int(status),
      "accounts": accounts,
      "unscopedStatus": Int(unscopedStatus),
      "unscopedAccounts": unscopedAccounts,
      "probe": probeResult,
      "appGroup": appGroup,
      "appGroupFolderExists": groupFolder != nil,
      "widgetFileExists": widgetFileExists,
      "widgetKeyCount": widgetKeyCount(groupFolder),
      "activities": activities,
    ]
    if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String, !version.isEmpty {
      result["bundleVersion"] = version
    }
    if let folder = groupFolder,
       let data = try? Data(contentsOf: folder.appendingPathComponent(widgetSealedDiagFileName)),
       let widget = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      result["widget"] = widget
      result["widgetSource"] = "file"
    } else if let defaults = UserDefaults(suiteName: appGroup),
              let json = defaults.string(forKey: widgetSealedDefaultsKey),
              let data = json.data(using: .utf8),
              let widget = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      result["widget"] = widget
      result["widgetSource"] = "userDefaults"
    } else {
      result["widgetSource"] = "none"
    }
    return result
  }

  /// The key lives in a keychain group the notification extension shares (BotkinsKeychainGroup in Info.plist).
  private func savePushKey(_ base64: String?) throws {
    keychainLock.lock()
    defer { keychainLock.unlock() }
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keyService,
      kSecAttrAccount as String: keyAccount,
    ]
    if let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String, !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    guard let base64, let key = Data(base64Encoded: base64), key.count == 32 else {
      SecItemDelete(query as CFDictionary)
      return
    }
    // A notification can arrive while the phone is locked.
    let update: [String: Any] = [
      kSecValueData as String: key,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
    if updateStatus == errSecItemNotFound {
      var addItem = query
      addItem[kSecValueData as String] = key
      addItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      let addStatus = SecItemAdd(addItem as CFDictionary, nil)
      if addStatus != errSecSuccess {
        throw Exception(name: "E_KEYCHAIN", description: "The notification key could not be saved (\(addStatus)).")
      }
    } else if updateStatus != errSecSuccess {
      throw Exception(name: "E_KEYCHAIN", description: "The notification key could not be updated (\(updateStatus)).")
    }
  }

  /// Mirrors minimal Link pairings into the dedicated Share Extension Keychain group
  /// (`BotkinsShareKeychainGroup`), accessible only while this device is unlocked.
  /// Upserts current items before pruning removed servers so a locked-device failure
  /// never wipes previously saved credentials.
  private func saveSharePairings(_ json: String) throws {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsShareKeychainGroup") as? String, !group.isEmpty else {
      return
    }
    guard let raw = json.data(using: .utf8),
          let list = (try? JSONSerialization.jsonObject(with: raw)) as? [[String: Any]] else {
      throw Exception(name: "E_SHARE_PAIRING", description: "Invalid share pairings payload.")
    }

    let base: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: shareKeyService,
      kSecAttrAccessGroup as String: group,
    ]

    var keepAccounts = Set<String>()
    for entry in list {
      guard let serverId = entry["serverId"] as? String, !serverId.isEmpty,
            let serverKey = entry["serverKey"] as? String, !serverKey.isEmpty,
            let deviceId = entry["deviceId"] as? String, !deviceId.isEmpty,
            let secretKey = entry["secretKey"] as? String, !secretKey.isEmpty,
            let hosts = entry["hosts"] as? [String], !hosts.isEmpty else { continue }
      let account = shareAccountPrefix + serverId
      let encoded = try JSONSerialization.data(withJSONObject: entry)
      var query = base
      query[kSecAttrAccount as String] = account

      let update: [String: Any] = [
        kSecValueData as String: encoded,
        kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      ]
      let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
      if updateStatus == errSecItemNotFound {
        var addItem = query
        addItem[kSecValueData as String] = encoded
        addItem[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let addStatus = SecItemAdd(addItem as CFDictionary, nil)
        if addStatus != errSecSuccess {
          throw Exception(name: "E_KEYCHAIN", description: "Share pairing could not be saved (\(addStatus)).")
        }
      } else if updateStatus != errSecSuccess {
        throw Exception(name: "E_KEYCHAIN", description: "Share pairing could not be updated (\(updateStatus)).")
      }
      keepAccounts.insert(account)
    }

    // List existing share pairing accounts and remove any computer that is no longer paired.
    var listQuery = base
    listQuery[kSecReturnAttributes as String] = true
    listQuery[kSecMatchLimit as String] = kSecMatchLimitAll
    var found: AnyObject?
    let listStatus = SecItemCopyMatching(listQuery as CFDictionary, &found)
    if listStatus == errSecSuccess, let rows = found as? [[String: Any]] {
      for row in rows {
        guard let account = row[kSecAttrAccount as String] as? String, !keepAccounts.contains(account) else { continue }
        var deleteQuery = base
        deleteQuery[kSecAttrAccount as String] = account
        SecItemDelete(deleteQuery as CFDictionary)
      }
    }
  }
}

// ── A Botkin's card, as the phone draws it ────────────────────────────────────────────────────

/// The card's state from JSON (link-host/cards.d.mts, CardState), with its detail sealed for this phone.
private func cardState(_ json: String, detail: String?, host: String?) throws -> BotkinActivityAttributes.ContentState {
  guard var state = try? JSONDecoder().decode(BotkinActivityAttributes.ContentState.self, from: Data(json.utf8)) else {
    throw Exception(name: "E_CARD", description: "That isn't a card's state.")
  }
  state.sealed = nil
  state.sent = nil
  // The detail is the bot's words: sealed like the computer seals it, so the extension opens
  // whichever side drew the card in one way, and nothing in the clear sits in the system's store.
  if let detail, let key = pushKey(host) {
    let box = try? ChaChaPoly.seal(Data(detail.utf8), using: SymmetricKey(data: key), authenticating: cardAAD)
    state.sealed = box?.combined.base64EncodedString()
  }
  return state
}

/// The push key of computer `host` (or the single key a build before several computers kept).
private func pushKey(_ host: String?) -> Data? {
  var query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: keyService,
    kSecReturnAttributes as String: true,
    kSecReturnData as String: true,
    kSecMatchLimit as String: kSecMatchLimitAll,
  ]
  if let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsKeychainGroup") as? String, !group.isEmpty {
    query[kSecAttrAccessGroup as String] = group
  }
  var found: CFTypeRef?
  guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let items = found as? [[String: Any]] else { return nil }
  var prefixed: Data?
  var single: Data?
  for item in items {
    guard let key = item[kSecValueData as String] as? Data, key.count == 32, let account = item[kSecAttrAccount as String] as? String else { continue }
    if let host {
      if account == keyAccount + ":" + host { return key }
      if prefixed == nil && account.hasPrefix(keyAccount + ":" + host + ":") { prefixed = key }
    }
    if account == keyAccount { single = key }
  }
  return prefixed ?? single
}

/// Shows on a card that an answer was given ("Sent: Allow once"), or with nil takes that back.
/// Only on this phone: the computer's next update replaces it.
private func markSent(_ card: String, _ words: String?) async {
  for activity in Activity<BotkinActivityAttributes>.activities where activity.attributes.key == card && live(activity) {
    var state = activity.content.state
    state.sent = words
    await activity.update(ActivityContent(state: state, staleDate: activity.content.staleDate, relevanceScore: activity.content.relevanceScore))
  }
}

/// The shared App Group folder the widgets and Live Activities read (BotkinsAppGroup in Info.plist).
private func appGroupFolder() -> URL? {
  guard let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String, !group.isEmpty else { return nil }
  return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
}

/// widgets.json in the App Group the widgets read (BotkinsAppGroup in Info.plist).
private func widgetFile() -> URL? {
  appGroupFolder()?.appendingPathComponent("widgets.json")
}

/// Whether `id` is a content-addressed downloaded face directory name (`face-<64 lowercase hex>`).
private func isValidFaceId(_ id: String) -> Bool {
  guard id.hasPrefix("face-"), id.count == 69 else { return false }
  return id.dropFirst(5).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
}

/// Mirrors `Documents/downloaded-faces/<faceId>/` into `<AppGroup>/faces/<faceId>/` so Home Screen
/// widgets, Lock Screen widgets, and Live Activities can draw downloaded marketplace faces (including
/// while locked after first unlock). Reloads widget timelines whenever a face is added or removed.
private func syncDownloadedFaces() {
  let fm = FileManager.default
  guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first,
        let group = appGroupFolder() else { return }
  let sourceRoot = docs.appendingPathComponent("downloaded-faces", isDirectory: true)
  let destRoot = group.appendingPathComponent("faces", isDirectory: true)

  var validIds = Set<String>()
  var changed = false

  if let entries = try? fm.contentsOfDirectory(at: sourceRoot, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
    for srcDir in entries {
      let id = srcDir.lastPathComponent
      let manifestUrl = srcDir.appendingPathComponent("manifest.json")
      guard isValidFaceId(id),
            (try? srcDir.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true,
            let manifestData = try? Data(contentsOf: manifestUrl),
            let manifestObj = (try? JSONSerialization.jsonObject(with: manifestData)) as? [String: Any],
            let originalRel = manifestObj["original"] as? String, !originalRel.isEmpty else { continue }
      let originalFile = URL(fileURLWithPath: originalRel).lastPathComponent
      guard fm.fileExists(atPath: srcDir.appendingPathComponent(originalFile).path) else { continue }
      validIds.insert(id)

      let destDir = destRoot.appendingPathComponent(id, isDirectory: true)
      if fm.fileExists(atPath: destDir.appendingPathComponent("manifest.json").path),
         fm.fileExists(atPath: destDir.appendingPathComponent(originalFile).path) {
        continue
      }

      try? fm.createDirectory(at: destRoot, withIntermediateDirectories: true)
      let staging = destRoot.appendingPathComponent(".staging-" + id, isDirectory: true)
      try? fm.removeItem(at: staging)
      do {
        try fm.createDirectory(at: staging, withIntermediateDirectories: true)
        let files = try fm.contentsOfDirectory(at: srcDir, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles])
        for file in files {
          guard (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
          let target = staging.appendingPathComponent(file.lastPathComponent)
          let data = try Data(contentsOf: file)
          try data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
        try? fm.removeItem(at: destDir)
        try fm.moveItem(at: staging, to: destDir)
        changed = true
      } catch {
        try? fm.removeItem(at: staging)
      }
    }
  }

  if let existing = try? fm.contentsOfDirectory(at: destRoot, includingPropertiesForKeys: nil, options: []) {
    for item in existing {
      let name = item.lastPathComponent
      if name.hasPrefix(".staging-") {
        try? fm.removeItem(at: item)
        continue
      }
      if !validIds.contains(name) {
        try? fm.removeItem(at: item)
        changed = true
      }
    }
  }

  if changed {
    WidgetCenter.shared.reloadAllTimelines()
  }
}

/// Staged directory for one iOS Share Extension handoff (`shares/<id>` inside the shared App Group).
private func shareDir(_ id: String) -> URL? {
  let clean = id.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !clean.isEmpty, !clean.contains("/"), !clean.contains(".."),
        let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String, !group.isEmpty,
        let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
  return folder.appendingPathComponent("shares", isDirectory: true).appendingPathComponent(clean, isDirectory: true)
}

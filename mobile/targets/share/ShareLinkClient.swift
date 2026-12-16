// Native Swift Botkins Link v1 client for the iOS Share Extension (`BotkinsShare`).
// Sends shared text, links, and chunked file attachments directly to a paired computer over
// direct LAN/tailnet HTTP or the encrypted relay WebSocket without launching the main app.
//
// Wire protocol matches mobile/src/link/{crypto,client,relay}.ts and mobile/link-host/{server,uploads}.mjs:
// - Strict server pinning (serverId + serverKey from the isolated Share Keychain group).
// - X25519 + HKDF-SHA256 + ChaCha20-Poly1305 via CryptoKit.
// - Disk-streaming chunked `link.upload` (2 MB chunks). The app handles larger transfers
//   so they can wait for a direct connection beyond the lifetime of this extension.
import CryptoKit
import Foundation
import Security

// MARK: - Models & Errors

struct SharePairing: Decodable, Sendable {
  let serverId: String
  let serverKey: String
  let deviceId: String
  let secretKey: String
  let hosts: [String]
  let name: String
}

struct ShareFileInput: Sendable {
  let name: String
  let fileURL: URL
  let size: Int
}

struct ShareSendOutcome: Sendable {
  let chatId: String
  let uploadedCount: Int
}

enum ShareLinkError: LocalizedError, Sendable {
  case missingPairing
  case unreachable
  case revoked
  case fileTooLarge(String)
  case unreadableFile(String)
  case remote(String)
  case protocolError(String)

  var errorDescription: String? {
    switch self {
    case .missingPairing:
      return "Open Botkins once to finish setting up direct Share Sheet sending."
    case .unreachable:
      return "Could not reach your computer. Make sure Botkins is running or open in Botkins."
    case .revoked:
      return "This phone is no longer paired with that computer. Open Botkins to pair again."
    case .fileTooLarge(let name):
      return "Open Botkins to send \(name) over a direct connection."
    case .unreadableFile(let name):
      return "Could not read \(name)."
    case .remote(let message):
      return message
    case .protocolError(let message):
      return message
    }
  }
}

// MARK: - Keychain Reader

enum SharePairingStore {
  private static let service = "app.botkins.share"
  private static let accountPrefix = "pairing:"

  static var keychainGroup: String? {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsShareKeychainGroup") as? String,
          !group.isEmpty else { return nil }
    return group
  }

  static func load(serverId: String) -> SharePairing? {
    guard !serverId.isEmpty, let group = keychainGroup else { return nil }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: accountPrefix + serverId,
      kSecAttrAccessGroup as String: group,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    return try? JSONDecoder().decode(SharePairing.self, from: data)
  }
}

// MARK: - Link Crypto (matches mobile/src/link/crypto.ts)

private enum LinkCrypto {
  static func b64u(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  static func unb64u(_ text: String) -> Data? {
    var base64 = text
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let rem = base64.count % 4
    if rem == 1 { return nil }
    if rem != 0 {
      base64 += String(repeating: "=", count: 4 - rem)
    }
    return Data(base64Encoded: base64)
  }

  static func randomBytes(_ count: Int) throws -> Data {
    var bytes = Data(count: count)
    let status = bytes.withUnsafeMutableBytes { buf -> OSStatus in
      guard let base = buf.baseAddress else { return errSecParam }
      return SecRandomCopyBytes(kSecRandomDefault, count, base)
    }
    guard status == errSecSuccess else {
      throw ShareLinkError.protocolError("Could not generate random bytes.")
    }
    return bytes
  }

  static func agree(secretKey: Data, peerPublicKey: Data) throws -> Data {
    guard secretKey.count == 32, peerPublicKey.count == 32 else {
      throw ShareLinkError.protocolError("Invalid pairing key.")
    }
    let priv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secretKey)
    let pub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerPublicKey)
    let shared = try priv.sharedSecretFromKeyAgreement(with: pub)
    let bytes = shared.withUnsafeBytes { Data($0) }
    if bytes.allSatisfy({ $0 == 0 }) {
      throw ShareLinkError.protocolError("Invalid key agreement.")
    }
    return bytes
  }

  static func hkdf(ikm: Data, salt: Data, info: String) -> Data {
    let key = HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: ikm),
      salt: salt,
      info: Data(info.utf8),
      outputByteCount: 32
    )
    return key.withUnsafeBytes { Data($0) }
  }

  static func seqBytes(_ seq: UInt64) -> Data {
    var be = seq.bigEndian
    return withUnsafeBytes(of: &be) { Data($0) }
  }

  static func seqNonce(_ seq: UInt64) -> Data {
    var out = Data(repeating: 0, count: 4)
    out.append(seqBytes(seq))
    return out
  }

  static func seal(key: Data, nonce: Data, plaintext: Data, aad: String) throws -> Data {
    let chachaNonce = try ChaChaPoly.Nonce(data: nonce)
    let sealed = try ChaChaPoly.seal(
      plaintext,
      using: SymmetricKey(data: key),
      nonce: chachaNonce,
      authenticating: Data(aad.utf8)
    )
    var out = Data(capacity: sealed.ciphertext.count + sealed.tag.count)
    out.append(sealed.ciphertext)
    out.append(sealed.tag)
    return out
  }

  static func open(key: Data, nonce: Data, ciphertextAndTag: Data, aad: String) throws -> Data {
    guard ciphertextAndTag.count >= 16 else {
      throw ShareLinkError.protocolError("Short encrypted reply.")
    }
    let chachaNonce = try ChaChaPoly.Nonce(data: nonce)
    let split = ciphertextAndTag.count - 16
    let box = try ChaChaPoly.SealedBox(
      nonce: chachaNonce,
      ciphertext: ciphertextAndTag.prefix(split),
      tag: ciphertextAndTag.suffix(16)
    )
    return try ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: Data(aad.utf8))
  }

  static func boxJSON(_ object: [String: Any], key: Data, aad: String) throws -> String {
    let plain = try JSONSerialization.data(withJSONObject: object)
    let nonceBytes = try randomBytes(12)
    let sealed = try seal(key: key, nonce: nonceBytes, plaintext: plain, aad: aad)
    var combined = Data(capacity: 12 + sealed.count)
    combined.append(nonceBytes)
    combined.append(sealed)
    return b64u(combined)
  }

  static func unboxJSON(_ text: String, key: Data, aad: String) throws -> [String: Any] {
    guard let combined = unb64u(text), combined.count >= 28 else {
      throw ShareLinkError.protocolError("Invalid encrypted message.")
    }
    let box = try ChaChaPoly.SealedBox(combined: combined)
    let plain = try ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: Data(aad.utf8))
    guard let obj = (try JSONSerialization.jsonObject(with: plain)) as? [String: Any] else {
      throw ShareLinkError.protocolError("Unexpected reply format.")
    }
    return obj
  }
}

// MARK: - Relay WebSocket Transport (matches mobile/src/link/relay.ts)

private struct RelayHost {
  let entry: String
  let url: URL

  static func parse(_ entry: String) -> RelayHost? {
    guard entry.hasPrefix("relay!") else { return nil }
    let rest = entry.dropFirst("relay!".count)
    guard let at = rest.firstIndex(of: "@") else { return nil }
    let room = String(rest[..<at])
    let authority = String(rest[rest.index(after: at)...])
    guard room.count == 43,
          room.unicodeScalars.allSatisfy({
            ($0.value >= 65 && $0.value <= 90) ||
            ($0.value >= 97 && $0.value <= 122) ||
            ($0.value >= 48 && $0.value <= 57) ||
            $0 == "_" || $0 == "-"
          }),
          !authority.isEmpty, !authority.contains(".."), !authority.contains("/"), !authority.contains("?") else {
      return nil
    }
    let hostPart: String
    if authority == "[::1]" {
      hostPart = "[::1]"
    } else if authority.hasPrefix("[::1]:") {
      hostPart = "[::1]"
      let portStr = String(authority.dropFirst("[::1]:".count))
      guard let port = Int(portStr), port >= 1, port <= 65535 else { return nil }
    } else if let colon = authority.lastIndex(of: ":") {
      hostPart = String(authority[..<colon])
      let portStr = String(authority[authority.index(after: colon)...])
      guard !hostPart.isEmpty, let port = Int(portStr), port >= 1, port <= 65535 else { return nil }
    } else {
      hostPart = authority
    }
    let lower = hostPart.lowercased()
    let scheme = (lower == "127.0.0.1" || lower == "localhost" || lower == "[::1]") ? "ws" : "wss"
    guard let url = URL(string: "\(scheme)://\(authority)/v1/room/\(room)") else { return nil }
    return RelayHost(entry: entry, url: url)
  }
}

private struct RawResponse {
  let status: Int
  let body: Data
}

private actor RelaySocketClient {
  private static let phoneProtocol = "botkins.phone.v1"
  private static let maxMessageSize = 8 * 1024 * 1024

  private let urlSession: URLSession
  private let task: URLSessionWebSocketTask
  private var nextId: UInt32 = 1
  private var closed = false

  init(relay: RelayHost, urlSession: URLSession) {
    self.urlSession = urlSession
    let ws = urlSession.webSocketTask(with: relay.url, protocols: [Self.phoneProtocol])
    ws.maximumMessageSize = Self.maxMessageSize
    self.task = ws
    ws.resume()
  }

  func request(route: UInt8, sessionHeader: String = "", body: Data = Data(), timeoutSeconds: TimeInterval) async throws -> RawResponse {
    if closed {
      throw ShareLinkError.unreachable
    }
    let id = nextId
    nextId &+= 1
    let sessionBytes = Data(sessionHeader.utf8)
    guard sessionBytes.count <= 255 else {
      throw ShareLinkError.protocolError("Invalid session header.")
    }
    var frame = Data(capacity: 7 + sessionBytes.count + body.count)
    frame.append(0x01)
    var beId = id.bigEndian
    withUnsafeBytes(of: &beId) { frame.append(contentsOf: $0) }
    frame.append(route)
    frame.append(UInt8(sessionBytes.count))
    frame.append(sessionBytes)
    frame.append(body)
    guard frame.count <= Self.maxMessageSize else {
      throw ShareLinkError.protocolError("Payload is too large for the relay.")
    }

    let ws = self.task
    let timer = Task {
      try? await Task.sleep(nanoseconds: UInt64(max(0.05, timeoutSeconds) * 1_000_000_000))
      if !Task.isCancelled {
        ws.cancel(with: .goingAway, reason: nil)
      }
    }
    defer { timer.cancel() }

    do {
      try await ws.send(.data(frame))
      while true {
        let message = try await ws.receive()
        switch message {
        case .string:
          // Ignore keepalive "pong" frames.
          continue
        case .data(let data):
          guard let kind = data.first else { continue }
          if kind == 0x05 {
            throw ShareLinkError.unreachable
          }
          if kind == 0x07 {
            // Intermediate follow push frames are not used by Share Extension RPCs.
            continue
          }
          guard data.count >= 5 else { continue }
          let replyId =
            (UInt32(data[1]) << 24) |
            (UInt32(data[2]) << 16) |
            (UInt32(data[3]) << 8) |
            UInt32(data[4])
          guard replyId == id else { continue }
          if kind == 0x03 {
            throw ShareLinkError.unreachable
          }
          if kind == 0x02 && data.count >= 7 {
            let status = (Int(data[5]) << 8) | Int(data[6])
            let payload = data.count > 7 ? Data(data.dropFirst(7)) : Data()
            return RawResponse(status: status, body: payload)
          }
        @unknown default:
          continue
        }
      }
    } catch let error as ShareLinkError {
      throw error
    } catch {
      throw ShareLinkError.unreachable
    }
  }

  func close() {
    guard !closed else { return }
    closed = true
    task.cancel(with: .normalClosure, reason: nil)
  }
}

// MARK: - Share Link Client

actor ShareLinkClient {
  private static let protocolVersion = 1
  static let maxFileBytes = 25 * 1024 * 1024
  /// 2 MB raw chunks keep base64 + JSON + ciphertext under ~2.8 MB (well below the 4 MB RPC cap and 120 MB extension RAM cap).
  private static let uploadChunkBytes = 2 * 1024 * 1024

  private struct ActiveSession {
    let id: String
    let toHost: Data
    let toPhone: Data
    var seq: UInt64 = 0
  }

  private enum Transport {
    case direct(host: String)
    case relay(RelaySocketClient)
  }

  private let pairing: SharePairing
  private let urlSession: URLSession
  private var transport: Transport?
  private var session: ActiveSession?

  init(pairing: SharePairing) {
    self.pairing = pairing
    let config = URLSessionConfiguration.ephemeral
    config.waitsForConnectivity = false
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    self.urlSession = URLSession(configuration: config)
  }

  func close() async {
    if case .relay(let relay) = transport {
      await relay.close()
    }
    transport = nil
    session = nil
    urlSession.invalidateAndCancel()
  }

  /// Connects to the paired computer (LAN/tailnet first, then relay), uploads attachments,
  /// resolves the bot's chat (`mainChat` with fallback), and sends the shared message.
  func sendShare(
    botId: String,
    fallbackChatId: String?,
    note: String,
    text: String?,
    urls: [String],
    files: [ShareFileInput],
    onStatus: @escaping @MainActor @Sendable (String) -> Void
  ) async throws -> ShareSendOutcome {
    for file in files where file.size > Self.maxFileBytes {
      throw ShareLinkError.fileTooLarge(file.name)
    }

    await onStatus("Connecting…")
    try await openSession()

    let chatId = try await resolveChatId(botId: botId, fallbackChatId: fallbackChatId)

    var uploaded: [[String: String]] = []
    for (idx, file) in files.enumerated() {
      let label = files.count == 1
        ? "Uploading \(file.name)…"
        : "Uploading \(idx + 1) of \(files.count)…"
      await onStatus(label)
      let result = try await uploadFile(file)
      uploaded.append(["name": result.name, "path": result.path])
    }

    let message = Self.formatMessage(note: note, text: text, urls: urls, uploadedCount: uploaded.count)
    guard !message.isEmpty || !uploaded.isEmpty else {
      throw ShareLinkError.remote("Nothing to send.")
    }

    await onStatus("Sending…")
    let sendText = message.isEmpty ? "See the shared file." : message
    var sendArgs: [Any] = [chatId, sendText]
    if !uploaded.isEmpty {
      sendArgs.append(["attachments": uploaded])
    }
    _ = try await rpc(method: "send", args: sendArgs, timeoutSeconds: 20)
    return ShareSendOutcome(chatId: chatId, uploadedCount: uploaded.count)
  }

  /// Matches `formatSharedMessage` in `mobile/src/features/open/share.ts`.
  static func formatMessage(note: String, text: String?, urls: [String], uploadedCount: Int) -> String {
    var parts: [String] = []
    let trimmedNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedNote.isEmpty { parts.append(trimmedNote) }
    var uniqueUrls: [String] = []
    var seen = Set<String>()
    for raw in urls {
      let u = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !u.isEmpty && seen.insert(u).inserted { uniqueUrls.append(u) }
    }
    if !uniqueUrls.isEmpty { parts.append(uniqueUrls.joined(separator: "\n")) }
    let trimmedText = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedText.isEmpty && !seen.contains(trimmedText) {
      parts.append(trimmedText)
    }
    if !parts.isEmpty { return parts.joined(separator: "\n\n") }
    if uploadedCount == 1 { return "See the shared file." }
    if uploadedCount > 1 { return "See the shared files." }
    return ""
  }

  // MARK: - Handshake & Transport

  private func openSession() async throws {
    guard let secretKey = LinkCrypto.unb64u(pairing.secretKey),
          let serverKey = LinkCrypto.unb64u(pairing.serverKey) else {
      throw ShareLinkError.protocolError("Invalid pairing credentials.")
    }
    let sharedDevice = try LinkCrypto.agree(secretKey: secretKey, peerPublicKey: serverKey)
    let deviceKey = LinkCrypto.hkdf(ikm: sharedDevice, salt: Data(pairing.deviceId.utf8), info: "botkins/device/v1")

    let directHosts = pairing.hosts.filter { RelayHost.parse($0) == nil }
    let relayHosts = pairing.hosts.compactMap { RelayHost.parse($0) }

    // 1. Try direct LAN / tailnet hosts first (short timeout when a relay fallback exists).
    if !directHosts.isEmpty {
      let directTimeout: TimeInterval = relayHosts.isEmpty ? 4.0 : 1.5
      if let host = await findDirectHost(directHosts, timeoutSeconds: directTimeout) {
        do {
          let active = try await establishSession(via: .direct(host: host), deviceKey: deviceKey, timeoutSeconds: 4.0)
          self.transport = .direct(host: host)
          self.session = active
          return
        } catch let error as ShareLinkError {
          if case .revoked = error { throw error }
          // Fall through to relay when a direct host couldn't finish the handshake.
        } catch {
          // Fall through to relay.
        }
      }
    }

    // 2. Fall back to relay hosts.
    for relay in relayHosts {
      let socket = RelaySocketClient(relay: relay, urlSession: urlSession)
      do {
        try await verifyHello(via: .relay(socket), timeoutSeconds: 8.0)
        let active = try await establishSession(via: .relay(socket), deviceKey: deviceKey, timeoutSeconds: 8.0)
        self.transport = .relay(socket)
        self.session = active
        return
      } catch let error as ShareLinkError {
        await socket.close()
        if case .revoked = error { throw error }
      } catch {
        await socket.close()
      }
    }

    throw ShareLinkError.unreachable
  }

  private func findDirectHost(_ hosts: [String], timeoutSeconds: TimeInterval) async -> String? {
    await withTaskGroup(of: String?.self) { group in
      for host in hosts {
        group.addTask {
          do {
            try await self.verifyHello(via: .direct(host: host), timeoutSeconds: timeoutSeconds)
            return host
          } catch {
            return nil
          }
        }
      }
      for await hit in group {
        if let hit {
          group.cancelAll()
          return hit
        }
      }
      return nil
    }
  }

  private func verifyHello(via transport: Transport, timeoutSeconds: TimeInterval) async throws {
    let response = try await rawRequest(via: transport, route: "hello", routeCode: 1, method: "GET", headers: [:], body: nil, timeoutSeconds: timeoutSeconds)
    guard response.status >= 200 && response.status < 300,
          let obj = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any],
          let version = obj["botkins"] as? Int, version == Self.protocolVersion,
          let serverId = obj["serverId"] as? String, serverId == pairing.serverId,
          let publicKey = obj["publicKey"] as? String, publicKey == pairing.serverKey else {
      throw ShareLinkError.unreachable
    }
  }

  private func establishSession(via transport: Transport, deviceKey: Data, timeoutSeconds: TimeInterval) async throws -> ActiveSession {
    let eph = Curve25519.KeyAgreement.PrivateKey()
    let ephPub = LinkCrypto.b64u(eph.publicKey.rawRepresentation)
    let clientNonce = try LinkCrypto.randomBytes(16)
    let nonceStr = LinkCrypto.b64u(clientNonce)

    let sealed = try LinkCrypto.boxJSON(
      ["eph": ephPub, "nonce": nonceStr],
      key: deviceKey,
      aad: "session:\(pairing.serverId)"
    )
    let requestBody = try JSONSerialization.data(withJSONObject: [
      "device": pairing.deviceId,
      "eph": ephPub,
      "box": sealed,
    ])

    let response = try await rawRequest(
      via: transport,
      route: "session",
      routeCode: 3,
      method: "POST",
      headers: ["content-type": "application/json"],
      body: requestBody,
      timeoutSeconds: timeoutSeconds
    )

    let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    if response.status == 403 {
      let errCode = json?["error"] as? String
      if errCode == "unknown_device" || errCode == "profile_revoked" {
        throw ShareLinkError.revoked
      }
    }
    guard response.status >= 200 && response.status < 300,
          let replyBox = json?["box"] as? String else {
      throw ShareLinkError.unreachable
    }

    let reply = try LinkCrypto.unboxJSON(replyBox, key: deviceKey, aad: "session-ok:\(pairing.serverId)")
    guard let sessionId = reply["session"] as? String, !sessionId.isEmpty,
          let serverEphStr = reply["eph"] as? String, let serverEph = LinkCrypto.unb64u(serverEphStr),
          let serverNonceStr = reply["nonce"] as? String, let serverNonce = LinkCrypto.unb64u(serverNonceStr) else {
      throw ShareLinkError.protocolError("Invalid session handshake.")
    }

    let shared = try LinkCrypto.agree(secretKey: eph.rawRepresentation, peerPublicKey: serverEph)
    var salt = Data(capacity: clientNonce.count + serverNonce.count)
    salt.append(clientNonce)
    salt.append(serverNonce)

    var ikm = Data(capacity: shared.count + deviceKey.count)
    ikm.append(shared)
    ikm.append(deviceKey)

    let master = LinkCrypto.hkdf(ikm: ikm, salt: salt, info: "botkins/session/v1")
    let toHost = LinkCrypto.hkdf(ikm: master, salt: salt, info: "botkins/c2s/v1")
    let toPhone = LinkCrypto.hkdf(ikm: master, salt: salt, info: "botkins/s2c/v1")

    return ActiveSession(id: sessionId, toHost: toHost, toPhone: toPhone, seq: 0)
  }

  // MARK: - Encrypted RPC

  private func rpc(method: String, args: [Any], timeoutSeconds: TimeInterval = 25) async throws -> Any? {
    guard let transport, var current = session else {
      throw ShareLinkError.unreachable
    }
    current.seq += 1
    let seq = current.seq
    session = current

    let payload = try JSONSerialization.data(withJSONObject: ["m": method, "a": args])
    let sealed = try LinkCrypto.seal(
      key: current.toHost,
      nonce: LinkCrypto.seqNonce(seq),
      plaintext: payload,
      aad: "rpc:\(current.id)"
    )
    var wire = Data(capacity: 8 + sealed.count)
    wire.append(LinkCrypto.seqBytes(seq))
    wire.append(sealed)

    let response = try await rawRequest(
      via: transport,
      route: "rpc",
      routeCode: 4,
      method: "POST",
      headers: [
        "content-type": "application/octet-stream",
        "x-botkins-session": current.id,
      ],
      body: wire,
      timeoutSeconds: timeoutSeconds
    )

    if response.status == 401 {
      throw ShareLinkError.unreachable
    }
    guard response.status >= 200 && response.status < 300 else {
      throw ShareLinkError.remote("The computer rejected the request (\(response.status)).")
    }

    let plain = try LinkCrypto.open(
      key: current.toPhone,
      nonce: LinkCrypto.seqNonce(seq),
      ciphertextAndTag: response.body,
      aad: "ok:\(current.id)"
    )
    guard let obj = (try JSONSerialization.jsonObject(with: plain)) as? [String: Any] else {
      throw ShareLinkError.protocolError("Invalid RPC response.")
    }
    if let err = obj["e"] as? [String: Any] {
      let msg = (err["message"] as? String) ?? "The computer could not complete that request."
      throw ShareLinkError.remote(msg)
    }
    return obj["r"]
  }

  // MARK: - Chat Resolution & Chunked Upload

  private func resolveChatId(botId: String, fallbackChatId: String?) async throws -> String {
    do {
      if let chatId = try await rpc(method: "mainChat", args: [botId], timeoutSeconds: 15) as? String, !chatId.isEmpty {
        return chatId
      }
    } catch let error as ShareLinkError {
      // Fall back for older hosts without `mainChat`; rethrow transport/revocation errors.
      switch error {
      case .unreachable, .revoked:
        throw error
      default:
        break
      }
    }
    if let fallbackChatId, !fallbackChatId.isEmpty {
      return fallbackChatId
    }
    if let created = try await rpc(method: "createChat", args: [botId], timeoutSeconds: 15) as? String, !created.isEmpty {
      return created
    }
    throw ShareLinkError.remote("Could not open a chat for that bot.")
  }

  private func uploadFile(_ file: ShareFileInput) async throws -> (name: String, path: String) {
    let handle: FileHandle
    do {
      handle = try FileHandle(forReadingFrom: file.fileURL)
    } catch {
      throw ShareLinkError.unreadableFile(file.name)
    }
    defer { try? handle.close() }

    let totalSize: Int = {
      if file.size > 0 { return file.size }
      let attrs = try? FileManager.default.attributesOfItem(atPath: file.fileURL.path)
      return (attrs?[.size] as? NSNumber)?.intValue ?? 0
    }()
    if totalSize > Self.maxFileBytes {
      throw ShareLinkError.fileTooLarge(file.name)
    }

    var uploadId: String?
    var bytesRead = 0
    var lastResult: [String: Any]?

    while true {
      let chunk: Data
      do {
        chunk = (try handle.read(upToCount: Self.uploadChunkBytes)) ?? Data()
      } catch {
        throw ShareLinkError.unreadableFile(file.name)
      }

      if chunk.isEmpty && uploadId == nil {
        throw ShareLinkError.remote("\(file.name) is empty.")
      }

      bytesRead += chunk.count
      let isLast: Bool = {
        if chunk.isEmpty { return true }
        if totalSize > 0 { return bytesRead >= totalSize }
        return chunk.count < Self.uploadChunkBytes
      }()

      var params: [String: Any] = [
        "name": file.name,
        "data": chunk.base64EncodedString(),
        "last": isLast,
      ]
      if let uploadId {
        params["id"] = uploadId
      }

      let reply = try await rpc(method: "link.upload", args: [params], timeoutSeconds: 45)
      guard let dict = reply as? [String: Any] else {
        throw ShareLinkError.protocolError("Upload failed for \(file.name).")
      }
      if let id = dict["id"] as? String, !id.isEmpty {
        uploadId = id
      }
      lastResult = dict
      if isLast {
        break
      }
    }

    guard let done = lastResult,
          let path = done["path"] as? String, !path.isEmpty else {
      throw ShareLinkError.protocolError("Upload did not finish for \(file.name).")
    }
    let name = (done["name"] as? String) ?? file.name
    return (name: name, path: path)
  }

  // MARK: - Low-level HTTP / Relay Dispatch

  private func rawRequest(
    via transport: Transport,
    route: String,
    routeCode: UInt8,
    method: String,
    headers: [String: String],
    body: Data?,
    timeoutSeconds: TimeInterval
  ) async throws -> RawResponse {
    switch transport {
    case .direct(let host):
      guard let url = URL(string: "http://\(host)/botkins/v1/\(route)") else {
        throw ShareLinkError.unreachable
      }
      var req = URLRequest(url: url, timeoutInterval: timeoutSeconds)
      req.httpMethod = method
      for (k, v) in headers {
        req.setValue(v, forHTTPHeaderField: k)
      }
      req.httpBody = body
      let (data, resp) = try await urlSession.data(for: req)
      guard let http = resp as? HTTPURLResponse else {
        throw ShareLinkError.unreachable
      }
      return RawResponse(status: http.statusCode, body: data)

    case .relay(let socket):
      let sessionHeader = headers["x-botkins-session"] ?? ""
      return try await socket.request(
        route: routeCode,
        sessionHeader: sessionHeader,
        body: body ?? Data(),
        timeoutSeconds: timeoutSeconds
      )
    }
  }
}

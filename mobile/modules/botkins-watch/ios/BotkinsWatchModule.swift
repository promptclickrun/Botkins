// iPhone's side of the companion Watch. WCSession carries bounded display state, commands and
// short PCM16 frames; provider sessions and pairing credentials remain in this process.
import ExpoModulesCore
import Foundation
import AVFoundation
import UIKit
import WatchConnectivity

private enum WatchPacketKind: UInt8 {
  case output = 1
  case input = 2
  case flush = 3
}

private struct WatchAudioPacket {
  let kind: WatchPacketKind
  let sessionId: String
  let sampleRate: UInt32
  let sequence: UInt32
  let pcm: Data

  func data() -> Data? {
    guard let id = sessionId.data(using: .utf8), id.count <= UInt8.max, pcm.count > 0 || kind == .flush else {
      return nil
    }
    var data = Data([1, kind.rawValue, UInt8(id.count)])
    data.appendUInt32(sampleRate)
    data.appendUInt32(sequence)
    data.append(id)
    data.append(pcm)
    return data
  }

  static func decode(_ data: Data) -> WatchAudioPacket? {
    guard data.count >= 11, data[0] == 1, let kind = WatchPacketKind(rawValue: data[1]) else { return nil }
    let idLength = Int(data[2])
    guard data.count >= 11 + idLength else { return nil }
    let rate = data.uint32(at: 3)
    let sequence = data.uint32(at: 7)
    guard let id = String(data: data.subdata(in: 11..<(11 + idLength)), encoding: .utf8), !id.isEmpty else { return nil }
    let pcm = data.subdata(in: (11 + idLength)..<data.count)
    return WatchAudioPacket(kind: kind, sessionId: id, sampleRate: rate, sequence: sequence, pcm: pcm)
  }
}

private extension Data {
  mutating func appendUInt32(_ value: UInt32) {
    var little = value.littleEndian
    append(Data(bytes: &little, count: 4))
  }

  func uint32(at offset: Int) -> UInt32 {
    guard offset >= 0, offset + 4 <= count else { return 0 }
    return withUnsafeBytes { bytes in
      bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self).littleEndian
    }
  }

  var pcmLevel: Double {
    guard count >= 2 else { return 0 }
    var sum = 0.0
    var samples = 0
    for offset in stride(from: 0, to: count - 1, by: 2) {
      let value = Int16(bitPattern: uint16(at: offset))
      let normalized = Double(value) / 32768.0
      sum += normalized * normalized
      samples += 1
    }
    guard samples > 0 else { return 0 }
    return Swift.min(1, (sum / Double(samples)).squareRoot() * 4)
  }

  private func uint16(at offset: Int) -> UInt16 {
    UInt16(self[offset]) | (UInt16(self[offset + 1]) << 8)
  }
}

/// Activates WCSession during app launch so commands from a Watch (such as startVoice while the
/// iPhone is backgrounded or launched on demand) are buffered until JS finishes booting.
public class BotkinsWatchAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Task { @MainActor in PhoneWatchSession.shared.activateEarly() }
    return false
  }
}

public final class BotkinsWatchModule: Module {
  private let bridge = PhoneWatchSession.shared

  public func definition() -> ModuleDefinition {
    Name("BotkinsWatch")
    Events("command", "frame", "reachability", "output", "interrupted", "rtcMessage", "rtcState", "rtcLevel", "rtcInterrupted")

    OnDestroy {
      Task { @MainActor [bridge = self.bridge] in bridge.shutdown() }
    }

    AsyncFunction("start") { [self] () async in
      await self.bridge.start(notify: { [weak self] event, data in self?.sendEvent(event, data) })
    }
    AsyncFunction("update") { (snapshot: String) async in
      await self.bridge.update(snapshot)
    }
    AsyncFunction("updateProgress") { (snapshot: String) async in
      await self.bridge.update(snapshot, durable: false)
    }
    AsyncFunction("clear") { () async in
      await self.bridge.clear()
    }
    AsyncFunction("messageResult") { (requestId: String, chatId: String?, problem: String?) async in
      await self.bridge.messageResult(requestId, chatId: chatId, problem: problem)
    }
    AsyncFunction("voiceStarted") { (sessionId: String, inputRate: Int, outputRate: Int, promise: Promise) -> Void in
      Task { @MainActor in
        do {
          try await self.bridge.voiceStarted(sessionId, inputRate, outputRate)
          promise.resolve(nil)
        } catch { promise.reject(error) }
      }
    }
    AsyncFunction("voiceEnded") { (sessionId: String, reason: String?) async in
      await self.bridge.voiceEnded(sessionId, reason)
    }
    Function("play") { (sessionId: String, base64: String) in
      DispatchQueue.main.async { self.bridge.play(sessionId, base64) }
    }
    Function("flush") { (sessionId: String) in
      DispatchQueue.main.async { self.bridge.flush(sessionId) }
    }
    AsyncFunction("rtcStart") { (sessionId: String, promise: Promise) -> Void in
      Task { @MainActor in
        do { promise.resolve(try await self.bridge.rtcStart(sessionId)) }
        catch { promise.reject(error) }
      }
    }
    AsyncFunction("rtcAnswer") { (sessionId: String, sdp: String) async throws in
      try await self.bridge.rtcAnswer(sessionId, sdp)
    }
    Function("rtcSend") { (sessionId: String, message: String) in
      DispatchQueue.main.async { self.bridge.rtcSend(sessionId, message) }
    }
    Function("rtcInput") { (sessionId: String, enabled: Bool) in
      DispatchQueue.main.async { self.bridge.rtcInput(sessionId, enabled) }
    }
    Function("rtcFlush") { (sessionId: String) in
      DispatchQueue.main.async { self.bridge.rtcFlush(sessionId) }
    }
    AsyncFunction("rtcEnd") { (sessionId: String) async in
      await self.bridge.rtcEnd(sessionId)
    }
  }
}

@MainActor
private final class PhoneWatchSession: NSObject, WCSessionDelegate {
  static let shared = PhoneWatchSession()
  nonisolated override init() { super.init() }

  private var emit: ((String, [String: Any]) -> Void)?
  private var pendingCommands: [[String: Any]] = []
  private static let launchLimit: Duration = .seconds(22)
  private static let resultLimit: Duration = .seconds(60)
  private var messages = WatchMessageResults()
  private var messageTimeouts: [String: Task<Void, Never>] = [:]
  private var startTask: UIBackgroundTaskIdentifier = .invalid
  private var startTaskTimer: Task<Void, Never>?
  func shutdown() {
    for id in messages.ids {
      messageResult(id, chatId: nil, problem: "Check the chat on your iPhone.")
    }
    disconnect?.cancel()
    disconnect = nil
    rtc?.close()
    rtc = nil
    if voiceSession != nil { try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation]) }
    voiceSession = nil
    stopKeepAliveAudio()
    endStartBackgroundTask()
    emit = nil
  }
  private var voiceSession: String?
  private var inputSequence: UInt32 = 0
  private var outputSequence: UInt32 = 0
  private var outputRate: UInt32 = 24_000
  private var lastSnapshot: String?
  private var disconnect: Task<Void, Never>?
  private var lastContact = ContinuousClock.now
  private var rtc: WatchRTCPeer?
  private var lastRtcLevel = Date.distantPast
  private var keepAliveEngine: AVAudioEngine?
  private var keepAlivePlayer: AVAudioPlayerNode?
  private var session: WCSession? {
    WCSession.isSupported() ? WCSession.default : nil
  }

  func activateEarly() {
    guard let session = self.session else { return }
    session.delegate = self
    if session.activationState == .notActivated { session.activate() }
  }

  func start(notify: @escaping (String, [String: Any]) -> Void) {
    self.emit = notify
    guard let session = self.session else { return }
    session.delegate = self
    if session.activationState == .notActivated { session.activate() }
    self.tellReachability(session)
    if !pendingCommands.isEmpty {
      let queued = pendingCommands
      pendingCommands.removeAll()
      for event in queued {
        notify("command", event)
      }
    }
  }

  /// Holds a short UIBackgroundTask while Watch voice or refresh starts up in a backgrounded app.
  private func beginStartBackgroundTask() {
    endStartBackgroundTask()
    var taskId: UIBackgroundTaskIdentifier = .invalid
    taskId = UIApplication.shared.beginBackgroundTask(withName: "botkins-watch-start") { [weak self] in
      Task { @MainActor in
        if self?.startTask == taskId { self?.endStartBackgroundTask() }
      }
    }
    startTask = taskId
    startTaskTimer = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 25_000_000_000)
      guard !Task.isCancelled else { return }
      self?.endStartBackgroundTask()
    }
  }

  private func endStartBackgroundTask() {
    startTaskTimer?.cancel()
    startTaskTimer = nil
    if startTask != .invalid {
      let id = startTask
      startTask = .invalid
      UIApplication.shared.endBackgroundTask(id)
    }
  }

  func update(_ snapshot: String, durable: Bool = true) {
    guard let session = self.session else { return }
    self.lastSnapshot = snapshot
    if durable || !session.isReachable { cacheLatestSnapshot(session) }
    if session.isReachable {
      session.sendMessage(["kind": "snapshot", "snapshot": snapshot], replyHandler: nil) { [weak self] _ in
        Task { @MainActor in
          guard let self, self.lastSnapshot == snapshot else { return }
          self.cacheLatestSnapshot(session)
        }
      }
    }
  }

  private func cacheLatestSnapshot(_ session: WCSession) {
    guard session.activationState == .activated, session.isWatchAppInstalled,
          let snapshot = lastSnapshot, (session.applicationContext["snapshot"] as? String) != snapshot else { return }
    try? session.updateApplicationContext(["snapshot": snapshot])
  }

  func clear() {
    let hadCall = self.voiceSession != nil
    self.voiceSession = nil
    self.lastSnapshot = nil
    self.rtc?.close()
    self.rtc = nil
    self.disconnect?.cancel()
    self.disconnect = nil
    self.stopKeepAliveAudio()
    if hadCall { try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation]) }
    guard let session = self.session, session.activationState == .activated, session.isWatchAppInstalled else { return }
    try? session.updateApplicationContext(["kind": "clear"])
    if session.isReachable {
      session.sendMessage(["kind": "clear"], replyHandler: nil, errorHandler: nil)
    }
  }

  func voiceStarted(_ sessionId: String, _ inputRate: Int, _ outputRate: Int) async throws {
    guard let session = self.session, session.isPaired, session.isWatchAppInstalled, session.isReachable else {
      throw Exception(name: "E_WATCH_UNREACHABLE", description: "The Watch and iPhone are not reachable.")
    }
    self.disconnect?.cancel()
    self.disconnect = nil
    self.voiceSession = sessionId
    self.inputSequence = 0
    self.outputSequence = 0
    self.lastRtcLevel = Date.distantPast
    self.outputRate = UInt32(max(1, outputRate))
    // Best-effort iPhone background audio keep-alive: when the iPhone is locked or backgrounded,
    // iOS may refuse AVAudioSession.setActive(true) (.cannotStartPlaying) for a process that was
    // not already playing audio. Do not abort the Watch call — the Watch owns the active mic/speaker
    // and WCSession traffic keeps the bridge alive alongside the startup background task.
    do {
      let audio = AVAudioSession.sharedInstance()
      try audio.setCategory(.playback, mode: .spokenAudio, options: [.mixWithOthers])
      try audio.setPreferredSampleRate(Double(inputRate))
      try audio.setPreferredIOBufferDuration(0.02)
      try audio.setActive(true)
      try self.startKeepAliveAudio()
    } catch {
      self.stopKeepAliveAudio()
      try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }
    do {
      let message: [String: Any] = ["kind": "voiceStarted", "sessionId": sessionId, "inputRate": inputRate, "outputRate": outputRate]
      try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, Error>) in
        session.sendMessage(message) { result in
          if result["sessionId"] as? String == sessionId, result["microphoneReady"] as? Bool == true {
            reply.resume()
          } else {
            let reason = result["problem"] as? String ?? "Update Botkins on your Watch to start voice."
            reply.resume(throwing: Exception(name: "E_WATCH_MIC", description: reason))
          }
        } errorHandler: { error in
          reply.resume(throwing: error)
        }
      }
      guard voiceSession == sessionId else {
        throw Exception(name: "E_WATCH_ENDED", description: "The Watch call ended.")
      }
      if keepAliveEngine?.isRunning == true {
        endStartBackgroundTask()
      }
    } catch {
      voiceEnded(sessionId, (error as? Exception)?.message ?? error.localizedDescription)
      throw error
    }
  }

  func voiceEnded(_ sessionId: String, _ reason: String?) {
    guard self.voiceSession == sessionId else { return }
    self.voiceSession = nil
    self.stopKeepAliveAudio()
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    self.endStartBackgroundTask()
    self.disconnect?.cancel()
    self.disconnect = nil
    var message: [String: Any] = ["kind": "voiceEnded", "sessionId": sessionId]
    message["reason"] = reason
    self.send(message)
  }

  func play(_ sessionId: String, _ base64: String) {
    guard self.voiceSession == sessionId,
          let pcm = Data(base64Encoded: base64), !pcm.isEmpty,
          let session = self.session, session.isReachable else { return }
    // Keep each WatchConnectivity binary packet well below the ~65 KB payload ceiling.
    let maxChunkBytes = 12_288
    var offset = 0
    while offset < pcm.count {
      let end = min(offset + maxChunkBytes, pcm.count)
      let slice = offset == 0 && end == pcm.count ? pcm : Data(pcm[offset..<end])
      self.outputSequence &+= 1
      let packet = WatchAudioPacket(kind: .output, sessionId: sessionId, sampleRate: self.outputRate, sequence: self.outputSequence, pcm: slice)
      if let data = packet.data() {
        sendOutputPacket(data, over: session, sessionId: sessionId)
      }
      offset = end
    }
  }

  func flush(_ sessionId: String) {
    guard self.voiceSession == sessionId, let session = self.session, session.isReachable else { return }
    self.outputSequence &+= 1
    let packet = WatchAudioPacket(kind: .flush, sessionId: sessionId, sampleRate: self.outputRate, sequence: self.outputSequence, pcm: Data())
    if let data = packet.data() { session.sendMessageData(data, replyHandler: nil, errorHandler: nil) }
  }

  func rtcStart(_ sessionId: String) async throws -> String {
    self.rtc?.close()
    self.rtc = nil
    try await voiceStarted(sessionId, 24_000, 24_000)
    let peer = WatchRTCPeer(
      sessionId: sessionId,
      onMessage: { [weak self] message in
        Task { @MainActor in self?.emit?("rtcMessage", ["sessionId": sessionId, "message": message]) }
      },
      onState: { [weak self] state in
        Task { @MainActor in self?.emit?("rtcState", ["sessionId": sessionId, "state": state]) }
      },
      onPlayout: { [weak self] pcm in
        Task { @MainActor in self?.sendRtcAudio(sessionId: sessionId, pcm: pcm) }
      },
      onLevel: { [weak self] mic, output in
        Task { @MainActor in
          guard let self, Date().timeIntervalSince(self.lastRtcLevel) >= 0.1 else { return }
          self.lastRtcLevel = Date()
          self.emit?("rtcLevel", ["sessionId": sessionId, "mic": mic, "output": output])
        }
      },
      onInterrupt: { [weak self] in
        Task { @MainActor in self?.emit?("rtcInterrupted", ["sessionId": sessionId, "failed": false]) }
      }
    )
    self.rtc = peer
    do {
      return try await peer.offer()
    } catch {
      peer.close()
      guard self.voiceSession == sessionId else { throw error }
      self.rtc = nil
      self.voiceSession = nil
      self.stopKeepAliveAudio()
      try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
      self.send(["kind": "voiceEnded", "sessionId": sessionId, "reason": "The Watch voice connection could not start."])
      throw Exception(name: "E_WATCH_RTC", description: "The Watch voice connection could not be created.")
    }
  }

  func rtcAnswer(_ sessionId: String, _ sdp: String) async throws {
    guard self.rtc?.sessionId == sessionId else {
      throw Exception(name: "E_WATCH_RTC", description: "That Watch voice session ended.")
    }
    do {
      try await self.rtc?.answer(sdp)
    } catch {
      throw Exception(name: "E_WATCH_RTC", description: "The Watch voice answer could not be connected.")
    }
  }

  func rtcSend(_ sessionId: String, _ message: String) {
    guard self.rtc?.sessionId == sessionId else { return }
    _ = self.rtc?.send(message)
  }

  func rtcInput(_ sessionId: String, _ enabled: Bool) {
    guard self.rtc?.sessionId == sessionId else { return }
    self.rtc?.setInput(enabled)
  }

  func rtcFlush(_ sessionId: String) {
    guard self.rtc?.sessionId == sessionId else { return }
    self.rtc?.flush()
    self.flushAudio(sessionId: sessionId)
  }

  func rtcEnd(_ sessionId: String) {
    guard self.voiceSession == sessionId else { return }
    self.rtc?.close()
    self.rtc = nil
    self.voiceSession = nil
    self.stopKeepAliveAudio()
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    self.endStartBackgroundTask()
    self.disconnect?.cancel()
    self.disconnect = nil
    self.send(["kind": "voiceEnded", "sessionId": sessionId])
  }

  private func send(_ message: [String: Any]) {
    guard let session else { return }
    if session.isReachable {
      session.sendMessage(message, replyHandler: nil, errorHandler: nil)
    }
  }

  /// A silent running engine keeps iOS from suspending the Watch audio bridge between packets.
  private func startKeepAliveAudio() throws {
    if keepAliveEngine?.isRunning == true { return }
    stopKeepAliveAudio()
    guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800) else {
      throw NSError(domain: "BotkinsWatch", code: 1)
    }
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    player.volume = 0
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: format)
    buffer.frameLength = 4_800
    engine.prepare()
    try engine.start()
    player.scheduleBuffer(buffer, at: nil, options: [.loops], completionHandler: nil)
    player.play()
    keepAliveEngine = engine
    keepAlivePlayer = player
  }

  private func stopKeepAliveAudio() {
    keepAlivePlayer?.stop()
    keepAliveEngine?.stop()
    keepAlivePlayer = nil
    keepAliveEngine = nil
  }

  private func sendRtcAudio(sessionId: String, pcm: Data) {
    guard voiceSession == sessionId, let session, session.isReachable else { return }
    outputSequence &+= 1
    let packet = WatchAudioPacket(kind: .output, sessionId: sessionId, sampleRate: 24_000, sequence: outputSequence, pcm: pcm)
    if let data = packet.data() {
      sendOutputPacket(data, over: session, sessionId: sessionId)
    }
  }

  private func sendOutputPacket(_ data: Data, over session: WCSession, sessionId: String) {
    session.sendMessageData(data, replyHandler: nil) { [weak self] error in
      // Live audio cannot be replayed. Drop individual frames lost during a wrist transition.
      if let code = (error as? WCError)?.code, code == .notReachable || code == .deliveryFailed { return }
      Task { @MainActor in
        guard let self, self.voiceSession == sessionId else { return }
        let event = self.rtc?.sessionId == sessionId ? "rtcInterrupted" : "interrupted"
        self.emit?(event, ["sessionId": sessionId, "began": true, "failed": true,
                           "problem": "Audio could not reach the Watch. " + error.localizedDescription])
      }
    }
  }

  private func flushAudio(sessionId: String) {
    guard voiceSession == sessionId, let session, session.isReachable else { return }
    outputSequence &+= 1
    let packet = WatchAudioPacket(kind: .flush, sessionId: sessionId, sampleRate: outputRate, sequence: outputSequence, pcm: Data())
    if let data = packet.data() { session.sendMessageData(data, replyHandler: nil, errorHandler: nil) }
  }

  private func tellReachability(_ session: WCSession) {
    let reachable = session.isReachable
    emit?("reachability", [
      "reachable": reachable,
      "paired": session.isPaired,
      "installed": session.isWatchAppInstalled,
    ])
    if !reachable { cacheLatestSnapshot(session) }
    if reachable || !session.isPaired || !session.isWatchAppInstalled {
      disconnect?.cancel()
      disconnect = nil
      return
    }
    // iPhone reachability describes interactive delivery to the Watch. Its microphone can
    // still be live. Only end after a full minute with neither reachability nor call audio.
    guard let id = voiceSession, disconnect == nil else { return }
    lastContact = .now
    disconnect = Task { @MainActor [weak self] in
      while let self, self.voiceSession == id, !Task.isCancelled {
        let deadline = self.lastContact.advanced(by: .seconds(60))
        try? await Task.sleep(until: deadline, clock: .continuous)
        guard !Task.isCancelled, self.voiceSession == id else { return }
        if session.isReachable {
          self.tellReachability(session)
          return
        }
        if self.lastContact.duration(to: .now) < .seconds(60) { continue }
        let event = self.rtc?.sessionId == id ? "rtcInterrupted" : "interrupted"
        let reason = "The Watch and iPhone lost their connection."
        self.emit?(event, ["sessionId": id, "began": true, "failed": true, "problem": reason])
        self.rtc?.close()
        self.rtc = nil
        self.voiceEnded(id, reason)
        return
      }
    }
  }

  // MARK: WCSessionDelegate

  nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    if error == nil && activationState == .activated { Task { @MainActor in tellReachability(session) } }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in tellReachability(session) }
  }

  nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
    Task { @MainActor in tellReachability(session) }
  }

  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

  nonisolated func sessionDidDeactivate(_ session: WCSession) {
    session.activate()
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    Task { @MainActor in accept(message) }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
    if message["kind"] as? String == "face", let head = message["head"] as? String {
      replyHandler(Self.faceFiles(head))
      return
    }
    Task { @MainActor in
      if message["kind"] as? String == "messageStatus", let id = message["requestId"] as? String {
        replyHandler(messages.status(id) ?? [:])
        return
      }
      if message["command"] as? String == "sendMessage" {
        guard let id = message["requestId"] as? String, UUID(uuidString: id) != nil,
              let text = message["text"] as? String, (1...1500).contains(text.utf16.count),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !text.contains("\0"),
              let bot = message["botId"] as? String, (1...200).contains(bot.utf16.count),
              let computer = message["computerId"] as? String, (1...200).contains(computer.utf16.count),
              message["chatId"] == nil || (1...200).contains((message["chatId"] as? String)?.utf16.count ?? 0)
        else {
          replyHandler(["problem": "Check your message and try again."])
          return
        }
        if let known = messages.status(id) {
          replyHandler(known)
          return
        }
        // A cold launch, sync and send can outlive the interactive WCSession reply.
        // Older Watches expect the final result in that same reply.
        let separate = message["separateResult"] as? Bool == true
        let deliver: ([String: Any]) -> Void
        if separate {
          deliver = { [weak self] receipt in self?.sendReceipt(receipt) }
        } else {
          deliver = replyHandler
        }
        guard messages.begin(id, deliver: deliver) else {
          replyHandler(["problem": "Please wait for the other messages to send."])
          return
        }
        beginStartBackgroundTask()
        if separate { replyHandler(["pending": id]) }
        messageTimeouts[id] = Task { @MainActor [weak self] in
          try? await Task.sleep(for: Self.launchLimit)
          guard !Task.isCancelled, let self else { return }
          // Drop commands still awaiting JS boot. Allow an already dispatched RPC to finish.
          if separate && !self.pendingCommands.contains(where: { ($0["command"] as? [String: Any])?["requestId"] as? String == id }) {
            try? await Task.sleep(for: Self.resultLimit - Self.launchLimit)
            guard !Task.isCancelled else { return }
          }
          self.messageResult(id, chatId: nil, problem: "Check the chat before trying again.")
        }
        var command: [String: Any] = [
          "command": "sendMessage", "text": text, "requestId": id, "computerId": computer, "botId": bot,
        ]
        command["chatId"] = message["chatId"]
        dispatchCommand(["command": command])
        return
      }
      accept(message)
      replyHandler(["accepted": true])
    }
  }

  func messageResult(_ id: String, chatId: String?, problem: String?) {
    messageTimeouts.removeValue(forKey: id)?.cancel()
    pendingCommands.removeAll { ($0["command"] as? [String: Any])?["requestId"] as? String == id }
    messages.finish(id, chatId: chatId, problem: problem)
  }

  /// Only the receipt may be delivered later. Never queue a send or a draft for replay.
  private func sendReceipt(_ receipt: [String: Any]) {
    guard let session, session.activationState == .activated, session.isWatchAppInstalled else { return }
    if session.isReachable {
      session.sendMessage(receipt, replyHandler: { _ in }) { _ in
        if session.activationState == .activated && session.isWatchAppInstalled {
          session.transferUserInfo(receipt)
        }
      }
    } else {
      session.transferUserInfo(receipt)
    }
  }

  // Marketplace art is content-addressed. Answer once per head, outside the chat snapshot
  // budget. Only the eyeless WebPs and their drawing instructions travel to the Watch.
  private nonisolated static func faceFiles(_ id: String) -> [String: Data] {
    guard id.hasPrefix("face-"), id.count == 69, id.dropFirst(5).allSatisfy({ $0.isASCII && $0.isHexDigit }),
          let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return [:] }
    let folder = docs.appendingPathComponent("downloaded-faces").appendingPathComponent(id)
    var files = [String: Data]()
    var remaining = 56 * 1024
    for file in ["manifest.json", "original.webp", "shell.webp", "accent.webp", "paper.webp", "shade.webp", "rest.webp"] {
      guard let data = try? Data(contentsOf: folder.appendingPathComponent(file)) else { continue }
      remaining -= data.count
      if remaining < 0 { return [:] }
      files[file] = data
    }
    return files
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    Task { @MainActor in accept(userInfo) }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    Task { @MainActor in accept(applicationContext) }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
    Task { @MainActor in receiveAudio(messageData) }
  }

  private func receiveAudio(_ messageData: Data) {
    guard let packet = WatchAudioPacket.decode(messageData),
          packet.kind == .input,
          packet.sessionId == voiceSession,
          packet.sequence > inputSequence else { return }
    inputSequence = packet.sequence
    if disconnect != nil { lastContact = .now }
    if rtc?.sessionId == packet.sessionId {
      rtc?.input(packet.pcm)
      return
    }
    emit?("frame", [
      "sessionId": packet.sessionId,
      "sequence": Int(packet.sequence),
      "data": packet.pcm.base64EncodedString(),
      "level": packet.pcm.pcmLevel,
    ])
  }

  private func accept(_ message: [String: Any]) {
    if message["kind"] as? String == "outputLevel" {
      if let id = message["sessionId"] as? String, let level = message["level"] as? Double, id == voiceSession {
        emit?("output", ["sessionId": id, "level": max(0, min(level, 1))])
      }
      return
    }
    if message["kind"] as? String == "audioInterrupted" {
      if let id = message["sessionId"] as? String, id == voiceSession {
        if rtc?.sessionId == id {
          if message["failed"] as? Bool == true { emit?("rtcInterrupted", message) }
        } else {
          emit?("interrupted", message)
        }
      }
      return
    }
    guard let command = message["command"] as? String, command != "sendMessage" else { return }
    if command == "endVoice", let id = message["sessionId"] as? String, id != voiceSession { return }
    var value: [String: Any] = ["command": command]
    if let flag = message["value"] as? Bool { value["value"] = flag }
    if message["fresh"] as? Bool == true { value["fresh"] = true }
    if let chat = message["chatId"] as? String, !chat.isEmpty, chat.count <= 200 { value["chatId"] = chat }
    if command == "openOnPhone", let request = message["requestId"] as? String, !request.isEmpty, request.count <= 200 { value["requestId"] = request }
    if command == "refresh" {
      value["computerId"] = message["computerId"] as? String
      value["botId"] = message["botId"] as? String
    }
    var event: [String: Any] = ["command": value]
    if let revision = message["revision"] as? NSNumber { event["revision"] = revision.int64Value }
    if let sessionId = message["sessionId"] as? String, sessionId.count <= 200 { event["sessionId"] = sessionId }
    if command == "startVoice" || command == "refresh" {
      beginStartBackgroundTask()
    }
    dispatchCommand(event)
  }

  private func dispatchCommand(_ event: [String: Any]) {
    if let emit {
      emit("command", event)
    } else {
      if pendingCommands.count >= 8 { pendingCommands.removeFirst() }
      pendingCommands.append(event)
    }
  }
}

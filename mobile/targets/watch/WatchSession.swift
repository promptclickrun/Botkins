import AVFAudio
import Combine
import Foundation
import WatchConnectivity
import WidgetKit

@MainActor
final class WatchSession: NSObject, ObservableObject, WCSessionDelegate {
  private static let snapshotCacheKey = "botkins.watch.snapshot.v1"
  private static let connectGraceSeconds: Double = 5.0

  @Published private(set) var snapshot = WatchSnapshot.empty
  @Published private(set) var reachable = false
  @Published private(set) var paired = false
  @Published private(set) var connecting = true
  @Published private(set) var issue: String?
  @Published private(set) var localVoice: WatchVoice?
  @Published private(set) var thread: WatchThread?
  private var requestedArt = Set<String>()
  private var savedDraft: WatchThread?
  private var messageTimeout: Task<Void, Never>?

  @Published private(set) var audioPaused = false
  private var activated = false
  private var pendingRefresh = false
  private var connectGrace: Task<Void, Never>?
  private var pendingVoiceStart: (chatId: String?, task: Task<Void, Never>)?
  private var resuming: Task<Void, Never>?
  private var engine: WatchVoiceEngine?
  private var interruptibleAttempt: UUID?
  private var inputSequence: UInt32 = 0
  private var outputSequence: UInt32 = 0
  private var activeSessionId: String?
  private var activeRates: (input: Int, output: Int)?
  private var lastLevelAt = Date.distantPast
  private var lastSentOutputActive = false
  private var disconnect: Task<Void, Never>?
  private var mediaServicesLost = false
  private var mediaServicesResetCount: UInt64 = 0
  private var mediaResetWait: (id: UUID, task: Task<Void, Never>)?
  private nonisolated(unsafe) var mediaObservers: [NSObjectProtocol] = []

  var voice: WatchVoice { localVoice ?? snapshot.voice }

  override init() {
    super.init()
    if let cached = Self.loadCachedSnapshot() {
      snapshot = cached
      publishIdentity()
    }
    let center = NotificationCenter.default
    mediaObservers = [
      center.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: nil, queue: nil) { [weak self] _ in
        Task { @MainActor in self?.handleMediaServicesLost() }
      },
      center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
        Task { @MainActor in self?.handleMediaServicesReset() }
      },
    ]
    if WCSession.isSupported() {
      beginConnectGrace()
      WCSession.default.delegate = self
      WCSession.default.activate()
    } else {
      connecting = false
      issue = "Watch communication is unavailable."
    }
  }

  deinit {
    for observer in mediaObservers {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  private static func loadCachedSnapshot() -> WatchSnapshot? {
    guard let data = UserDefaults.standard.data(forKey: snapshotCacheKey),
          let decoded = try? JSONDecoder().decode(WatchSnapshot.self, from: data),
          decoded.version == watchProtocolVersion,
          decoded.bot != nil else { return nil }
    // Use revision 0 on the cold-restored disk copy so the first live snapshot from the iPhone
    // always updates it while preserving the cached Botkin if the iPhone is still hydrating.
    return decoded.withIdleVoice(revision: 0)
  }

  private static func saveCachedSnapshot(_ snapshot: WatchSnapshot) {
    guard snapshot.bot != nil,
          let data = try? JSONEncoder().encode(snapshot.withIdleVoice()) else { return }
    UserDefaults.standard.set(data, forKey: snapshotCacheKey)
  }

  private static func clearCachedSnapshot() {
    UserDefaults.standard.removeObject(forKey: snapshotCacheKey)
  }

  private func beginConnectGrace() {
    guard !reachable else {
      connecting = false
      return
    }
    connecting = true
    connectGrace?.cancel()
    connectGrace = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(Self.connectGraceSeconds))
      guard !Task.isCancelled, let self else { return }
      self.connectGrace = nil
      if !self.reachable { self.connecting = false }
    }
  }

  func handleSceneActive() {
    guard WCSession.isSupported() else { return }
    requestedArt.removeAll()
    pendingRefresh = true
    let session = WCSession.default
    if session.activationState == .activated {
      activated = true
      updateReachability(session)
    } else {
      activated = false
      reachable = false
      session.activate()
    }
    if !reachable { beginConnectGrace() }
  }

  private func publishIdentity() {
    if WatchIdentity.replace(with: snapshot.bot.map { WatchIdentity(name: $0.name, look: $0.look) }) {
      WidgetCenter.shared.reloadAllTimelines()
    }
  }

  func fetchArt(for bot: WatchBot? = nil) {
    guard reachable else { return }
    let heads = [bot?.look.head, snapshot.bot?.look.head, snapshot.botFor(snapshot.chat?.botId)?.look.head, thread?.bot.look.head]
    for head in heads.compactMap({ $0 }) where head.hasPrefix("face-") {
      guard FaceLibrary.shared.art(for: head) == nil, requestedArt.insert(head).inserted else { continue }
      WCSession.default.sendMessage(["kind": "face", "head": head], replyHandler: { [weak self] reply in
        guard let files = reply as? [String: Data] else { return }
        Task { @MainActor in
          guard let self, self.snapshot.bot != nil, FaceLibrary.shared.install(files, for: head) else { return }
          if self.snapshot.bot?.look.head == head { WidgetCenter.shared.reloadAllTimelines() }
        }
      }, errorHandler: nil)
    }
  }

  func refresh(silent: Bool = false) {
    guard activated && reachable else {
      pendingRefresh = true
      if !silent && !connecting {
        // Let the inline status indicator show "Phone unavailable" without popping a voice alert.
      }
      return
    }
    pendingRefresh = false
    var request = thread?.target ?? [:]
    request["command"] = "refresh"
    send(request, silent: silent)
  }

  func openChat(bot: WatchBot, chatId: String?, dictate: Bool = false) {
    guard let computer = snapshot.computer, thread?.sending != true else { return }
    if let savedDraft, savedDraft.computerId == computer.id, savedDraft.bot.id == bot.id, savedDraft.chatId == chatId {
      thread = savedDraft
      self.savedDraft = nil
    } else if thread?.chatId != chatId || thread?.bot.id != bot.id {
      thread = WatchThread(computerId: computer.id, bot: bot, chatId: chatId)
    }
    if dictate { thread?.compose(dictation: true) }
    fetchArt()
    refresh(silent: true)
  }

  func closeChat() {
    guard let thread, !thread.sending else { return }
    if !thread.draft.isEmpty { savedDraft = thread }
    self.thread = nil
    refresh(silent: true)
  }

  func sendMessage(_ thread: WatchThread) {
    guard self.thread === thread, thread.canSend else { return }
    guard activated, WCSession.default.isReachable, snapshot.computer?.id == thread.computerId else {
      thread.composing = true
      thread.problem = "Reconnect your iPhone to send."
      return
    }
    guard let request = thread.beginSend(), let id = thread.requestId else { return }
    messageTimeout?.cancel()
    messageTimeout = Task { @MainActor [weak self, weak thread] in
      // Ask for a missed receipt before exposing a manual retry. No message text
      // is sent by the query, even when the original acknowledgement was lost.
      try? await Task.sleep(for: .seconds(20))
      guard !Task.isCancelled, let self, let thread, self.thread === thread, thread.requestId == id else { return }
      self.checkMessageStatus()
      try? await Task.sleep(for: .seconds(10))
      if !Task.isCancelled && self.thread === thread { thread.unconfirmed(id) }
    }
    WCSession.default.sendMessage(request, replyHandler: { [weak self] reply in
      Task { @MainActor in self?.receiveResult(reply, for: id) }
    }, errorHandler: { [weak self] _ in
      // Delivery of the acknowledgement can fail even though the phone has the message.
      Task { @MainActor in
        guard let self, self.thread?.requestId == id else { return }
        self.checkMessageStatus()
      }
    })
  }

  private func checkMessageStatus() {
    guard activated, reachable, let id = thread?.requestId else { return }
    WCSession.default.sendMessage(["kind": "messageStatus", "requestId": id], replyHandler: { [weak self] reply in
      guard (reply["requestId"] as? String) == id else { return }
      Task { @MainActor in self?.receiveResult(reply, for: id) }
    }, errorHandler: nil)
  }

  private func receiveResult(_ result: [String: Any], for id: String) {
    let target = thread?.requestId == id ? thread : savedDraft
    guard let target, target.finishSend(result, for: id) else { return }
    if target === thread {
      messageTimeout?.cancel()
      messageTimeout = nil
      refresh(silent: true)
    }
  }

  func openOnPhone() {
    guard let chat = snapshot.chat else { return }
    var message = ["command": "openOnPhone", "chatId": chat.id]
    if let requestId = chat.requestId { message["requestId"] = requestId }
    send(message)
  }

  /// `chatId`: talk in a session picked on the Watch. Neither: a new chat with the primary Botkin.
  func startVoice(chatId: String? = nil) {
    issue = nil
    cancelPendingVoiceStart()
    Task { [weak self] in
      guard await AVAudioApplication.requestRecordPermission() else {
        self?.issue = "Allow microphone access to talk on your Watch."
        return
      }
      guard let self else { return }
      self.localVoice = WatchVoice(
        status: "connecting",
        sessionId: nil,
        chatId: chatId,
        muted: false,
        push: self.snapshot.voice.push,
        problem: nil,
        level: 0
      )
      if self.activated && self.reachable {
        self.sendStartVoiceCommand(chatId: chatId)
      } else if self.connecting || !self.activated {
        // WatchConnectivity is still activating/waking the iPhone; hold the start command briefly
        // and send it as soon as reachability comes up.
        let waitTask = Task { @MainActor [weak self] in
          try? await Task.sleep(for: .seconds(Self.connectGraceSeconds))
          guard !Task.isCancelled, let self, self.pendingVoiceStart != nil else { return }
          self.pendingVoiceStart = nil
          if self.activated && self.reachable {
            self.sendStartVoiceCommand(chatId: chatId)
          } else {
            if self.activeSessionId == nil, self.localVoice?.status == "connecting" {
              self.localVoice = nil
            }
            self.issue = "Phone unavailable"
          }
        }
        self.pendingVoiceStart = (chatId, waitTask)
      } else {
        if self.activeSessionId == nil, self.localVoice?.status == "connecting" {
          self.localVoice = nil
        }
        self.issue = "Phone unavailable"
      }
    }
  }

  private func cancelPendingVoiceStart() {
    pendingVoiceStart?.task.cancel()
    pendingVoiceStart = nil
  }

  private func sendStartVoiceCommand(chatId: String?) {
    var command: [String: Any] = ["command": "startVoice"]
    if let chatId { command["chatId"] = chatId } else { command["fresh"] = true }
    send(command, onFailure: { [weak self] in
      if self?.activeSessionId == nil, self?.localVoice?.status == "connecting" {
        self?.localVoice = nil
      }
    })
  }

  func mute(_ value: Bool) {
    send(["command": "mute", "value": value])
  }

  func interrupt() {
    engine?.flush()
    send(["command": "interrupt"])
  }

  func talkDown() {
    engine?.flush()
    send(["command": "press"])
  }

  func talkUp() {
    send(["command": "release"])
  }

  func endVoice() {
    cancelPendingVoiceStart()
    let ended = activeSessionId
    send(["command": "endVoice"], silent: true) {
      // Never queue an unscoped control. This hangup belongs only to the old call.
      guard let ended, WCSession.default.activationState == .activated else { return }
      WCSession.default.transferUserInfo(["command": "endVoice", "sessionId": ended])
    }
    stopAudio(nil)
  }

  private func send(_ message: [String: Any], silent: Bool = false, onFailure: (() -> Void)? = nil) {
    guard activated && reachable else {
      if !silent { issue = "Phone unavailable" }
      onFailure?()
      return
    }
    var envelope = message
    envelope["revision"] = snapshot.revision
    if let activeSessionId { envelope["sessionId"] = activeSessionId }
    // Passing a replyHandler makes WatchConnectivity wake a suspended iPhone companion app
    // reliably and hold the delivery until the iPhone's WCSessionDelegate processes the message.
    WCSession.default.sendMessage(envelope, replyHandler: { _ in }) { [weak self] _ in
      Task { @MainActor in
        if !silent { self?.issue = "Phone unavailable" }
        onFailure?()
      }
    }
  }

  private func acceptSnapshot(_ value: Any?) {
    guard let text = value as? String, let data = text.data(using: .utf8) else { return }
    guard let decoded = try? JSONDecoder().decode(WatchSnapshot.self, from: data) else { return }
    if decoded.version != watchProtocolVersion {
      issue = "Update Botkins on your phone or Watch"
      return
    }
    guard decoded.revision >= snapshot.revision else { return }
    let next = decoded.mergingHydrated(from: snapshot)
    if next.computer?.id != snapshot.computer?.id || next.bot == nil {
      thread = nil
      savedDraft = nil
    } else if next.hydrating == false {
      if let thread, next.botFor(thread.bot.id) == nil { self.thread = nil }
      if let savedDraft, next.botFor(savedDraft.bot.id) == nil { self.savedDraft = nil }
    }
    if thread == nil {
      messageTimeout?.cancel()
      messageTimeout = nil
    }
    snapshot = next
    if next.bot != nil {
      Self.saveCachedSnapshot(next)
    } else {
      Self.clearCachedSnapshot()
    }
    publishIdentity()
    fetchArt()
    issue = nil
    if !next.voice.active, activeSessionId != nil {
      stopAudio(next.voice.problem)
    }
    if localVoice?.status == "ended", let ended = localVoice?.sessionId, next.voice.sessionId == ended {
      // A delayed snapshot must not resurrect a call we hung up while unreachable.
      return
    }
    if activeSessionId != nil, activeSessionId == next.voice.sessionId {
      localVoice = next.voice
    } else if next.voice.status == "idle" && localVoice?.status == "connecting" && next.voice.problem == nil {
      // Keep optimistic connecting state while the phone finishes waking and syncing before
      // startWatchVoice() publishes its own connecting/active state.
    } else if !next.voice.active || activeSessionId != next.voice.sessionId {
      localVoice = nil
    }
  }

  private func accept(_ message: [String: Any]) {
    if let text = message["snapshot"] { acceptSnapshot(text) }
    switch message["kind"] as? String {
    case "messageResult":
      if let id = message["requestId"] as? String { receiveResult(message, for: id) }
    case "clear":
      cancelPendingVoiceStart()
      stopAudio(nil)
      activeSessionId = nil
      localVoice = nil
      Self.clearCachedSnapshot()
      messageTimeout?.cancel()
      messageTimeout = nil
      thread = nil
      savedDraft = nil
      snapshot = .empty
      publishIdentity()
    case "voiceStarted":
      // Older iPhones send a one-way request.
      Task {
        let response = await startAudio(message)
        if let reason = response["problem"] as? String, let id = message["sessionId"] as? String {
          send(["kind": "audioInterrupted", "sessionId": id, "failed": true, "problem": reason])
        }
      }
    case "voiceEnded":
      guard activeSessionId == message["sessionId"] as? String else { return }
      stopAudio(message["reason"] as? String)
    default:
      break
    }
  }

  private func startAudio(_ message: [String: Any]) async -> [String: Any] {
    guard let id = message["sessionId"] as? String,
          let inputRate = message["inputRate"] as? Int, inputRate > 0,
          let outputRate = message["outputRate"] as? Int, outputRate > 0 else {
      return ["problem": "The Watch received an invalid microphone request."]
    }
    if engine != nil || activeSessionId != nil { stopAudio(nil) }
    activeSessionId = id
    activeRates = (inputRate, outputRate)
    inputSequence = 0
    outputSequence = 0
    if mediaServicesLost {
      await waitForMediaServicesReset(timeout: .milliseconds(2500))
      guard activeSessionId == id, !Task.isCancelled else {
        return ["sessionId": id, "problem": "The Watch call ended."]
      }
    }
    let retryDelays: [Duration] = [.milliseconds(1200), .milliseconds(1800), .milliseconds(2500)]
    for retryIndex in 0...retryDelays.count {
      let attempt = UUID()
      let engine = makeEngine(sessionId: id, attempt: attempt)
      self.engine = engine
      var stage = "configuring audio"
      do {
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default)
        stage = "activating audio"
        try await WatchVoiceEngine.activate()
        guard self.engine === engine else { throw CancellationError() }
        stage = "starting the microphone"
        try engine.start(inputRate: inputRate, outputRate: outputRate)
        interruptibleAttempt = attempt
        localVoice = WatchVoice(
          status: snapshot.voice.sessionId == id ? snapshot.voice.status : "connecting",
          sessionId: id,
          chatId: snapshot.voice.chatId,
          muted: snapshot.voice.muted,
          push: snapshot.voice.push,
          problem: nil,
          level: 0
        )
        return ["sessionId": id, "microphoneReady": true]
      } catch {
        guard self.engine === engine else { return ["sessionId": id, "problem": "The Watch call ended."] }
        let cause = error as NSError
        if cause.watchAudioServiceReset && retryIndex < retryDelays.count {
          // Dispose the orphaned graph without poking a dead audio daemon, then wait for
          // mediaServicesWereResetNotification (or bounded backoff) before retrying.
          engine.stop(deactivateSession: false)
          await waitForMediaServicesReset(timeout: retryDelays[retryIndex])
          guard self.engine === engine, !Task.isCancelled else {
            return ["sessionId": id, "problem": "The Watch call ended."]
          }
          continue
        }
        let reason = cause.watchAudioServiceReset
          ? "Watch audio service restarted while \(stage) (\(cause.code)). Try voice again."
          : "Watch microphone failed while \(stage). \(cause.localizedDescription)"
        stopAudio(reason, deactivateSession: !cause.watchAudioServiceReset)
        return ["sessionId": id, "problem": reason]
      }
    }
    return ["sessionId": id, "problem": "The Watch call ended."]
  }

  private func cancelMediaResetWait() {
    mediaResetWait?.task.cancel()
    mediaResetWait = nil
  }

  private func waitForMediaServicesReset(timeout: Duration) async {
    cancelMediaResetWait()
    let resetBefore = mediaServicesResetCount
    let waitId = UUID()
    let sleepTask = Task<Void, Never> {
      _ = try? await Task.sleep(for: timeout)
    }
    mediaResetWait = (waitId, sleepTask)
    await withTaskCancellationHandler {
      await sleepTask.value
    } onCancel: {
      sleepTask.cancel()
    }
    if mediaResetWait?.id == waitId { mediaResetWait = nil }
    if mediaServicesResetCount != resetBefore && !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(150))
    }
  }

  private func handleMediaServicesLost() {
    mediaServicesLost = true
    guard activeSessionId != nil, interruptibleAttempt != nil, let engine else { return }
    resuming?.cancel()
    resuming = nil
    audioPaused = true
    interruptibleAttempt = nil
    engine.stop(deactivateSession: false)
    self.engine = nil
  }

  private func handleMediaServicesReset() {
    mediaServicesLost = false
    mediaServicesResetCount &+= 1
    cancelMediaResetWait()
    guard let sessionId = activeSessionId, let rates = activeRates else { return }
    // Rebuild mid-call if media services reset during an active or lost-media call,
    // without interfering while startAudio() owns its own startup retry loop.
    if interruptibleAttempt != nil {
      resuming?.cancel()
      resuming = nil
      audioPaused = true
      interruptibleAttempt = nil
      engine?.stop(deactivateSession: false)
      engine = nil
    }
    guard audioPaused, engine == nil else { return }
    resuming?.cancel()
    resuming = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(150))
      guard let self, !Task.isCancelled, self.activeSessionId == sessionId, self.engine == nil else { return }
      let attempt = UUID()
      let engine = self.makeEngine(sessionId: sessionId, attempt: attempt)
      self.engine = engine
      do {
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default)
        try await WatchVoiceEngine.activate()
        guard !Task.isCancelled, self.engine === engine else { return }
        try engine.start(inputRate: rates.input, outputRate: rates.output)
        self.interruptibleAttempt = attempt
        self.audioPaused = false
      } catch {
        guard !Task.isCancelled, self.engine === engine else { return }
        let cause = error as NSError
        let reason = "Watch audio could not resume after media reset. " + error.localizedDescription
        self.send(["kind": "audioInterrupted", "sessionId": sessionId, "failed": true, "problem": reason])
        self.stopAudio(reason, deactivateSession: !cause.watchAudioServiceReset)
      }
    }
  }

  private func makeEngine(sessionId id: String, attempt: UUID) -> WatchVoiceEngine {
    WatchVoiceEngine(
      sendFrame: { [weak self] pcm, rate in
        Task { @MainActor in self?.sendAudio(pcm, rate: rate, sessionId: id) }
      },
      reportLevel: { [weak self] level in
        Task { @MainActor in self?.sendOutputLevel(level, sessionId: id) }
      },
      interrupted: { [weak self] began, shouldResume in
        Task { @MainActor in
          guard let self, self.interruptibleAttempt == attempt else { return }
          self.audioInterrupted(began, shouldResume: shouldResume, sessionId: id)
        }
      }
    )
  }

  private func stopAudio(_ reason: String?, deactivateSession: Bool = true) {
    disconnect?.cancel()
    disconnect = nil
    interruptibleAttempt = nil
    resuming?.cancel()
    resuming = nil
    audioPaused = false
    cancelMediaResetWait()
    engine?.stop(deactivateSession: deactivateSession)
    engine = nil
    let ended = reason ?? snapshot.voice.problem
    localVoice = WatchVoice(
      status: reason == nil && snapshot.voice.status == "idle" ? "idle" : "ended",
      sessionId: activeSessionId,
      chatId: snapshot.voice.chatId,
      muted: false,
      push: snapshot.voice.push,
      problem: ended,
      level: 0
    )
    activeSessionId = nil
    activeRates = nil
    inputSequence = 0
    outputSequence = 0
    lastSentOutputActive = false
  }

  private func sendAudio(_ pcm: Data, rate: UInt32, sessionId: String) {
    guard reachable, activeSessionId == sessionId else { return }
    inputSequence &+= 1
    let packet = WatchAudioPacket(kind: .input, sessionId: sessionId, sampleRate: rate, sequence: inputSequence, pcm: pcm)
    guard let data = packet.data() else { return }
    WCSession.default.sendMessageData(data, replyHandler: nil) { [weak self] error in
      Task { @MainActor in
        guard let self, self.activeSessionId == sessionId else { return }
        if let code = (error as? WCError)?.code, code == .notReachable || code == .deliveryFailed {
          if self.reachable && !WCSession.default.isReachable { self.updateReachability(.default) }
          return
        }
        let reason = "Watch audio could not reach the iPhone. " + error.localizedDescription
        self.send(["kind": "audioInterrupted", "sessionId": sessionId, "failed": true, "problem": reason])
        self.stopAudio(reason)
      }
    }
  }

  private func sendOutputLevel(_ level: Double, sessionId: String) {
    guard reachable, activeSessionId == sessionId else { return }
    let clamped = max(0, min(level, 1))
    let active = clamped > 0.02
    // Avoid spamming 0.0 level messages over WatchConnectivity while the speaker is idle; send one
    // trailing 0.0 immediately when playback drops to silence so the iPhone updates its status.
    if !active && !lastSentOutputActive { return }
    let now = Date()
    if active && lastSentOutputActive && now.timeIntervalSince(lastLevelAt) < 0.12 { return }
    lastLevelAt = now
    lastSentOutputActive = active
    let reported = active ? clamped : 0
    if let voice = localVoice ?? (snapshot.voice.sessionId == sessionId ? snapshot.voice : nil) {
      localVoice = WatchVoice(
        status: voice.status,
        sessionId: voice.sessionId,
        chatId: voice.chatId,
        muted: voice.muted,
        push: voice.push,
        problem: voice.problem,
        level: reported
      )
    }
    WCSession.default.sendMessage(
      ["kind": "outputLevel", "sessionId": sessionId, "level": reported],
      replyHandler: nil,
      errorHandler: nil
    )
  }

  private func audioInterrupted(_ began: Bool, shouldResume: Bool, sessionId: String) {
    guard activeSessionId == sessionId, let engine else { return }
    resuming?.cancel()
    if began {
      audioPaused = true
      engine.pause()
      return
    }
    guard audioPaused else { return }
    resuming = Task {
      do {
        guard shouldResume else {
          throw NSError(domain: "BotkinsWatchVoice", code: 4, userInfo: [
            NSLocalizedDescriptionKey: "watchOS did not release the audio route for this call."
          ])
        }
        try await WatchVoiceEngine.activate()
        guard !Task.isCancelled, self.engine === engine else { return }
        try engine.resume()
        audioPaused = false
      } catch {
        guard !Task.isCancelled, self.engine === engine else { return }
        let cause = error as NSError
        let reason = "Watch audio could not resume. " + error.localizedDescription
        send(["kind": "audioInterrupted", "sessionId": sessionId, "failed": true, "problem": reason])
        stopAudio(reason, deactivateSession: !cause.watchAudioServiceReset)
      }
    }
  }

  private func receiveAudio(_ data: Data) {
    guard let packet = WatchAudioPacket.decode(data),
          packet.sessionId == activeSessionId,
          packet.sequence > outputSequence else { return }
    outputSequence = packet.sequence
    if packet.kind == .flush {
      engine?.flush()
    } else if packet.kind == .output {
      engine?.play(packet.pcm)
    }
  }

  // WatchConnectivity delivers delegate callbacks on its own serial queue.
  nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    Task { @MainActor in
      activated = activationState == .activated
      accept(session.receivedApplicationContext)
      updateReachability(session)
      if let error {
        connecting = false
        issue = error.localizedDescription
      }
    }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in updateReachability(session) }
  }

  private func updateReachability(_ session: WCSession) {
    let wasReachable = reachable
    reachable = activated && session.isReachable
    paired = session.isCompanionAppInstalled
    if reachable {
      disconnect?.cancel()
      disconnect = nil
      checkMessageStatus()
      fetchArt()
      connectGrace?.cancel()
      connectGrace = nil
      connecting = false
      issue = nil
      if let waiting = pendingVoiceStart {
        pendingVoiceStart = nil
        waiting.task.cancel()
        sendStartVoiceCommand(chatId: waiting.chatId)
      }
      if pendingRefresh || !wasReachable || activeSessionId == nil {
        refresh(silent: true)
      }
      return
    }
    guard let id = activeSessionId, disconnect == nil else { return }
    // Keep the audio session active through wrist-down or a temporary radio handoff.
    disconnect = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(60))
      guard !Task.isCancelled, let self, self.activeSessionId == id else { return }
      if session.isReachable { self.updateReachability(session) }
      else { self.stopAudio("The Watch and iPhone lost their connection.") }
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    Task { @MainActor in accept(message) }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
    Task { @MainActor in
      if message["kind"] as? String == "voiceStarted" {
        replyHandler(await startAudio(message))
      } else {
        accept(message)
        replyHandler(["accepted": true])
      }
    }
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
}

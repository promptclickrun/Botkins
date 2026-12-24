// Watch-side microphone and playback. PCM stays in memory and is sent to the iPhone in short
// WatchConnectivity packets.
import AVFoundation
import Foundation

extension NSError {
  /// True when Core Audio or AVAudioSession reports that mediaserverd died or is resetting
  /// (MIG_SERVER_DIED -308, mediaServicesFailed 'msrv' 1836282486, expiredSession '!ses' 561210739).
  var watchAudioServiceReset: Bool {
    var current: NSError? = self
    var depth = 0
    while let error = current, depth < 4 {
      if error.domain == "com.apple.coreaudio.avfaudio" && error.code == Int(MIG_SERVER_DIED) {
        return true
      }
      if (error.domain == NSOSStatusErrorDomain || error.domain == "com.apple.coreaudio.avfaudio") && (
        error.code == AVAudioSession.ErrorCode.mediaServicesFailed.rawValue ||
        error.code == AVAudioSession.ErrorCode.expiredSession.rawValue
      ) {
        return true
      }
      current = error.userInfo[NSUnderlyingErrorKey] as? NSError
      depth += 1
    }
    return false
  }
}

final class WatchVoiceEngine {
  /// Bounded for memory only. A provider sends an answer faster than it plays, so a short queue would cut it.
  private static let maxQueuedPlaybackSeconds: Double = 180.0
  /// Sound given to the player should finish within this. If not, the player died without saying so.
  private static let stallSeconds: Double = 3.0
  private static let recoveryDelays: [Double] = [0, 0.5, 1, 2]
  private static let targetScheduledSeconds: Double = 0.40
  private static let builtInSpeakerEchoTail: TimeInterval = 0.65

  private let queue = DispatchQueue(label: "app.botkins.watch.voice")
  private let sendFrame: (Data, UInt32) -> Void
  private let reportLevel: (Double) -> Void
  private let interrupted: (Bool, Bool) -> Void
  private let trace: (String, Int?) -> Void
  private let failed: (String) -> Void
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var converter: AVAudioConverter?
  private var inputFormat: AVAudioFormat?
  private var outputFormat: AVAudioFormat?
  private var pending = Data()
  private var playbackQueue: [Data] = []
  private var playbackQueueBytes = 0
  private var scheduledFrames = 0
  /// Given to the player and not finished: played again if the engine has to be rebuilt.
  private var scheduled: [Data] = []
  private var progressAt = Date()
  private var watchingProgress = false
  private var rates: (input: Int, output: Int)?
  private var recovering = false
  private var lastHeard = Date.distantPast
  private var playbackGeneration: UInt64 = 0
  private var echoTailUntil = Date.distantPast
  private var observer: NSObjectProtocol?
  private var configurationObserver: NSObjectProtocol?
  private(set) var running = false

  init(
    sendFrame: @escaping (Data, UInt32) -> Void,
    reportLevel: @escaping (Double) -> Void,
    interrupted: @escaping (Bool, Bool) -> Void,
    trace: @escaping (String, Int?) -> Void,
    failed: @escaping (String) -> Void
  ) {
    self.sendFrame = sendFrame
    self.reportLevel = reportLevel
    self.interrupted = interrupted
    self.trace = trace
    self.failed = failed
  }

  static func activate() async throws {
    let audio = AVAudioSession.sharedInstance()
    guard try await audio.activate(options: []) else {
      throw NSError(domain: "BotkinsWatchVoice", code: 3, userInfo: [
        NSLocalizedDescriptionKey: "watchOS could not activate the audio route."
      ])
    }
  }

  func start(inputRate: Int, outputRate: Int) throws {
    try queue.sync {
      rates = (inputRate, outputRate)
      clearSoundLocked()
      echoTailUntil = .distantPast
      do { try buildLocked() } catch {
        rates = nil
        throw error
      }
      observer = NotificationCenter.default.addObserver(
        forName: AVAudioSession.interruptionNotification,
        object: nil,
        queue: nil
      ) { [weak self] note in
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        let value = raw.flatMap { AVAudioSession.InterruptionType(rawValue: $0) }
        guard let value else { return }
        let options = AVAudioSession.InterruptionOptions(rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
        self?.interrupted(value == .began, options.contains(.shouldResume))
      }
      running = true
    }
  }

  /// Makes and starts the engine for the route as it is now.
  private func buildLocked() throws {
    guard let rates else { throw CancellationError() }
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    // Do not enable VoiceProcessingIO on watchOS: setVoiceProcessingEnabled(true) crashes
    // mediaserverd (-308 / 'msrv') on Apple Watch, and live voice transports already gate
    // the Watch microphone while the Botkin speaks.
    engine.attach(player)
    guard
      let wire = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(rates.input), channels: 1, interleaved: true),
      let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(rates.output), channels: 1, interleaved: false)
    else { throw NSError(domain: "BotkinsWatchVoice", code: 1) }
    let source = engine.inputNode.outputFormat(forBus: 0)
    guard source.sampleRate > 0, source.channelCount > 0,
          let converter = AVAudioConverter(from: source, to: wire) else {
      throw NSError(domain: "BotkinsWatchVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "No usable microphone input is available."])
    }
    self.engine = engine
    self.player = player
    self.converter = converter
    self.inputFormat = wire
    self.outputFormat = output
    engine.connect(player, to: engine.mainMixerNode, format: output)
    engine.inputNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(source.sampleRate * 0.04), format: source) { [weak self] buffer, _ in
      self?.heard(buffer, source: source, wire: wire, converter: converter)
    }
    engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
      self?.played(buffer)
    }
    // A new route or sample rate stops the engine, and only this says so. Handled on our own queue:
    // an engine must not be let go of inside its own notification.
    configurationObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self, weak engine] _ in
      guard let self else { return }
      self.queue.async {
        guard self.running, let engine, self.engine === engine, !engine.isRunning else { return }
        self.recoverLocked("watch-engine-config")
      }
    }
    do {
      engine.prepare()
      try engine.start()
    } catch {
      dismantleLocked()
      throw error
    }
    player.play()
    progressAt = Date()
  }

  /// Lets go of the engine. What it had to play stays in `playbackQueue`.
  private func dismantleLocked() {
    if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
    configurationObserver = nil
    playbackGeneration &+= 1
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.mainMixerNode.removeTap(onBus: 0)
      player?.stop()
      engine.stop()
      engine.reset()
    }
    engine = nil
    player = nil
    converter = nil
    outputFormat = nil
    inputFormat = nil
    pending.removeAll()
    playbackQueue.insert(contentsOf: scheduled, at: 0)
    playbackQueueBytes = playbackQueue.reduce(0) { $0 + $1.count }
    scheduled.removeAll()
    scheduledFrames = 0
  }

  private func clearSoundLocked() {
    playbackGeneration &+= 1
    pending.removeAll()
    playbackQueue.removeAll()
    playbackQueueBytes = 0
    scheduled.removeAll()
    scheduledFrames = 0
  }

  /// The engine stopped, or no longer plays: a new one goes on with what was not heard yet.
  private func recoverLocked(_ why: String, attempt: Int = 0) {
    guard running, attempt > 0 || !recovering else { return }
    if attempt == 0 { trace(why, playbackQueueBytes + scheduledFrames * 2) }
    recovering = true
    dismantleLocked()
    let delay = Self.recoveryDelays[attempt]
    queue.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self, self.running, self.recovering else { return }
      do {
        try AVAudioSession.sharedInstance().setActive(true)
        try self.buildLocked()
        self.recovering = false
        self.trace("watch-engine-back", attempt)
        self.drainPlaybackQueueLocked()
      } catch {
        if attempt + 1 < Self.recoveryDelays.count {
          self.recoverLocked(why, attempt: attempt + 1)
        } else {
          self.recovering = false
          self.running = false
          self.trace("watch-engine-dead", (error as NSError).code)
          self.failed("The Watch's sound stopped and could not start again. " + error.localizedDescription)
        }
      }
    }
  }

  /// Sound that was given to the player and never finishes means it stopped without a word.
  private func watchProgressLocked() {
    guard !watchingProgress else { return }
    watchingProgress = true
    queue.asyncAfter(deadline: .now() + Self.stallSeconds) { [weak self] in
      guard let self else { return }
      self.watchingProgress = false
      guard self.running, !self.recovering, self.scheduledFrames > 0 else { return }
      if Date().timeIntervalSince(self.progressAt) >= Self.stallSeconds { self.recoverLocked("watch-player-stalled") }
      else { self.watchProgressLocked() }
    }
  }

  /// The route is another app's for now. What was not heard yet waits for `resume`.
  func pause() {
    queue.sync {
      running = false
      recovering = false
      dismantleLocked()
      echoTailUntil = .distantPast
    }
  }

  func resume() throws {
    try queue.sync {
      guard rates != nil else { throw CancellationError() }
      // The route may have changed meanwhile, so the old engine's formats can't be trusted.
      dismantleLocked()
      try buildLocked()
      running = true
      drainPlaybackQueueLocked()
    }
  }

  func play(_ data: Data) {
    queue.async { [self] in
      // Between two engines, or while paused, it waits its turn.
      guard let rates = self.rates, data.count >= 2 else { return }
      // Even-align PCM16 byte length.
      let aligned = data.count & ~1
      guard aligned > 0 else { return }
      let chunk = aligned == data.count ? data : data.prefix(aligned)
      let maxBytes = Int(Double(rates.output) * Self.maxQueuedPlaybackSeconds) * 2
      guard self.playbackQueueBytes + chunk.count <= maxBytes else {
        // Keep the beginning of an answer; the whole of it is in the chat.
        self.trace("watch-sound-refused", chunk.count)
        return
      }
      self.playbackQueue.append(chunk)
      self.playbackQueueBytes += chunk.count
      self.echoTailUntil = Date().addingTimeInterval(Self.builtInSpeakerEchoTail)
      self.drainPlaybackQueueLocked()
    }
  }

  func flush() {
    queue.async {
      guard self.rates != nil else { return }
      self.clearSoundLocked()
      if self.running, self.engine != nil {
        self.player?.stop()
        self.player?.play()
      }
      // User explicitly interrupted or pressed push-to-talk: open the mic immediately.
      self.echoTailUntil = .distantPast
    }
  }

  func stop(deactivateSession: Bool = true) {
    queue.sync { stopLocked(deactivateSession: deactivateSession) }
  }

  private func stopLocked(deactivateSession: Bool) {
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    running = false
    defer {
      if deactivateSession {
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
      }
    }
    rates = nil
    recovering = false
    dismantleLocked()
    clearSoundLocked()
    echoTailUntil = .distantPast
  }

  private func drainPlaybackQueueLocked() {
    guard running, !recovering, let engine, let player, let format = outputFormat else { return }
    guard engine.isRunning else {
      if !playbackQueue.isEmpty { recoverLocked("watch-engine-stopped") }
      return
    }
    let targetFrames = max(Int(format.sampleRate * Self.targetScheduledSeconds), 2048)
    let gen = playbackGeneration
    while !playbackQueue.isEmpty && scheduledFrames < targetFrames {
      let data = playbackQueue.removeFirst()
      playbackQueueBytes = max(0, playbackQueueBytes - data.count)
      let count = data.count / 2
      guard count > 0,
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
            let channel = buffer.floatChannelData?[0] else { continue }
      data.withUnsafeBytes { raw in
        let values = raw.bindMemory(to: Int16.self)
        for index in 0..<count { channel[index] = Float(Int16(littleEndian: values[index])) / 32768.0 }
      }
      buffer.frameLength = AVAudioFrameCount(count)
      if scheduledFrames == 0 { progressAt = Date() }
      scheduledFrames += count
      scheduled.append(data)
      player.scheduleBuffer(buffer) { [weak self] in
        guard let self else { return }
        self.queue.async {
          guard self.playbackGeneration == gen else { return }
          self.scheduledFrames = max(0, self.scheduledFrames - count)
          if !self.scheduled.isEmpty { self.scheduled.removeFirst() }
          self.progressAt = Date()
          self.drainPlaybackQueueLocked()
          if self.scheduledFrames == 0 && self.playbackQueue.isEmpty {
            self.echoTailUntil = Date().addingTimeInterval(Self.builtInSpeakerEchoTail)
          }
        }
      }
    }
    if scheduledFrames > 0 {
      if !player.isPlaying { player.play() }
      watchProgressLocked()
    }
  }

  private static func isUsingBuiltInSpeaker() -> Bool {
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    if outputs.isEmpty { return true }
    return outputs.allSatisfy { $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver }
  }

  private func shouldSuppressMicForSpeakerBleedLocked() -> Bool {
    guard Self.isUsingBuiltInSpeaker() else { return false }
    if scheduledFrames > 0 || !playbackQueue.isEmpty { return true }
    return Date() < echoTailUntil
  }

  private func heard(_ buffer: AVAudioPCMBuffer, source: AVAudioFormat, wire: AVAudioFormat, converter: AVAudioConverter) {
    guard buffer.frameLength > 0 else { return }
    let ratio = wire.sampleRate / source.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let output = AVAudioPCMBuffer(pcmFormat: wire, frameCapacity: capacity) else { return }
    var given = false
    var failure: NSError?
    converter.convert(to: output, error: &failure) { _, state in
      if given {
        state.pointee = .noDataNow
        return nil
      }
      given = true
      state.pointee = .haveData
      return buffer
    }
    guard failure == nil, output.frameLength > 0, let samples = output.int16ChannelData?[0] else { return }
    let bytes = Int(output.frameLength) * 2
    let data = Data(bytes: samples, count: bytes)
    queue.async {
      guard self.running else { return }
      // Watch's built-in speaker has no hardware AEC (VoiceProcessingIO crashes mediaserverd on
      // watchOS). Suppress uplink mic packets while the Watch speaker is playing and during its
      // short acoustic echo tail so speaker bleed cannot trigger false self-interruptions or
      // compete with downlink playback over WatchConnectivity Bluetooth.
      if self.shouldSuppressMicForSpeakerBleedLocked() {
        self.pending.removeAll(keepingCapacity: true)
        return
      }
      self.pending.append(data)
      let piece = Int(wire.sampleRate * 0.04) * 2
      while self.pending.count >= piece {
        let chunk = Data(self.pending.prefix(piece))
        self.pending.removeFirst(piece)
        self.sendFrame(chunk, UInt32(wire.sampleRate))
      }
    }
  }

  private func played(_ buffer: AVAudioPCMBuffer) {
    guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
    var sum: Float = 0
    for index in 0..<Int(buffer.frameLength) { sum += channel[index] * channel[index] }
    let level = min(1, Double((sum / Float(buffer.frameLength)).squareRoot()) * 4)
    reportLevel(level)
    // The first sound that really left the player, for the trace of an answer.
    guard level > 0.02 else { return }
    let now = Date()
    if now.timeIntervalSince(lastHeard) > 2 { trace("watch-heard", nil) }
    lastHeard = now
  }

}

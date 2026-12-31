// Two-way audio for live voice.
//
// One audio engine with the phone's voice processing on: the microphone is cleaned of the sound the
// speaker is making (so a bot does not hear itself and interrupt itself), and what arrives from the
// provider is queued on a player node. JavaScript gets the microphone as small pieces of 16-bit mono
// PCM at the rate it asked for, base64, and hands back PCM at its output rate to play.
//
//   start({ inputRate, outputRate, speaker })   asks for the microphone, then runs until stop()
//   play(base64)                                queues sound
//   flush()                                     drops what is queued and playing (the person spoke)
//   setMuted(bool), setSpeaker(bool), stop()
//   events: frame { data, level }, output { level }, interrupted { began }
//
// Talking by turns in a car uses the same engine with `turns: true`. It stays open for the whole talk:
// iOS stops an app behind the map that neither listens nor plays, and may not let it open the
// microphone again from there. The microphone and the reply are never used together, so there is no
// voice processing, which would also turn down everything the phone plays outside this engine.
//
//   hear({ turn, language, onDevice })          turns speech into words until hearStop() or hearCancel()
//   playFile(uri, rate)                         plays a sound file; false when something cut it off
//   events: heard { turn, text, final }, heardAll { turn, problem? }
import AVFoundation
import ExpoModulesCore
import Speech

struct DuplexOptions: Record {
  @Field var inputRate: Double = 16000
  @Field var outputRate: Double = 24000
  @Field var speaker: Bool = false
  @Field var turns: Bool = false
  @Field var foregroundOnly: Bool = false
}

struct HearOptions: Record {
  @Field var turn: Int = 0
  /// Empty: the phone's own language.
  @Field var language: String = ""
  @Field var onDevice: Bool = true
}

/// Where the microphone's sound goes while speech is turned into words. The tap runs on the audio thread.
private final class Ear {
  private let lock = NSLock()
  private var request: SFSpeechAudioBufferRecognitionRequest?

  func open(_ next: SFSpeechAudioBufferRecognitionRequest) {
    lock.lock()
    request = next
    lock.unlock()
  }

  /// Nothing is added to a request once it was closed.
  func close() {
    lock.lock()
    request?.endAudio()
    request = nil
    lock.unlock()
  }

  func take(_ buffer: AVAudioPCMBuffer) {
    lock.lock()
    request?.append(buffer)
    lock.unlock()
  }
}

public final class BotkinsAudioModule: Module {
  private let queue = DispatchQueue(label: "app.botkins.audio")
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var wireFormat: AVAudioFormat?
  private var playFormat: AVAudioFormat?
  private var options = DuplexOptions()
  private var muted = false
  private var running = false
  /// Microphone sound waiting to fill a piece of about 40 ms.
  private var held = Data()
  private var lastOutput = Date.distantPast
  /// When the engine was last started again after the hardware changed, to notice a loop.
  private var restarts: [Date] = []
  private var observers: [NSObjectProtocol] = []
  /// Talking by turns: a file's speed, the words of the turn that is open (0: none), and who waits for a file's end.
  private var pace: AVAudioUnitTimePitch?
  private let ear = Ear()
  private var hearing = 0
  private var recognizer: SFSpeechRecognizer?
  private var recognition: SFSpeechRecognitionTask?
  private var clips: [Int: (Bool) -> Void] = [:]
  private var lastClip = 0
  /// A phone call or Siri has the sound. The hardware may change under it; `resumeTurns` wires for what it finds.
  private var taken = false

  public func definition() -> ModuleDefinition {
    Name("BotkinsAudio")

    Events("frame", "output", "interrupted", "heard", "heardAll")

    AsyncFunction("start") { (options: DuplexOptions, promise: Promise) in
      self.askForMicrophone { allowed in
        guard allowed else {
          promise.reject("E_MICROPHONE", "Microphone access is off. Turn it on for Botkins in Settings.")
          return
        }
        self.queue.async {
          do {
            self.options = options
            try self.begin()
            promise.resolve(nil)
          } catch {
            self.end()
            promise.reject("E_AUDIO", "The microphone could not be started.")
          }
        }
      }
    }

    Function("play") { (base64: String) in
      guard let data = Data(base64Encoded: base64), !data.isEmpty else { return }
      self.queue.async { self.enqueue(data) }
    }

    Function("flush") {
      self.queue.async {
        guard let player = self.player, self.running else { return }
        // Stopping the node drops everything scheduled on it.
        player.stop()
        self.settleClips()
        if self.engine?.isRunning == true { player.play() }
      }
    }

    AsyncFunction("playFile") { (uri: String, rate: Double, promise: Promise) in
      self.queue.async {
        guard self.running, let playFormat = self.playFormat, self.engine?.isRunning == true else { return promise.resolve(false) }
        guard let url = URL(string: uri), let sound = Self.sound(of: url, as: playFormat) else {
          return promise.reject("E_FILE", "This phone couldn't play that sound.")
        }
        self.playClip(sound, rate: rate) { promise.resolve($0) }
      }
    }

    Function("hear") { (options: HearOptions) in
      self.queue.async { self.hear(options) }
    }

    /// No more sound: the last words still come, then `heardAll`.
    Function("hearStop") {
      self.queue.async {
        self.ear.close()
        self.recognition?.finish()
      }
    }

    Function("hearCancel") {
      self.queue.async { self.closeEar() }
    }

    Function("setMuted") { (muted: Bool) in
      self.queue.async {
        self.muted = muted
        self.held.removeAll(keepingCapacity: true)
      }
    }

    Function("setSpeaker") { (on: Bool) in
      self.queue.async {
        self.options.speaker = on
        guard self.running else { return }
        let session = AVAudioSession.sharedInstance()
        var sessionOptions: AVAudioSession.CategoryOptions = [.allowBluetooth]
        if on { sessionOptions.insert(.defaultToSpeaker) }
        try? session.setCategory(.playAndRecord, mode: .voiceChat, options: sessionOptions)
        try? session.overrideOutputAudioPort(on ? .speaker : .none)
        // A route change can stop the engine. Let the configuration observer rebuild
        // the taps for the new microphone format before restarting it.
      }
    }

    AsyncFunction("stop") { (promise: Promise) in
      self.queue.async {
        self.end()
        promise.resolve(nil)
      }
    }

    OnAppEntersBackground {
      self.queue.async { if self.options.foregroundOnly { self.end() } }
    }

    OnDestroy {
      self.queue.async { self.end() }
    }
  }

  /// Asks only when the person hasn't answered yet. Afterwards the system's own record is read: a
  /// request can come back false for a moment (another call holds the sound, the app is only now in
  /// front) although the person allows the microphone.
  private func askForMicrophone(_ done: @escaping (Bool) -> Void) {
    if Self.microphoneAllowed { return done(true) }
    if #available(iOS 17.0, *) {
      AVAudioApplication.requestRecordPermission { _ in done(Self.microphoneAllowed) }
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission { _ in done(Self.microphoneAllowed) }
    }
  }

  private static var microphoneAllowed: Bool {
    if #available(iOS 17.0, *) { return AVAudioApplication.shared.recordPermission == .granted }
    return AVAudioSession.sharedInstance().recordPermission == .granted
  }

  /// Sets the session for a call and starts the engine. Called on `queue`.
  private func begin() throws {
    end()
    let session = AVAudioSession.sharedInstance()
    var sessionOptions: AVAudioSession.CategoryOptions = [.allowBluetooth]
    if options.speaker { sessionOptions.insert(.defaultToSpeaker) }
    try session.setCategory(.playAndRecord, mode: options.turns ? .default : .voiceChat, options: sessionOptions)
    try? session.setPreferredIOBufferDuration(0.02)
    try session.setActive(true)

    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    // Voice processing is the echo canceller. It has to be on before the engine starts.
    if !options.turns { try engine.inputNode.setVoiceProcessingEnabled(true) }
    engine.attach(player)
    pace = options.turns ? AVAudioUnitTimePitch() : nil
    if let pace { engine.attach(pace) }
    self.engine = engine
    self.player = player
    self.held.removeAll(keepingCapacity: true)
    self.restarts.removeAll()
    taken = false
    try wire()
    running = true
    watch()
  }

  /// Connects the player and the two taps for the formats the hardware has now, and starts the engine.
  /// Called at the start, and again when the hardware changed under a running call. The session is
  /// left alone here: setting it again is what makes the phone's volume jump.
  private func wire() throws {
    guard let engine, let player else { throw NSError(domain: "BotkinsAudio", code: 3) }
    guard
      let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: options.outputRate, channels: 1, interleaved: false),
      let wireFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: options.inputRate, channels: 1, interleaved: true)
    else { throw NSError(domain: "BotkinsAudio", code: 1) }
    engine.inputNode.removeTap(onBus: 0)
    engine.mainMixerNode.removeTap(onBus: 0)
    if let pace {
      engine.connect(player, to: pace, format: playFormat)
      engine.connect(pace, to: engine.mainMixerNode, format: playFormat)
    } else {
      engine.connect(player, to: engine.mainMixerNode, format: playFormat)
    }

    let micFormat = engine.inputNode.outputFormat(forBus: 0)
    guard micFormat.sampleRate > 0, micFormat.channelCount > 0, let converter = AVAudioConverter(from: micFormat, to: wireFormat) else { throw NSError(domain: "BotkinsAudio", code: 2) }
    held.removeAll(keepingCapacity: true)
    self.wireFormat = wireFormat
    self.playFormat = playFormat

    // The tap's buffer is only good inside the callback, so it is converted there and the bytes move on.
    let ear = self.ear
    engine.inputNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(micFormat.sampleRate * 0.04), format: micFormat) { [weak self] buffer, _ in
      ear.take(buffer)
      guard let data = BotkinsAudioModule.pcm(buffer, with: converter, from: micFormat, to: wireFormat) else { return }
      self?.queue.async { self?.heard(data) }
    }
    engine.mainMixerNode.installTap(onBus: 0, bufferSize: 2048, format: nil) { [weak self] buffer, _ in
      self?.played(buffer)
    }
    engine.prepare()
    try engine.start()
    player.play()
  }

  /// Stops everything and gives the sound back to other apps. Safe to call twice. Called on `queue`.
  private func end() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    heardAll(nil)
    settleClips()
    guard let engine else { return }
    running = false
    engine.inputNode.removeTap(onBus: 0)
    engine.mainMixerNode.removeTap(onBus: 0)
    player?.stop()
    engine.stop()
    self.engine = nil
    self.player = nil
    pace = nil
    held.removeAll()
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
  }

  /// The call can't go on: tells JavaScript once and stops.
  private func fail() {
    end()
    sendEvent("interrupted", ["began": true, "failed": true])
  }

  /// A phone call, Siri or another app took the sound, or the route changed (headphones in or out).
  private func watch() {
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
      guard let self, let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let kind = AVAudioSession.InterruptionType(rawValue: raw) else { return }
      self.queue.async {
        guard self.running else { return }
        if kind == .began {
          if self.options.turns {
            self.taken = true
            self.player?.stop()
            self.settleClips()
          }
          self.sendEvent("interrupted", ["began": true])
        } else if self.options.turns {
          self.resumeTurns()
        } else {
          try? AVAudioSession.sharedInstance().setActive(true)
          if let engine = self.engine, !engine.isRunning { try? engine.start() }
          self.player?.play()
          self.sendEvent("interrupted", ["began": false])
        }
      }
    })
    // When the hardware changes (and once, right after voice processing comes on) the engine may stop
    // itself. Then it is wired again for the new formats and started, the same engine and the same
    // session. A notice for an engine that is still running needs nothing. If it keeps stopping,
    // the call ends with a word to JavaScript instead of starting over forever.
    observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil) { [weak self] note in
      self?.queue.async {
        guard let self, self.running, !self.taken, let engine = self.engine, (note.object as AnyObject?) === engine, !engine.isRunning else { return }
        let now = Date()
        self.restarts = self.restarts.filter { now.timeIntervalSince($0) < 5 }
        guard self.restarts.count < 3 else { return self.fail() }
        self.restarts.append(now)
        // The words so far are in the old microphone's format, and what was playing may be gone with the
        // old wiring. JavaScript listens, or plays it, again.
        self.heardAll("moved")
        do { try self.wire() } catch { return self.fail() }
        self.settleClips()
      }
    })
    // If iOS resets media services (e.g. while backgrounded), the existing AVAudioEngine and
    // AVAudioSession state are invalidated; rebuild from scratch or fail cleanly.
    observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
      self?.queue.async {
        guard let self, self.running else { return }
        let now = Date()
        self.restarts = self.restarts.filter { now.timeIntervalSince($0) < 10 }
        guard self.restarts.count < 2 else { return self.fail() }
        self.restarts.append(now)
        let wasMuted = self.muted
        let savedRestarts = self.restarts
        do {
          try self.begin()
          self.muted = wasMuted
          self.restarts = savedRestarts
        } catch {
          self.fail()
        }
      }
    })
  }

  // MARK: - Talking by turns

  /// The phone call or Siri is over. The sound can take a moment to be free; without it the talk ends
  /// with a word to JavaScript, never with a microphone that is only drawn as open.
  private func resumeTurns(attempt: Int = 0) {
    guard running, taken, let engine else { return }
    do {
      try AVAudioSession.sharedInstance().setActive(true)
      if engine.isRunning { player?.play() } else { try wire() }
      taken = false
      sendEvent("interrupted", ["began": false])
    } catch {
      guard attempt < 5 else { return fail() }
      queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
        guard let self, self.engine === engine else { return }
        self.resumeTurns(attempt: attempt + 1)
      }
    }
  }

  private func hear(_ options: HearOptions) {
    closeEar()
    hearing = options.turn
    guard running else { return heardAll("failed") }
    let recognizer = options.language.isEmpty ? SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")) : SFSpeechRecognizer(locale: Locale(identifier: options.language))
    guard let recognizer, recognizer.isAvailable else { return heardAll("unavailable") }
    self.recognizer = recognizer
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    request.taskHint = .dictation
    if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = options.onDevice }
    let turn = options.turn
    recognition = recognizer.recognitionTask(with: request) { [weak self] result, error in
      self?.queue.async { self?.understood(turn, result, error) }
    }
    ear.open(request)
  }

  private func understood(_ turn: Int, _ result: SFSpeechRecognitionResult?, _ error: Error?) {
    guard turn == hearing else { return }
    if let result {
      // Since iOS 18 a phrase that ended inside a longer recognition isn't marked final; its timing says so.
      let ended = result.isFinal || (result.speechRecognitionMetadata?.speechDuration ?? 0) > 0
      sendEvent("heard", ["turn": turn, "text": result.bestTranscription.formattedString, "final": ended])
    }
    if let error { heardAll(Self.problem(error)) } else if result?.isFinal == true { heardAll(nil) }
  }

  /// Silence and stopping are no problem. The rest is one of three words for JavaScript.
  private static func problem(_ error: Error) -> String? {
    switch (error as NSError).code {
    case 216, 301, 1110: return nil
    case 1700: return "not-allowed"
    case 102, 201: return "unavailable"
    default: return "failed"
    }
  }

  /// The open turn is over, and JavaScript hears so once.
  private func heardAll(_ problem: String?) {
    let turn = hearing
    closeEar()
    guard turn != 0 else { return }
    var event: [String: Any] = ["turn": turn]
    if let problem { event["problem"] = problem }
    sendEvent("heardAll", event)
  }

  private func closeEar() {
    hearing = 0
    ear.close()
    recognition?.cancel()
    recognition = nil
    recognizer = nil
  }

  private func playClip(_ sound: AVAudioPCMBuffer, rate: Double, _ done: @escaping (Bool) -> Void) {
    guard let player else { return done(false) }
    lastClip += 1
    let id = lastClip
    clips[id] = done
    pace?.bypass = rate == 1
    pace?.rate = Float(min(max(rate, 0.5), 2))
    // "Played back" is when the car has sounded it, not when it was handed over.
    player.scheduleBuffer(sound, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async { self?.clips.removeValue(forKey: id)?(true) }
    }
    if !player.isPlaying { player.play() }
    // The sound can stop without a word, such as when something else closed the audio session.
    let seconds = Double(sound.frameLength) / sound.format.sampleRate / min(max(rate, 0.5), 2)
    queue.asyncAfter(deadline: .now() + seconds + 3) { [weak self] in self?.clips.removeValue(forKey: id)?(true) }
  }

  /// Every file under way was cut off.
  private func settleClips() {
    let waiting = clips.values
    clips = [:]
    for done in waiting { done(false) }
  }

  /// A whole sound file in the format the player takes.
  private static func sound(of url: URL, as format: AVAudioFormat) -> AVAudioPCMBuffer? {
    guard
      let file = try? AVAudioFile(forReading: url), file.length > 0,
      let read = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
      (try? file.read(into: read)) != nil, read.frameLength > 0,
      let converter = AVAudioConverter(from: file.processingFormat, to: format)
    else { return nil }
    converter.downmix = true
    let capacity = AVAudioFrameCount(Double(read.frameLength) * format.sampleRate / file.processingFormat.sampleRate) + 4096
    guard let made = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
    var given = false
    var failure: NSError?
    converter.convert(to: made, error: &failure) { _, status in
      if given {
        status.pointee = .endOfStream
        return nil
      }
      given = true
      status.pointee = .haveData
      return read
    }
    return failure == nil && made.frameLength > 0 ? made : nil
  }

  /// A piece of microphone sound as 16-bit mono PCM at the wire rate.
  private static func pcm(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, from micFormat: AVAudioFormat, to wireFormat: AVAudioFormat) -> Data? {
    guard buffer.frameLength > 0 else { return nil }
    let ratio = wireFormat.sampleRate / micFormat.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: wireFormat, frameCapacity: capacity) else { return nil }
    var given = false
    var failure: NSError?
    converter.convert(to: out, error: &failure) { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return buffer
    }
    guard failure == nil, out.frameLength > 0, let samples = out.int16ChannelData?[0] else { return nil }
    return Data(buffer: UnsafeBufferPointer(start: samples, count: Int(out.frameLength)))
  }

  /// Microphone sound, already in the wire format: sent on in pieces of about 40 ms. Called on `queue`.
  private func heard(_ data: Data) {
    guard running, !muted, let wireFormat else { return }
    held.append(data)
    let piece = Int(wireFormat.sampleRate * 0.04) * 2
    while held.count >= piece {
      let chunk = Data(held.prefix(piece))
      held.removeFirst(piece)
      var sum = 0.0
      chunk.withUnsafeBytes { raw in
        for sample in raw.bindMemory(to: Int16.self) {
          let value = Double(sample) / 32768.0
          sum += value * value
        }
      }
      let level = min(1.0, (sum / Double(piece / 2)).squareRoot() * 4)
      sendEvent("frame", ["data": chunk.base64EncodedString(), "level": level])
    }
  }

  /// Sound to play: 16-bit mono PCM at the output rate.
  private func enqueue(_ data: Data) {
    guard running, let player, let playFormat else { return }
    let count = data.count / 2
    guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(count)), let channel = buffer.floatChannelData?[0] else { return }
    data.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for index in 0..<count { channel[index] = Float(Int16(littleEndian: samples[index])) / 32768.0 }
    }
    buffer.frameLength = AVAudioFrameCount(count)
    player.scheduleBuffer(buffer, completionHandler: nil)
    if !player.isPlaying { player.play() }
  }

  /// How loud what is playing is, a few times a second, for the avatar.
  private func played(_ buffer: AVAudioPCMBuffer) {
    let now = Date()
    guard now.timeIntervalSince(lastOutput) > 0.1, let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
    lastOutput = now
    var sum: Float = 0
    for index in 0..<Int(buffer.frameLength) { sum += channel[index] * channel[index] }
    let level = min(1.0, Double((sum / Float(buffer.frameLength)).squareRoot()) * 4)
    sendEvent("output", ["level": level])
  }
}

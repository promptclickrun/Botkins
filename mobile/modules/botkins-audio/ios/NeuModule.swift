import ExpoModulesCore
#if BOTKINS_NEU
import NeuTTS
import AVFoundation
import CryptoKit
import UIKit
#endif

public final class NeuModule: Module {
  #if BOTKINS_NEU
  private let worker = NeuWorker()
  #endif
  public func definition() -> ModuleDefinition {
    Name("BotkinsNeu")
    #if BOTKINS_NEU
    Constant("available") { true }
    OnAppEntersBackground { self.worker.stop() }
    OnDestroy { self.worker.stop() }
    Function("stop") { self.worker.stop() }
    AsyncFunction("request") { (payload: String, promise: Promise) in
      self.worker.perform(payload, promise)
    }
    #else
    Constant("available") { false }
    #endif
  }
}

#if BOTKINS_NEU
private enum Failure: Error { case invalid }
private func requireValue<T>(_ value: T?) throws -> T {
  guard let value else { throw Failure.invalid }
  return value
}

// Limit outstanding sound and wait for actual playback before returning to Talk.
private final class Output {
  let engine = AVAudioEngine()
  let player = AVAudioPlayerNode()
  let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
  let slots = DispatchSemaphore(value: 5)
  let pending = DispatchGroup()
  let valid: () -> Bool
  var sent = false
  init(_ valid: @escaping () -> Bool) throws {
    self.valid = valid
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: format)
    try engine.start()
    player.play()
  }
  func write(_ ptr: UnsafePointer<Float>, _ count: Int) -> Int32 {
    var offset = 0
    while offset < count {
      let n = min(4096, count - offset)
      guard valid(), slots.wait(timeout: .now() + 2) == .success, valid(),
            let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(n)),
            let data = audio.floatChannelData?[0] else { return 0 }
      audio.frameLength = UInt32(n)
      data.update(from: ptr.advanced(by: offset), count: n)
      pending.enter()
      player.scheduleBuffer(audio, completionCallbackType: .dataPlayedBack) { [slots, pending] _ in
        slots.signal()
        pending.leave()
      }
      sent = true
      offset += n
    }
    return 1
  }
}

private final class NeuWorker {
  typealias Row = [String: String]
  let queue = DispatchQueue(label: "app.botkins.synthetic", qos: .userInitiated)
  let lock = NSLock()
  var epoch = 0
  var output: Output?
  let fm = FileManager.default
  let encoder = "neutts-voice-encoder-q8_0.gguf"
  let backbone = "neutts-backbone-q8_0.gguf"
  let decoder = "neutts-decoder-q8_0.gguf"
  var draft: Row?
  func stop() {
    lock.lock()
    epoch += 1
    let active = output
    lock.unlock()
    active?.player.stop()
    queue.async { self.draft = nil }
  }
  func perform(_ payload: String, _ promise: Promise) {
    lock.lock()
    let start = epoch
    lock.unlock()
    let valid = { [self] in
      lock.lock()
      defer { lock.unlock() }
      return start == epoch
    }
    queue.async { [self] in
      do {
        guard valid() else { throw Failure.invalid }
        let request = try JSONDecoder().decode(Row.self, from: Data(payload.utf8))
        let value = try execute(request, valid)
        guard valid() else { throw Failure.invalid }
        promise.resolve(String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self))
      } catch { promise.reject("neu", "Local voice unavailable") }
    }
  }
  func read(_ file: URL, _ limit: Int) throws -> Data {
    let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
    guard info.isRegularFile == true, info.isSymbolicLink != true,
          let size = info.fileSize, size > 0, size <= limit else { throw Failure.invalid }
    return try Data(contentsOf: file, options: .mappedIfSafe)
  }
  func install(_ source: URL, _ dest: URL, _ digest: String?, _ valid: () -> Bool) throws {
    guard source.isFileURL else { throw Failure.invalid }
    let scoped = source.startAccessingSecurityScopedResource()
    defer { if scoped { source.stopAccessingSecurityScopedResource() } }
    func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    let sums = try read(source.appendingPathComponent("SHA256SUMS"), 128000)
    guard hash(sums) == digest?.lowercased() else { throw Failure.invalid }
    let stage = dest.deletingLastPathComponent().appendingPathComponent("stage")
    if fm.fileExists(atPath: stage.path) { try fm.removeItem(at: stage) }
    defer { try? fm.removeItem(at: stage) }
    try fm.createDirectory(at: stage.appendingPathComponent("japanese"), withIntermediateDirectories: true)
    var left = 260 << 20
    var pins = [backbone: "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
                decoder: "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d"]
    var seen = Set<String>()
    var copied = 0
    for line in String(decoding: sums, as: UTF8.self).split(whereSeparator: { $0.isNewline }) {
      let fields = line.split(whereSeparator: { $0.isWhitespace })
      guard fields.count == 2 else { continue }
      let path = fields[1].hasPrefix("*") ? fields[1].dropFirst() : fields[1]
      let name = String(path.hasPrefix("./") ? path.dropFirst(2) : path)
      guard valid(), seen.insert(name).inserted else { throw Failure.invalid }
      guard [backbone, decoder, encoder, "LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES"].contains(name) ||
              name.range(of: #"^japanese/(COPY|COPYING|LICENSE|[\w-]+\.(dic|bin|def|csv|txt|md|ini|rc))$"#, options: .regularExpression) != nil else { continue }
      let file = source.appendingPathComponent(name)
      if !fm.fileExists(atPath: file.path) { continue }
      copied += 1
      guard copied < 64 else { throw Failure.invalid }
      let bytes = try read(file, min(left, 128 << 20))
      let actual = hash(bytes)
      guard actual == fields[0], (pins.removeValue(forKey: name) ?? actual) == actual else { throw Failure.invalid }
      left -= bytes.count
      try bytes.write(to: stage.appendingPathComponent(name), options: .completeFileProtection)
    }
    guard valid(), pins.isEmpty else { throw Failure.invalid }
    if fm.fileExists(atPath: dest.path) { _ = try fm.replaceItemAt(dest, withItemAt: stage) }
    else { try fm.moveItem(at: stage, to: dest) }
  }
  func execute(_ r: Row, _ valid: @escaping () -> Bool) throws -> [String: Any] {
    let op = r["op"]
    var root = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("NeuTTS")
    let models = root.appendingPathComponent("model")
    let vault = root.appendingPathComponent("voices")
    try fm.createDirectory(at: vault, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    var flags = URLResourceValues()
    flags.isExcludedFromBackup = true
    try root.setResourceValues(flags)
    func path(_ name: String) -> String { models.appendingPathComponent(name).path }
    func voiceFile(_ key: String?) throws -> URL {
      let uuid = try requireValue(UUID(uuidString: key ?? ""))
      return vault.appendingPathComponent(uuid.uuidString)
    }
    func load(_ key: String?) throws -> Row {
      try JSONDecoder().decode(Row.self, from: read(voiceFile(key), 2 << 20))
    }
    let tmp = vault.appendingPathComponent("preview.mtv")
    try? fm.removeItem(at: tmp)
    defer { try? fm.removeItem(at: tmp) }
    let keys = try fm.contentsOfDirectory(atPath: vault.path).filter { UUID(uuidString: $0) != nil }
    if op == "status" {
      func present(_ name: String) -> Bool {
        let info = try? models.appendingPathComponent(name).resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        return info?.isRegularFile == true && (info?.fileSize ?? 0) > 0
      }
      let dictionary = ["char.bin", "matrix.bin", "sys.dic", "unk.dic", "left-id.def", "right-id.def", "pos-id.def", "rewrite.def", "COPYING"]
      return ["ready": present(backbone) && present(decoder), "clone": present(encoder),
              "japanese": dictionary.allSatisfy { present("japanese/" + $0) },
              "voices": try keys.map { key -> Row in
                let v = try load(key)
                return ["id": key, "name": v["name"] ?? "", "language": v["language"] ?? ""]
              }]
    }
    if op == "import" { try install(requireValue(URL(string: r["uri"] ?? "")), models, r["digest"], valid); return [:] }
    if op == "remove" { draft = nil; try fm.removeItem(at: models); return [:] }
    if op == "delete" { try fm.removeItem(at: voiceFile(r["id"])); return [:] }
    if op == "save" || op == "rename" {
      let name = (r["name"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !name.isEmpty, name.count <= 64 else { throw Failure.invalid }
      var row: Row
      let key: String
      if op == "save" {
        guard keys.count < 50, r["consent"] == "yes", draft != nil else { throw Failure.invalid }
        row = try requireValue(draft)
        key = UUID().uuidString
        draft = nil
      } else {
        key = try requireValue(r["id"])
        row = try load(key)
      }
      row["name"] = name
      try JSONEncoder().encode(row).write(to: voiceFile(key), options: [.atomic, .completeFileProtection])
      return ["id": key]
    }
    if op == "decode" {
      let uri = try requireValue(URL(string: r["uri"] ?? ""))
      guard uri.isFileURL, uri.standardizedFileURL.resolvingSymlinksInPath().path.hasPrefix(fm.urls(for: .cachesDirectory, in: .userDomainMask)[0].resolvingSymlinksInPath().path + "/") else { throw Failure.invalid }
      let file = try AVAudioFile(forReading: uri)
      let fmt = file.processingFormat
      guard file.length > 0, fmt.channelCount <= 2, fmt.sampleRate <= 96000, Double(file.length) <= fmt.sampleRate * 12,
            let input = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: UInt32(file.length)),
            let mono = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
            let buffer = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: 192000),
            let converter = AVAudioConverter(from: fmt, to: mono) else { throw Failure.invalid }
      try file.read(into: input)
      var used = false, failure: NSError?
      _ = converter.convert(to: buffer, error: &failure) { _, status in
        status.pointee = used ? .endOfStream : .haveData
        defer { used = true }
        return used ? nil : input
      }
      guard failure == nil, let samples = buffer.int16ChannelData?[0], buffer.frameLength >= 32000 else { throw Failure.invalid }
      let bytes = Data(buffer: UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
      return ["frames": stride(from: 0, to: bytes.count, by: 16000).map { bytes[$0..<min($0+16000, bytes.count)].base64EncodedString() }]
    }
    guard op == "speak" || op == "preview" else { throw Failure.invalid }
    let data = try requireValue(Bundle(identifier: "com.neuphonic.NeuTTS")?.path(forResource: "neutts-data", ofType: nil))
    guard let endpoint = neutts_telemetry_url(), endpoint.pointee == 0,
          neutts_telemetry_enabled() == 0 else { throw Failure.invalid }
    var options = neutts_options_default()
    options.telemetry = 0
    options.n_threads = 2
    options.neural_engine = Int32(NEUTTS_NEURAL_ENGINE_OFF.rawValue)
    var model: OpaquePointer?
    let result = data.withCString { dir in
      options.data_dir = dir
      return neutts_model_open(path(backbone), path(decoder), &options, &model)
    }
    guard result == NEUTTS_OK else { throw Failure.invalid }
    defer { neutts_model_close(model) }
    var file = tmp
    var row: Row
    let key = r["id"] ?? ""
    if op == "preview" {
      draft = nil
      guard valid(), r["consent"] == "yes", let lang = r["language"], let words = r["transcript"],
            !words.isEmpty, words.count <= 800, let raw = r["pcm"], raw.count <= 600000 else { throw Failure.invalid }
      var bytes = Data()
      for chunk in raw.components(separatedBy: ",") { bytes.append(try requireValue(Data(base64Encoded: chunk))) }
      guard (64000...384000).contains(bytes.count), bytes.count % 2 == 0 else { throw Failure.invalid }
      let samples = bytes.withUnsafeBytes { $0.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
      guard neutts_voice_create(model, path(encoder), samples, samples.count, 16000, words, lang, tmp.path) == NEUTTS_OK else { throw Failure.invalid }
      row = ["language": lang, "transcript": words, "representation": try read(tmp, 1 << 20).base64EncodedString()]
    } else if key.hasPrefix("preset:") {
      let id = String(key.dropFirst(7))
      let folder = try requireValue(Bundle.main.url(forResource: "NeuPresets", withExtension: nil))
      let catalog = try JSONDecoder().decode([String: Row].self, from: Data(contentsOf: folder.appendingPathComponent("voices.json")))
      row = try requireValue(catalog[id])
      file = folder.appendingPathComponent(id + ".mtv")
    } else {
      row = try load(key)
      try requireValue(Data(base64Encoded: row["representation"] ?? "")).write(to: tmp, options: .completeFileProtection)
    }
    var voice: OpaquePointer?
    guard valid(), let words = row["transcript"], let lang = row["language"], let text = r["text"], text.count <= 2048,
          neutts_voice_open(model, file.path, words, lang, &voice) == NEUTTS_OK else { throw Failure.invalid }
    defer { neutts_voice_close(voice) }
    let sound = try Output(valid)
    lock.lock()
    output = sound
    lock.unlock()
    defer {
      sound.player.stop()
      sound.engine.stop()
      lock.lock()
      output = nil
      lock.unlock()
    }
    let status = neutts_synthesize_stream(model, voice, text, lang, 0, { ptr, n, ctx in
      guard let ptr, let ctx else { return 0 }
      return Unmanaged<Output>.fromOpaque(ctx).takeUnretainedValue().write(ptr, n)
    }, Unmanaged.passUnretained(sound).toOpaque(), nil)
    guard status == NEUTTS_OK, sound.sent, valid(), sound.pending.wait(timeout: .now() + 3) == .success else { throw Failure.invalid }
    if op == "preview" && valid() { draft = row }
    return [:]
  }
}
#endif
